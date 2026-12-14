package main

import (
	"context"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/miekg/dns"
	"github.com/sagernet/sing-box/adapter"
	M "github.com/sagernet/sing/common/metadata"
	"github.com/sagernet/sing/service"
)

type fakeManager struct {
	adapter.OutboundManager
	direct adapter.Outbound
}

func (m fakeManager) Outbound(tag string) (adapter.Outbound, bool) {
	return m.direct, tag == "transport"
}

type fakeDirect struct {
	adapter.Outbound
	test     *testing.T
	mode     string
	udp, tcp atomic.Int32
}

func (f *fakeDirect) Type() string { return "direct" }

// All upstream I/O uses net.Pipe, including the UDP timeout case.
func (f *fakeDirect) DialContext(ctx context.Context, network string, dest M.Socksaddr) (net.Conn, error) {
	if dest.Addr.String() != "192.0.2.53" || dest.Port != 53 || dest.Fqdn != "" {
		f.test.Error("unexpected bootstrap destination")
		return nil, errors.New("wrong destination")
	}
	switch network {
	case "udp":
		f.udp.Add(1)
	case "tcp":
		f.tcp.Add(1)
	default:
		f.test.Error("unexpected network")
		return nil, errors.New("wrong network")
	}
	client, server := net.Pipe()
	go func() {
		defer server.Close()
		var wire []byte
		if network == "tcp" {
			wire = readDNSFrame(server, queryLimit)
		} else {
			wire = make([]byte, queryLimit)
			n, _ := server.Read(wire)
			wire = wire[:n]
			if f.mode == "timeout" {
				<-ctx.Done()
				return
			}
		}
		var q dns.Msg
		if q.Unpack(wire) != nil || len(q.Question) != 1 {
			return
		}
		reply := new(dns.Msg).SetReply(&q)
		switch {
		case f.mode == "tc" && network == "udp":
			reply.Truncated = true
		case f.mode == "bad-id":
			reply.Id++
		case f.mode == "nxdomain":
			reply.Rcode = dns.RcodeNameError
		default:
			reply.Answer = []dns.RR{&dns.A{
				Hdr: dns.RR_Header{Name: q.Question[0].Name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 10},
				A:   net.IPv4(192, 0, 2, 1),
			}}
		}
		answer, _ := reply.Pack()
		if network == "tcp" {
			answer = dnsFrame(answer)
		}
		_, _ = server.Write(answer)
	}()
	return client, nil
}

func testListener(t *testing.T, mode string) (string, []byte, *fakeDirect, func()) {
	t.Helper()
	direct := &fakeDirect{test: t, mode: mode}
	ctx := service.ContextWith[adapter.OutboundManager](t.Context(), fakeManager{direct: direct})
	for _, invalid := range []string{"example.org", "192.0.2.53:53", "::", "224.0.0.1"} {
		if _, stop, err := startBootstrap(ctx, invalid); err == nil {
			stop()
			t.Fatal("invalid DNS destination accepted")
		}
	}
	info, stop, err := startBootstrap(ctx, "192.0.2.53")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	key, err := hex.DecodeString(info.Key)
	if err != nil || len(key) != 32 || info.Port == 0 || info.Key != strings.ToLower(info.Key) {
		t.Fatal("incorrect bootstrap credentials")
	}
	return net.JoinHostPort("127.0.0.1", strconv.Itoa(int(info.Port))), key, direct, stop
}

func TestBootstrapWithGoResolver(t *testing.T) {
	for _, mode := range []string{"udp", "tc", "timeout"} {
		t.Run(mode, func(t *testing.T) {
			addr, key, direct, _ := testListener(t, mode)
			resolver := &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
				c, err := (&net.Dialer{}).DialContext(ctx, "tcp4", addr)
				if err != nil {
					return nil, err
				}
				if _, err := c.Write(key); err != nil {
					c.Close()
					return nil, err
				}
				return c, nil
			}}
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			ips, err := resolver.LookupIP(ctx, "ip4", "bootstrap.example.invalid.")
			if err != nil || len(ips) != 1 || ips[0].String() != "192.0.2.1" {
				t.Fatalf("bootstrap lookup failed: %v", err)
			}
			wantTCP := int32(1)
			if mode == "udp" {
				wantTCP = 0
			}
			if direct.udp.Load() != 1 || direct.tcp.Load() != wantTCP {
				t.Fatal("unexpected fallback")
			}
		})
	}
}

func TestBootstrapRejectsInvalidQueries(t *testing.T) {
	for _, kind := range []uint16{dns.TypeA, dns.TypeAAAA, dns.TypeTXT, dns.TypeAXFR} {
		q := new(dns.Msg).SetQuestion("bootstrap.example.invalid.", kind)
		q.SetEdns0(1232, false)
		wire, _ := q.Pack()
		if (bootstrapQuery(wire) != nil) != (kind == dns.TypeA || kind == dns.TypeAAAA) {
			t.Fatal("wrong query type accepted")
		}
		if bootstrapQuery(append(wire, 0)) != nil {
			t.Fatal("trailing bytes accepted")
		}
	}
	for _, mutate := range []func(*dns.Msg){
		func(q *dns.Msg) { q.Question[0].Qclass = dns.ClassCHAOS },
		func(q *dns.Msg) { q.Question = append(q.Question, q.Question[0]) },
		func(q *dns.Msg) { q.Response = true },
		func(q *dns.Msg) { q.Opcode = dns.OpcodeUpdate },
		func(q *dns.Msg) {
			q.Extra = []dns.RR{&dns.TXT{Hdr: dns.RR_Header{Name: ".", Rrtype: dns.TypeTXT, Class: dns.ClassINET}}}
		},
	} {
		q := new(dns.Msg).SetQuestion("bootstrap.example.invalid.", dns.TypeA)
		mutate(q)
		wire, err := q.Pack()
		if err != nil || bootstrapQuery(wire) != nil {
			t.Fatal("invalid query not rejected")
		}
	}
}

func TestBootstrapAuthenticationAndShutdown(t *testing.T) {
	addr, key, direct, stop := testListener(t, "udp")
	_, differentKey, _, _ := testListener(t, "udp")
	q, _ := new(dns.Msg).SetQuestion("bootstrap.example.invalid.", dns.TypeA).Pack()
	for _, request := range [][]byte{append(differentKey, dnsFrame(q)...), append(key, 0xff, 0xff)} {
		c, err := net.DialTimeout("tcp4", addr, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		c.SetDeadline(time.Now().Add(2 * time.Second))
		c.Write(request)
		n, err := c.Read(make([]byte, 1))
		c.Close()
		if n != 0 || err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
			t.Fatal("unauthorized request was not closed immediately")
		}
	}
	if direct.udp.Load() != 0 || direct.tcp.Load() != 0 {
		t.Fatal("invalid request reached upstream")
	}
	c, err := net.DialTimeout("tcp4", addr, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	stop()
	c.SetDeadline(time.Now().Add(time.Second))
	if _, err := c.Read(make([]byte, 1)); err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatal("session listener survived shutdown")
	}
	if next, err := net.DialTimeout("tcp4", addr, time.Second); err == nil {
		next.Close()
		t.Fatal("session listener accepted another client after shutdown")
	}
}

func TestBootstrapReturnsOneValidatedAnswer(t *testing.T) {
	for mode, want := range map[string]int{"nxdomain": dns.RcodeNameError, "bad-id": dns.RcodeServerFailure} {
		addr, key, direct, _ := testListener(t, mode)
		c, err := net.DialTimeout("tcp4", addr, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		c.SetDeadline(time.Now().Add(2 * time.Second))
		q := new(dns.Msg).SetQuestion("bootstrap.example.invalid.", dns.TypeA)
		request, _ := q.Pack()
		if _, err = c.Write(append(key, dnsFrame(request)...)); err != nil {
			t.Fatal(err)
		}
		var answer dns.Msg
		if answer.Unpack(readDNSFrame(c, replyLimit)) != nil || answer.Id != q.Id || answer.Rcode != want {
			t.Fatal("incorrect answer")
		}
		if _, err := c.Read(make([]byte, 1)); err != io.EOF {
			t.Fatal("connection not closed")
		}
		if mode == "nxdomain" && direct.tcp.Load() != 0 {
			t.Fatal("negative response retried")
		}
	}
}
