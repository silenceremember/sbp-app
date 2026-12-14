package engine

import (
	"context"
	"encoding/json"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestBitrixInactiveCallIsSanitized(t *testing.T) {
	s := &Session{config: Config{Provider: "bitrix"}}
	s.EmitStatusError("tryJoinCall: no active call at chatPRIVATE, organizer not in the room")
	result := s.Snapshot()
	data, err := json.Marshal(result)
	if err != nil || result.State != "failed" || result.ErrorCode != "bitrix_call_inactive" || strings.Contains(string(data), "PRIVATE") {
		t.Fatal("inactive room must return only the public code")
	}
	s.EmitStatusError("private URL")
	if s.Snapshot().ErrorCode != "" {
		t.Fatal("stale error code")
	}
}

func TestProviderSupport(t *testing.T) {
	cfg := Config{Params: json.RawMessage(`{"joinLink":"https://example.invalid/room"}`)}
	for _, name := range []string{"telemost", "vk", "dion", "bitrix", "blink"} {
		cfg.Provider = name
		if err := Validate(cfg); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	cfg.Provider = "retired"
	if err := Validate(cfg); err == nil {
		t.Fatal("accepted unavailable provider")
	}
}

type dormantProvider struct{}

func (dormantProvider) RunWithParams(string) {}
func (dormantProvider) Close()               {}

type dormantTunnel struct{}

func (dormantTunnel) SendData([]byte)        {}
func (dormantTunnel) SetOnData(func([]byte)) {}
func (dormantTunnel) SetOnClose(func())      {}
func (dormantTunnel) Reconfigure(int, int)   {}

func TestRejectsServerSuppliedFileAccess(t *testing.T) {
	_, err := New(Config{Provider: "blink", Port: 10808, Username: strings.Repeat("u", 16), Password: strings.Repeat("p", 32), Params: json.RawMessage(`{"cookiesPath":"private-file"}`)})
	if err == nil {
		t.Fatal("accepted a file path from a subscription")
	}
}

func TestStopClosesListenerAndRejectsLateConnections(t *testing.T) {
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := probe.Addr().(*net.TCPAddr).Port
	_ = probe.Close()
	ctx, cancel := context.WithCancel(context.Background())
	s := &Session{ctx: ctx, cancel: cancel, config: Config{Port: port, Username: strings.Repeat("u", 16), Password: strings.Repeat("p", 32)}, provider: dormantProvider{}, done: make(chan struct{}), cache: map[string]string{}}
	close(s.done)
	s.connected(dormantTunnel{})
	deadline := time.Now().Add(3 * time.Second)
	for {
		connection, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), 50*time.Millisecond)
		if err == nil {
			_ = connection.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("listener did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !s.Stop(time.Second) {
		t.Fatal("listener did not stop")
	}
	s.connected(dormantTunnel{})
	s.EmitStatusError("private-token")
	s.Save("late", "private-token")
	if snapshot := s.Snapshot(); snapshot.State != "stopped" || len(snapshot.Cache) != 0 {
		t.Fatal("late callback changed a stopped session")
	}
	probe, err = net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		t.Fatal("stopped session retained its listening socket")
	}
	_ = probe.Close()
}
