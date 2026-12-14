package engine

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/conn"
)

func testAWGSocket(t *testing.T) *net.UDPConn {
	t.Helper()
	socket, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { socket.Close() })
	socket.SetReadDeadline(time.Now().Add(3 * time.Second))
	return socket
}

// A single authenticated association on loopback. The server verifies all
// client requests before answering and never forwards any traffic.
func testAWGRelay(t *testing.T, failure string) (AWGUpstream, *net.UDPConn, <-chan net.Conn) {
	t.Helper()
	udp := testAWGSocket(t)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	u := AWGUpstream{Port: listener.Addr().(*net.TCPAddr).AddrPort().Port(), Username: "local-user", Password: "local-password"}
	connections := make(chan net.Conn, 1)
	done := make(chan struct{})
	t.Cleanup(func() {
		listener.Close()
		<-done
	})
	go func() {
		defer close(done)
		defer close(connections)
		c, err := listener.Accept()
		if err != nil {
			t.Errorf("missing local SOCKS client: %v", err)
			return
		}
		defer c.Close()
		c.SetDeadline(time.Now().Add(5 * time.Second))
		request := func(want []byte) bool {
			got := make([]byte, len(want))
			if _, err := io.ReadFull(c, got); err != nil || !bytes.Equal(got, want) {
				t.Error("unexpected local SOCKS request")
				return false
			}
			return true
		}
		if !request([]byte{5, 1, 2}) {
			return
		}
		if failure == "no-auth" {
			c.Write([]byte{5, 0})
			return
		}
		c.Write([]byte{5, 2})
		if !request([]byte("\x01\x0alocal-user\x0elocal-password")) {
			return
		}
		if failure == "password" {
			c.Write([]byte{1, 1})
			return
		}
		c.Write([]byte{1, 0})
		if !request([]byte{5, 3, 0, 1, 0, 0, 0, 0, 0, 0}) {
			return
		}
		bound := []byte{5, 0, 0, 1, 127, 0, 0, 1}
		port := udp.LocalAddr().(*net.UDPAddr).AddrPort().Port()
		switch failure {
		case "any":
			clear(bound[4:])
		case "refused":
			bound[1] = 5
		case "remote":
			bound[4] = 192
		case "other-loopback":
			bound[7] = 2
		case "zero-port":
			port = 0
		}
		c.Write(binary.BigEndian.AppendUint16(bound, port))
		connections <- c
		var scratch [1]byte
		c.Read(scratch[:])
	}()
	return u, udp, connections
}

func TestAWGChainRequiresExplicitCredentialsAndNumericPeer(t *testing.T) {
	upstream := &AWGUpstream{Port: 10808, Username: "user", Password: "password"}
	valid := map[string]any{"configuration": testAWGConfig(), "require_upstream": true}
	for _, tc := range []struct {
		upstream *AWGUpstream
		params   map[string]any
	}{
		{nil, valid},
		{upstream, map[string]any{"configuration": testAWGConfig()}},
		{upstream, map[string]any{"configuration": testAWGConfig(), "require_upstream": false}},
		{upstream, map[string]any{"configuration": strings.Replace(testAWGConfig(), "127.0.0.1", "localhost", 1), "require_upstream": true}},
		{&AWGUpstream{Username: "user", Password: "password"}, valid},
		{&AWGUpstream{Port: 10808, Password: "password"}, valid},
		{&AWGUpstream{Port: 10808, Username: "user", Password: strings.Repeat("x", 256)}, valid},
	} {
		encoded, _ := json.Marshal(tc.params)
		if Validate(Config{Provider: "amneziawg", Params: encoded, AWGUpstream: tc.upstream}) == nil {
			t.Fatal("invalid chain could start in direct mode")
		}
	}
}

func TestAWGChainRejectsUnsafeSOCKSReplies(t *testing.T) {
	for _, failure := range []string{"no-auth", "password", "refused", "remote", "other-loopback", "zero-port"} {
		t.Run(failure, func(t *testing.T) {
			u, _, _ := testAWGRelay(t, failure)
			b := &awgSOCKSBind{upstream: u, peer: netip.MustParseAddrPort("192.0.2.1:4444")}
			defer b.Close()
			if _, _, err := b.Open(0); !errors.Is(err, errAWGUpstream) {
				t.Fatalf("unsafe relay was not rejected: %v", err)
			}
		})
	}
}

func TestAWGChainUDPRoundTrip(t *testing.T) {
	for _, tc := range []struct {
		peer, bound string
		header      []byte
	}{
		{"192.0.2.1:4444", "any", []byte{0, 0, 0, 1, 192, 0, 2, 1, 0x11, 0x5c}},
		{"[2001:db8::1]:4444", "", []byte{0, 0, 0, 4, 0x20, 1, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x11, 0x5c}},
	} {
		t.Run(tc.peer, func(t *testing.T) {
			u, relay, _ := testAWGRelay(t, tc.bound)
			b := &awgSOCKSBind{upstream: u, peer: netip.MustParseAddrPort(tc.peer)}
			fns, port, err := b.Open(0)
			if err != nil {
				t.Fatal(err)
			}
			defer b.Close()
			b.current.udp.SetReadDeadline(time.Now().Add(2 * time.Second))
			ep, err := b.ParseEndpoint(tc.peer)
			if err != nil {
				t.Fatal(err)
			}
			foreign := &conn.StdNetEndpoint{AddrPort: netip.MustParseAddrPort("192.0.2.2:4444")}
			if b.Send([][]byte{{1}}, foreign) == nil {
				t.Fatal("sent to a peer outside the configured chain")
			}
			if err := b.Send([][]byte{[]byte("out")}, ep); err != nil {
				t.Fatal(err)
			}
			buf := make([]byte, 128)
			n, client, err := relay.ReadFromUDP(buf)
			if err != nil || client.Port != int(port) || !bytes.Equal(buf[:n], append(tc.header, "out"...)) {
				t.Fatalf("unexpected SOCKS UDP payload or port: %v", err)
			}
			otherSocket := testAWGSocket(t)
			forged := append(bytes.Clone(tc.header), "forged"...)
			if _, err := otherSocket.WriteToUDP(forged, client); err != nil {
				t.Fatal(err)
			}
			for _, index := range []int{0, 2, 4, len(tc.header) - 1} {
				bad := bytes.Clone(forged)
				bad[index] ^= 1
				if _, err := relay.WriteToUDP(bad, client); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := relay.WriteToUDP(append(tc.header, "in"...), client); err != nil {
				t.Fatal(err)
			}
			sizes, endpoints := make([]int, 1), make([]conn.Endpoint, 1)
			read := func() (int, error) { return fns[0]([][]byte{buf}, sizes, endpoints) }
			if n, err := read(); err != nil || n != 1 || string(buf[:sizes[0]]) != "in" || endpoints[0].DstToString() != tc.peer {
				t.Fatalf("wrong packet received from relay: %v", err)
			}
			b.Close()
			if _, err := read(); !errors.Is(err, net.ErrClosed) || !errors.Is(b.Send([][]byte{{1}}, ep), net.ErrClosed) {
				t.Fatal("closed association remained usable")
			}
			reused, err := net.ListenUDP("udp4", client)
			if err != nil {
				t.Fatal("chain kept the UDP port after close")
			}
			reused.Close()
		})
	}
}

func testAWGChainConfig(t *testing.T, u AWGUpstream, endpoint string) Config {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	listener.Close()
	// Send a handshake immediately, without optional zero-length padding datagrams.
	raw := strings.Replace(testAWGConfig(), "Jc = 3", "Jc = 0", 1) + "PersistentKeepalive = 5\n"
	raw = strings.Replace(raw, "127.0.0.1:9", endpoint, 1)
	params, _ := json.Marshal(map[string]any{"configuration": raw, "require_upstream": true})
	return Config{Provider: "amneziawg", Port: port, Username: strings.Repeat("u", 16), Password: strings.Repeat("p", 32), Params: params, AWGUpstream: &u}
}

func TestAWGChainNoFallbackOnAuthenticationFailure(t *testing.T) {
	u, _, _ := testAWGRelay(t, "password")
	peer := testAWGSocket(t)
	session, err := New(testAWGChainConfig(t, u, peer.LocalAddr().String()))
	if err == nil {
		session.Stop(time.Second)
		t.Fatal("proxy started without the required upstream")
	}
	peer.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	var packet [4096]byte
	if _, _, err := peer.ReadFromUDP(packet[:]); err == nil {
		t.Fatal("AWG sent a direct packet after SOCKS authentication failed")
	} else if e, ok := err.(net.Error); !ok || !e.Timeout() {
		t.Fatal(err)
	}
}

func TestAWGChainSessionStopsOnControlLoss(t *testing.T) {
	u, relay, connections := testAWGRelay(t, "any")
	session, err := New(testAWGChainConfig(t, u, "127.0.0.1:9"))
	if err != nil {
		t.Fatal(err)
	}
	defer session.Stop(time.Second)
	buf := make([]byte, 4096)
	n, _, err := relay.ReadFromUDP(buf)
	if err != nil || n <= 10 || !bytes.Equal(buf[:10], []byte{0, 0, 0, 1, 127, 0, 0, 1, 0, 9}) {
		t.Fatalf("AWG relay datagram has length %d and header %x: %v", n, buf[:10], err)
	}
	(<-connections).Close()
	deadline := time.Now().Add(time.Second)
	for session.Snapshot().State == "connected" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if snapshot := session.Snapshot(); snapshot.State != "failed" || snapshot.ErrorCode != "awg_upstream_failed" {
		t.Fatal("upstream loss did not fail the AWG session")
	}
	if !session.Stop(time.Second) {
		t.Fatal("failed chain did not stop cleanly")
	}
}
