package engine

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kulikov0/headless-client/webrtc"
	"whitelist-bypass/relay/common"
	joiner "whitelist-bypass/relay/pion/headless-joiner-common"
	"whitelist-bypass/relay/tunnel"
	"whitelist-bypass/relay/tunnel/rtc"
)

func TestBitrixInactiveCallIsSanitized(t *testing.T) {
	s := &Session{config: Config{Provider: "bitrix"}, provider: dormantProvider{}}
	s.EmitStatusError("tryJoinCall: no active call at chatPRIVATE, organizer not in the room")
	s.EmitStatusError("private URL")
	s.runProvider("{}")
	result := s.Snapshot()
	data, err := json.Marshal(result)
	if err != nil || result.State != "failed" || result.ErrorCode != "bitrix_call_inactive" || strings.Contains(string(data), "PRIVATE") {
		t.Fatal("inactive room must return only the public code")
	}
}

func TestBitrixExitWithoutErrorFailsClosed(t *testing.T) {
	for _, state := range []string{"starting", "connected", "reconnecting"} {
		s := &Session{config: Config{Provider: "bitrix"}, state: state, provider: dormantProvider{}}
		s.runProvider("{}")
		s.EmitStatus(common.StatusReconnecting)
		s.connected(dormantTunnel{})
		s.EmitStatusError("late error")
		got := s.Snapshot()
		if got.State != "failed" || got.ErrorCode != "bitrix_call_ended" || s.bridge != nil {
			t.Fatalf("silent exit from %s must end the session", state)
		}
	}
}

func TestBitrixInvalidLinkSurvivesJoinerReturn(t *testing.T) {
	s := &Session{config: Config{Provider: "bitrix"}, state: "starting"}
	s.provider = joiner.NewBitrixHeadlessJoiner(s.recordEvent, s.resolve, s, s)
	s.runProvider("{}") // Empty link fails validation before provider I/O.
	if got := s.Snapshot(); got.State != "failed" || got.ErrorCode != "bitrix_invalid_link" {
		t.Fatal("joiner return overwrote invalid link error")
	}
}

func TestBitrixErrorCodesDoNotIncludeProviderText(t *testing.T) {
	for _, tc := range []struct{ message, want string }{
		{"join as guest: tryJoinCall: no active call at chatPRIVATE", "bitrix_call_inactive"},
		{"join as guest: dial tcp PRIVATE: i/o timeout", "bitrix_network_timeout"},
		{"signal connect: context deadline exceeded PRIVATE", "bitrix_network_timeout"},
		{"media start: join did not arrive PRIVATE", "bitrix_network_timeout"},
		{"join as guest: provider DNS lookup failed PRIVATE", "bitrix_network_failed"},
		{"join as guest: dial tcp PRIVATE: connection refused", "bitrix_network_failed"},
		{"signal closed before media connect PRIVATE", "bitrix_signal_failed"},
		{"signal connect: websocket: bad handshake PRIVATE", "bitrix_signal_failed"},
		{"media start: pub pc not ready PRIVATE", "bitrix_media_failed"},
		{"media session: PRIVATE", "bitrix_media_failed"},
		{"join as guest: register guest: no userToken PRIVATE", "bitrix_guest_failed"},
		{"join as guest: register guest: status 403, body status 503 PRIVATE", "bitrix_guest_failed"},
		{"join as guest: Get PRIVATE: EOF", "bitrix_network_failed"},
		{"join as guest: fetch conference page: status 503", "bitrix_network_failed"},
		{"join as guest: fetch conference page: status 403", "bitrix_conference_unavailable"},
		{"join as guest: slb join: missing roomData/mediaServerUrl (status 200, err PRIVATE)", "bitrix_room_assignment_failed"},
		{"join as guest: bad response, body tryJoinCall: no active call PRIVATE", "bitrix_guest_failed"},
		{"unknown provider error PRIVATE", ""},
	} {
		s := &Session{config: Config{Provider: "bitrix"}, provider: dormantProvider{}}
		s.EmitStatusError(tc.message)
		s.runProvider("{}")
		got := s.Snapshot()
		data, err := json.Marshal(got)
		if err != nil || got.State != "failed" || got.ErrorCode != tc.want || strings.Contains(string(data), "PRIVATE") {
			t.Errorf("expected only safe error code %q", tc.want)
		}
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

func TestTelemostNetworkCounters(t *testing.T) {
	for message, key := range map[string]string{
		"get connection: Get PRIVATE: dial tcp: i/o timeout":      "room_network_failed",
		"get connection: status 503: PRIVATE":                     "room_unavailable",
		"get connection: status 403: timeout":                     "room_rejected",
		"get connection: status 429: PRIVATE":                     "room_rejected",
		"get connection: Get PRIVATE: provider DNS lookup failed": "room_dns_failed",
	} {
		s := &Session{config: Config{Provider: "telemost"}}
		telemostStatus{s}.EmitStatusError(message)
		if s.Snapshot().Metrics[key] != 1 {
			t.Errorf("missing counter %s", key)
		}
	}
}

func TestTelemostProgressDropsRoomDetails(t *testing.T) {
	s := &Session{config: Config{Provider: "telemost"}}
	s.recordEvent("telemost-joiner: peer_id=%s room_id=%s media_url=%s", "PRIVATE", "PRIVATE", "PRIVATE")
	s.recordEvent("telemost-joiner: ws connected")
	telemostStatus{s}.EmitStatusError("get connection: status 403: PRIVATE")
	snapshot := s.Snapshot()
	data, _ := json.Marshal(snapshot)
	if snapshot.Metrics["room_assigned"] != 1 || snapshot.Metrics["room_signal_ready"] != 1 || snapshot.Metrics["room_rejected"] != 1 || strings.Contains(string(data), "PRIVATE") {
		t.Fatal("expected redacted Telemost progress counters")
	}
}

func TestTelemostConcurrentTracksDeliverBeforeClose(t *testing.T) {
	// Drive the real receiver without creating WebRTC peer connections or sockets.
	noop := func(string, ...any) {}
	camera := rtc.NewVP8DataTunnel(nil, nil, noop)
	receiver := rtc.NewMultiTrackKCPTunnel(rtc.NewMultiTrackTunnel([]*rtc.VP8DataTunnel{camera}), noop)
	defer receiver.StopLayer()
	packet := func(sn uint32, kind byte, data string) []byte {
		body := tunnel.EncodeFrame(1, kind, []byte(data))
		// The reliable channel byte precedes a single KCP PUSH for camera 0.
		p := make([]byte, 1+24+len(body))
		h := p[1:]
		binary.LittleEndian.PutUint32(h, 0x77627374)
		h[4] = 81
		binary.LittleEndian.PutUint16(h[6:], 128)
		binary.LittleEndian.PutUint32(h[12:], sn)
		binary.LittleEndian.PutUint32(h[20:], uint32(len(body)))
		copy(h[24:], body)
		return p
	}
	var tracks []func([]byte)
	reader := telemostTrackReader(func(_ *webrtc.TrackRemote, handler func([]byte), _ func(string, ...any), _ string) {
		tracks = append(tracks, handler)
	})
	reader(nil, receiver.InjectSegment, noop, "")
	reader(nil, receiver.InjectSegment, noop, "")

	delivered := make(chan string, 3)
	release := make(chan struct{})
	receiver.SetOnData(func(data []byte) {
		tunnel.DecodeFrames(data, func(_ uint32, kind byte, payload []byte) {
			if kind == tunnel.MsgClose {
				delivered <- "close"
				return
			}
			delivered <- string(payload)
			if string(payload) == "A" {
				<-release
			}
		})
	})

	// SN 0 releases A and B in one KCP batch. Hold the first local write
	// while a second track delivers the final close for this same stream.
	tracks[0](packet(1, tunnel.MsgData, "B"))
	go tracks[0](packet(0, tunnel.MsgData, "A"))
	select {
	case first := <-delivered:
		if first != "A" {
			close(release)
			t.Fatalf("first delivery = %q", first)
		}
	case <-time.After(time.Second):
		close(release)
		t.Fatal("receiver did not deliver the KCP batch")
	}
	go tracks[1](packet(2, tunnel.MsgClose, ""))
	select {
	case early := <-delivered:
		close(release)
		t.Fatalf("%q overtook the unfinished A,B delivery", early)
	case <-time.After(50 * time.Millisecond):
		close(release)
	}
	for _, want := range []string{"B", "close"} {
		select {
		case got := <-delivered:
			if got != want {
				t.Fatalf("next delivery = %q, want %q", got, want)
			}
		case <-time.After(time.Second):
			t.Fatalf("missing delivery %q", want)
		}
	}
}

func TestTelemostRetriesUntilTunnelIsReplaced(t *testing.T) {
	s := &Session{config: Config{Provider: "telemost"}, state: "connected"}
	bridge := tunnel.NewRelayBridge(dormantTunnel{}, "joiner", common.VP8BufSize, s.recordEvent)
	defer bridge.Close()
	s.bridge = bridge
	status := telemostStatus{s}
	for _, failure := range []string{"subscriber connection failed", "publisher connection failed", "ws connect failed", "DNS resolve failed"} {
		status.EmitStatusError(failure)
		if got := s.Snapshot(); got.State != "reconnecting" || got.ErrorCode != "" {
			t.Fatalf("provider error interrupted the retry: %q", got.State)
		}
		for _, update := range []string{common.StatusTunnelLost, common.StatusReconnecting, common.StatusTunnelConnected} {
			status.EmitStatus(update)
			if got := s.Snapshot().State; got != "reconnecting" {
				t.Fatalf("reported %q before receiving the new tunnel", got)
			}
		}
		s.connected(dormantTunnel{})
		if s.Snapshot().State != "connected" || s.bridge != bridge {
			t.Fatal("retry must restore the existing bridge")
		}
	}
}

func TestTelemostInvalidParamsAreTerminal(t *testing.T) {
	s := &Session{config: Config{Provider: "telemost"}, state: "starting"}
	status := telemostStatus{s}
	// Malformed JSON returns before any provider I/O.
	s.provider = joiner.NewTelemostHeadlessJoiner(s.recordEvent, s.resolve, status, s, nil, nil)
	s.runProvider("{")
	if got := s.Snapshot().State; got != "failed" {
		t.Fatalf("provider exit must be terminal: %q", got)
	}
	status.EmitStatus(common.StatusReconnecting)
	s.connected(dormantTunnel{})
	if s.Snapshot().State != "failed" || s.bridge != nil {
		t.Fatal("late callbacks revived a failed provider")
	}
}

func TestTelemostListenerFailureCannotBeRetriedByProvider(t *testing.T) {
	s := &Session{config: Config{Provider: "telemost"}, state: "connected"}
	s.EmitStatusError("") // local listener, not a provider error
	telemostStatus{s}.EmitStatusError("subscriber connection failed")
	if s.Snapshot().State != "failed" {
		t.Fatal("provider retry masked a terminal listener failure")
	}
}

type retryProvider struct {
	dormantProvider
	session  *Session
	retrying chan struct{}
}

func (p retryProvider) RunWithParams(string) {
	p.session.EmitStatus(common.StatusTunnelLost)
	close(p.retrying)
	<-p.session.ctx.Done()
}

func TestTelemostStopDuringRetry(t *testing.T) {
	testStopDuringRetry(t, "telemost")
}

func TestBitrixStopDuringRetry(t *testing.T) {
	testStopDuringRetry(t, "bitrix")
}

func testStopDuringRetry(t *testing.T, providerName string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &Session{ctx: ctx, cancel: cancel, config: Config{Provider: providerName}, state: "connected", done: make(chan struct{})}
	retrying := make(chan struct{})
	s.provider = retryProvider{session: s, retrying: retrying}
	go func() {
		defer close(s.done)
		s.runProvider("{}")
	}()
	<-retrying
	if s.Snapshot().State != "reconnecting" {
		t.Fatal("tunnel loss should be visible before retry")
	}
	if !s.Stop(time.Second) {
		t.Fatal("retry did not stop")
	}
	s.EmitStatusError("late failure")
	s.EmitStatus(common.StatusReconnecting)
	s.connected(dormantTunnel{})
	if got := s.Snapshot(); got.State != "stopped" || got.ErrorCode != "" || s.bridge != nil {
		t.Fatalf("late events changed a stopped session: %q", got.State)
	}
}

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
