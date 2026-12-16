package engine

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/netip"
	"slices"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

func TestAWGTunnelDNS(t *testing.T) {
	const primary = "192.0.2.1:53"
	const secondary = "192.0.2.2:53"
	for _, tt := range []struct {
		name string
		want []string
		fail bool
	}{
		{"primary", []string{"udp " + primary}, false},
		{"silent primary", []string{"udp " + primary, "udp " + secondary}, false},
		{"negative", []string{"udp " + primary}, true},
		{"truncated", []string{"udp " + primary, "tcp " + primary}, false},
		{"wrong id", []string{"udp " + primary, "udp " + secondary}, true},
		{"cancel", []string{"udp " + primary}, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var mu sync.Mutex
			var calls []string
			var servers sync.WaitGroup
			session, cancel := context.WithCancel(t.Context())
			defer cancel()
			dial := func(ctx context.Context, proto, dest string) (net.Conn, error) {
				mu.Lock()
				calls = append(calls, proto+" "+dest)
				mu.Unlock()
				client, server := net.Pipe()
				servers.Go(func() {
					defer server.Close()
					server.SetDeadline(time.Now().Add(2 * time.Second))
					var data [512]byte
					n, err := server.Read(data[:])
					if err != nil {
						t.Error(err)
						return
					}
					if tt.name == "cancel" {
						cancel()
					}
					if tt.name == "cancel" || (tt.name == "silent primary" && dest == primary) {
						if _, err := server.Read(data[:]); err != io.EOF {
							t.Errorf("losing query was not closed: %v", err)
						}
						return
					}
					packet := data[:n]
					if proto == "tcp" {
						packet = packet[2:]
					}
					var msg dnsmessage.Message
					if err := msg.Unpack(packet); err != nil || len(msg.Questions) != 1 || msg.Questions[0].Type != dnsmessage.TypeA || msg.Questions[0].Name.String() != "probe.test." {
						t.Error("wrong tunnel query")
						return
					}
					msg.Response = true
					switch {
					case tt.name == "negative":
						msg.RCode = dnsmessage.RCodeNameError
					case tt.name == "truncated" && proto == "udp":
						msg.Truncated = true
					default:
						if tt.name == "wrong id" {
							msg.ID++
						}
						msg.Answers = []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: msg.Questions[0].Name, Class: dnsmessage.ClassINET}, Body: &dnsmessage.AResource{A: [4]byte{203, 0, 113, 7}}}}
					}
					answer, err := msg.Pack()
					if err != nil {
						t.Error(err)
						return
					}
					if proto == "tcp" {
						answer = append(binary.BigEndian.AppendUint16(nil, uint16(len(answer))), answer...)
					}
					if _, err = server.Write(answer); err != nil {
						t.Error(err)
					}
				})
				return client, nil
			}
			c := awgConfig{addresses: []netip.Addr{netip.MustParseAddr("10.0.0.1")}, dns: []netip.Addr{netip.MustParseAddr("2001:db8::1"), netip.MustParseAddr("192.0.2.1"), netip.MustParseAddr("192.0.2.1"), netip.MustParseAddr("192.0.2.2")}}
			s := &awgSession{}
			r := newAWGResolver(session, s, c, dial)
			r.delay = 100 * time.Millisecond
			ctx, stop := context.WithTimeout(t.Context(), time.Second)
			defer stop()
			if _, ip, err := r.Resolve(ctx, "192.0.2.5"); err != nil || ip.String() != "192.0.2.5" {
				t.Fatal("literal")
			}
			_, ip, err := r.Resolve(ctx, "probe.test")
			servers.Wait()
			if (err != nil) != tt.fail || (!tt.fail && ip.String() != "203.0.113.7") {
				t.Fatalf("address %v, error %v", ip, err)
			}
			mu.Lock()
			defer mu.Unlock()
			if !slices.Equal(calls, tt.want) {
				t.Fatalf("unexpected dial: %v", calls)
			}
			if s.dnsReady.Load()+s.dnsFailed.Load() != 1 || (s.dnsFailed.Load() == 1) != tt.fail {
				t.Error("bad DNS metrics")
			}
		})
	}
}
