package engine

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

func TestAuthenticatedBootstrapRejectsMalformedConfiguration(t *testing.T) {
	key := strings.Repeat("12ab", 16)
	for _, field := range []string{
		"null", "{}",
		fmt.Sprintf(`{"key":%q,"port":0}`, key),
		fmt.Sprintf(`{"key":%q,"port":65536}`, key),
		fmt.Sprintf(`{"key":%q,"port":10808}`, strings.ToUpper(key)),
		fmt.Sprintf(`{"key":%q,"port":10808}`, key[:62]),
		fmt.Sprintf(`{"key":%q,"port":10808}`, key+"ab"),
		fmt.Sprintf(`{"key":%q,"port":10808}`, key[:63]+"z"),
	} {
		var config Config
		err := json.Unmarshal([]byte(`{"bootstrap_dns":"127.0.0.1","bootstrap":`+field+`}`), &config)
		if err == nil || strings.Contains(err.Error(), key[:16]) {
			t.Fatal("invalid bootstrap accepted or exposed a credential")
		}
	}
}

func TestAuthenticatedBootstrap(t *testing.T) {
	const hostname = "transport.sbp-test.invalid."
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i * 7)
	}
	for _, tc := range []struct {
		name   string
		kind   dnsmessage.Type
		reject bool
	}{
		{"provider_A", dnsmessage.TypeA, false},
		{"resolver_AAAA", dnsmessage.TypeAAAA, false},
		{"service_rejects_query", dnsmessage.TypeA, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, listener := bootstrapListeners(t)
			raw := fmt.Sprintf(`{"bootstrap_dns":"127.0.0.1","bootstrap":{"port":%d,"key":%q}}`,
				listener.Addr().(*net.TCPAddr).Port, hex.EncodeToString(key))
			var config Config
			if err := json.Unmarshal([]byte(raw), &config); err != nil {
				t.Fatal(err)
			}
			resolver := config.Bootstrap.Resolver
			if resolver == nil || !resolver.PreferGo || resolver.Dial == nil {
				t.Fatal("authenticated resolver not selected")
			}
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			session := &Session{ctx: ctx, config: config}
			done := make(chan struct{})
			var got string
			var lookupErr error
			go func() {
				defer close(done)
				if tc.kind == dnsmessage.TypeA {
					got, lookupErr = session.resolve(hostname)
					return
				}
				var ips []net.IP
				ips, lookupErr = resolver.LookupIP(ctx, "ip6", hostname)
				if len(ips) == 1 {
					got = ips[0].String()
				}
			}()

			// The service accepts one query per connection. Closing the listener
			// also makes retries on rejected credentials fail immediately.
			client, err := listener.AcceptTCP()
			if err != nil {
				t.Fatal(err)
			}
			listener.Close()
			defer client.Close()
			client.SetDeadline(time.Now().Add(2 * time.Second))
			var token [32]byte
			if _, err := io.ReadFull(client, token[:]); err != nil || !bytes.Equal(token[:], key) {
				t.Fatal("service did not receive the 32-byte binary credential first")
			}
			var size [2]byte
			if _, err := io.ReadFull(client, size[:]); err != nil {
				t.Fatal(err)
			}
			request := make([]byte, binary.BigEndian.Uint16(size[:]))
			if _, err := io.ReadFull(client, request); err != nil {
				t.Fatal(err)
			}
			var msg dnsmessage.Message
			if err := msg.Unpack(request); err != nil || msg.Response || len(msg.Questions) != 1 ||
				msg.Questions[0].Name.String() != hostname || msg.Questions[0].Type != tc.kind {
				t.Fatal("unexpected authenticated DNS request")
			}
			want := "192.0.2.17"
			if !tc.reject {
				msg.Response = true
				msg.Additionals = nil
				rr := dnsmessage.Resource{
					Header: dnsmessage.ResourceHeader{Name: msg.Questions[0].Name, Class: dnsmessage.ClassINET, TTL: 60},
					Body:   &dnsmessage.AResource{A: [4]byte{192, 0, 2, 17}},
				}
				if tc.kind == dnsmessage.TypeAAAA {
					want = "2001:db8::17"
					rr.Body = &dnsmessage.AAAAResource{AAAA: [16]byte(net.ParseIP(want))}
				}
				msg.Answers = []dnsmessage.Resource{rr}
				response, err := msg.Pack()
				if err != nil {
					t.Fatal(err)
				}
				if _, err := client.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(response))), response...)); err != nil {
					t.Fatal(err)
				}
			}
			client.Close()
			select {
			case <-done:
			case <-ctx.Done():
				t.Fatal("lookup outlived local DNS service")
			}
			metrics := session.Snapshot().Metrics
			if tc.reject {
				if lookupErr == nil || got != "" || metrics["dns_started"] != 1 || metrics["dns_failed"] != 1 ||
					metrics["dns_tcp"] != 0 || metrics["dns_ready"] != 0 {
					t.Fatal("service rejection did not fail the lookup cleanly")
				}
			} else if lookupErr != nil || got != want {
				t.Fatalf("got %q, %v, want %q", got, lookupErr, want)
			} else if tc.kind == dnsmessage.TypeA && (metrics["dns_started"] != 1 || metrics["dns_ready"] != 1 || metrics["dns_failed"] != 0) {
				t.Fatal("provider DNS progress metrics missing")
			}
		})
	}
}

func TestAuthenticatedBootstrapRespectsCancellation(t *testing.T) {
	_, listener := bootstrapListeners(t)
	var config Config
	raw := fmt.Sprintf(`{"bootstrap":{"port":%d,"key":%q}}`, listener.Addr().(*net.TCPAddr).Port, strings.Repeat("ab", 32))
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if c, err := config.Bootstrap.Resolver.Dial(ctx, "udp", "127.0.0.1:0"); !errors.Is(err, context.Canceled) || c != nil {
		t.Fatal("canceled authenticated dial opened a socket")
	}
}
