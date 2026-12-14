package engine

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

func bootstrapListeners(t *testing.T) (*net.UDPConn, *net.TCPListener) {
	t.Helper()
	// TCP and UDP have independent ephemeral port ranges. Retry if the TCP
	// port is already in use for UDP on the same loopback address.
	ip := net.IPv4(127, 0, 0, 1)
	var err error
	for range 10 {
		tcp, listenErr := net.ListenTCP("tcp4", &net.TCPAddr{IP: ip})
		if listenErr != nil {
			t.Fatal(listenErr)
		}
		var udp *net.UDPConn
		udp, err = net.ListenUDP("udp4", &net.UDPAddr{IP: ip, Port: tcp.Addr().(*net.TCPAddr).Port})
		if err == nil {
			t.Cleanup(func() { udp.Close(); tcp.Close() })
			deadline := time.Now().Add(5 * time.Second)
			udp.SetDeadline(deadline)
			tcp.SetDeadline(deadline)
			return udp, tcp
		}
		tcp.Close()
	}
	t.Fatal(err)
	return nil, nil
}

func TestLookupBootstrap(t *testing.T) {
	const host = "bootstrap.sbp-test.invalid."
	wantIP := [4]byte{192, 0, 2, 41}
	answer := func(t *testing.T, data []byte, notFound bool) []byte {
		t.Helper()
		var query dnsmessage.Message
		if err := query.Unpack(data); err != nil {
			t.Fatal(err)
		}
		if query.Response || len(query.Questions) != 1 || query.Questions[0].Name.String() != host ||
			query.Questions[0].Type != dnsmessage.TypeA || query.Questions[0].Class != dnsmessage.ClassINET {
			t.Fatal("expected a single bootstrap A query")
		}
		reply := dnsmessage.Message{
			Header:    dnsmessage.Header{ID: query.ID, Response: true, RecursionDesired: query.RecursionDesired, RecursionAvailable: true},
			Questions: query.Questions,
		}
		if notFound {
			reply.RCode = dnsmessage.RCodeNameError
		} else {
			reply.Answers = []dnsmessage.Resource{{
				Header: dnsmessage.ResourceHeader{Name: query.Questions[0].Name, Class: dnsmessage.ClassINET, TTL: 60},
				Body:   &dnsmessage.AResource{A: wantIP},
			}}
		}
		wire, err := reply.Pack()
		if err != nil {
			t.Fatal(err)
		}
		return wire
	}

	for _, tc := range []struct {
		name                  string
		tcp, cancel, notFound bool
	}{
		{name: "udp_success"},
		{name: "udp_lost_tcp_same_resolver", tcp: true},
		{name: "cancel_pending_udp", cancel: true},
		{name: "nxdomain_without_retry", notFound: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			udp, tcp := bootstrapListeners(t)
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			timeout := 2 * time.Second
			if tc.tcp {
				timeout = 400 * time.Millisecond
			}
			var ips []net.IP
			var lookupErr error
			retries := 0
			done := make(chan struct{})
			go func() {
				defer close(done)
				ips, lookupErr = lookupBootstrap(ctx, host, udp.LocalAddr().String(), timeout, func() { retries++ })
			}()

			var packet [4096]byte
			n, client, err := udp.ReadFromUDP(packet[:])
			if err != nil {
				t.Fatal(err)
			}
			response := answer(t, packet[:n], tc.notFound)
			switch {
			case tc.cancel:
				// Cancel after observing a real query, before its attempt timeout.
				cancel()
			case tc.tcp:
				// Drop the datagram. The retry must arrive at this exact IP and port.
				c, err := tcp.AcceptTCP()
				if err != nil {
					t.Fatal(err)
				}
				defer c.Close()
				c.SetDeadline(time.Now().Add(2 * time.Second))
				var size [2]byte
				if _, err := io.ReadFull(c, size[:]); err != nil {
					t.Fatal(err)
				}
				query := make([]byte, binary.BigEndian.Uint16(size[:]))
				if _, err := io.ReadFull(c, query); err != nil {
					t.Fatal(err)
				}
				response = answer(t, query, false)
				if _, err := c.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(response))), response...)); err != nil {
					t.Fatal(err)
				}
			default:
				if _, err := udp.WriteToUDP(response, client); err != nil {
					t.Fatal(err)
				}
			}

			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("bootstrap lookup did not finish")
			}
			if tc.tcp && retries != 1 || !tc.tcp && retries != 0 {
				t.Fatalf("unexpected number of TCP retries: %d", retries)
			}
			var dnsErr *net.DNSError
			switch {
			case tc.cancel:
				if !errors.Is(lookupErr, context.Canceled) || len(ips) != 0 {
					t.Fatalf("canceled query returned %v, %v", ips, lookupErr)
				}
			case tc.notFound:
				if !errors.As(lookupErr, &dnsErr) || !dnsErr.IsNotFound || len(ips) != 0 {
					t.Fatalf("NXDOMAIN returned %v, %v", ips, lookupErr)
				}
			default:
				if lookupErr != nil || len(ips) != 1 || !ips[0].Equal(net.IP(wantIP[:])) {
					t.Fatalf("unexpected bootstrap answer %v, %v", ips, lookupErr)
				}
			}
		})
	}
}
