package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/miekg/dns"
	"github.com/sagernet/sing-box/adapter"
	M "github.com/sagernet/sing/common/metadata"
	"github.com/sagernet/sing/service"
)

const (
	queryLimit = 1024
	replyLimit = 16384
	udpBudget  = 1300 * time.Millisecond
	tcpBudget  = 1800 * time.Millisecond
)

type bootstrapInfo struct {
	Port uint16 `json:"port"`
	Key  string `json:"key"`
}

// Bootstrap must work even when Windows strict routing is enabled but the
// tunnel's SOCKS server is still starting. Only the helper's direct outbound
// can reach the configured IP. The caller never specifies a destination.
func startBootstrap(ctx context.Context, address string) (bootstrapInfo, func(), error) {
	ip, err := netip.ParseAddr(address)
	ip = ip.Unmap()
	if err != nil || ip.Zone() != "" || ip.IsUnspecified() || ip.IsMulticast() || ip.String() == "255.255.255.255" {
		return bootstrapInfo{}, nil, errors.New("invalid bootstrap DNS")
	}
	manager := service.FromContext[adapter.OutboundManager](ctx)
	if manager == nil {
		return bootstrapInfo{}, nil, errors.New("outbound manager missing")
	}
	direct, ok := manager.Outbound("transport")
	if !ok || direct.Type() != "direct" {
		return bootstrapInfo{}, nil, errors.New("direct transport missing")
	}
	dest := M.SocksaddrFrom(ip, 53)
	return listenBootstrap(ctx, func(ctx context.Context, network string) (net.Conn, error) {
		return direct.DialContext(ctx, network, dest)
	})
}

type bootstrapDial func(context.Context, string) (net.Conn, error)

func listenBootstrap(parent context.Context, dial bootstrapDial) (bootstrapInfo, func(), error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return bootstrapInfo{}, nil, err
	}
	var key [32]byte
	rand.Read(key[:])
	info := bootstrapInfo{uint16(listener.Addr().(*net.TCPAddr).Port), hex.EncodeToString(key[:])}
	ctx, cancel := context.WithCancel(parent)
	context.AfterFunc(ctx, func() { listener.Close() })
	var workers sync.WaitGroup
	slots := make(chan struct{}, 16)
	workers.Go(func() {
		for {
			c, err := listener.Accept()
			if err != nil {
				return
			}
			select {
			case slots <- struct{}{}:
				workers.Go(func() {
					defer func() { <-slots }()
					defer c.Close()
					stop := context.AfterFunc(ctx, func() { c.Close() })
					defer stop()
					serveBootstrap(ctx, c, key, dial)
				})
			default:
				c.Close()
			}
		}
	})
	return info, func() {
		cancel()
		workers.Wait()
	}, nil
}

func readDNSFrame(c io.Reader, limit int) []byte {
	var length [2]byte
	if _, err := io.ReadFull(c, length[:]); err != nil {
		return nil
	}
	size := int(binary.BigEndian.Uint16(length[:]))
	if size < 12 || size > limit {
		return nil
	}
	buf := make([]byte, size)
	if _, err := io.ReadFull(c, buf); err != nil {
		return nil
	}
	return buf
}

func dnsFrame(payload []byte) []byte {
	return append(binary.BigEndian.AppendUint16(nil, uint16(len(payload))), payload...)
}

// Accept only an ordinary address query with an optional empty EDNS0 OPT
// record (Go's resolver sends one by default). No extra payloads or updates.
func bootstrapQuery(raw []byte) *dns.Msg {
	var q dns.Msg
	if q.Unpack(raw) != nil || q.Response || q.Opcode != dns.OpcodeQuery || q.Truncated ||
		q.Authoritative || q.RecursionAvailable || q.Zero || q.Rcode != dns.RcodeSuccess ||
		len(q.Question) != 1 || len(q.Answer) != 0 || len(q.Ns) != 0 || len(q.Extra) > 1 {
		return nil
	}
	question := q.Question[0]
	if question.Qclass != dns.ClassINET || (question.Qtype != dns.TypeA && question.Qtype != dns.TypeAAAA) {
		return nil
	}
	if len(q.Extra) != 0 {
		opt := q.IsEdns0()
		if opt == nil || opt.Hdr.Name != "." || opt.Version() != 0 || len(opt.Option) != 0 {
			return nil
		}
	}
	// Unpack alone tolerates bytes beyond the declared sections.
	wire, err := q.Pack()
	if err != nil || !bytes.Equal(wire, raw) {
		return nil
	}
	return &q
}

func serveBootstrap(ctx context.Context, c net.Conn, key [32]byte, dial bootstrapDial) {
	var supplied [32]byte
	if c.SetReadDeadline(time.Now().Add(time.Second)) != nil {
		return
	}
	if _, err := io.ReadFull(c, supplied[:]); err != nil || subtle.ConstantTimeCompare(supplied[:], key[:]) != 1 {
		return
	}
	request := readDNSFrame(c, queryLimit)
	q := bootstrapQuery(request)
	if q == nil {
		return
	}
	answer := bootstrapExchange(ctx, dial, "udp", udpBudget, q, request)
	if len(answer) == 0 && ctx.Err() == nil {
		answer = bootstrapExchange(ctx, dial, "tcp", tcpBudget, q, request)
	}
	if len(answer) == 0 {
		answer, _ = new(dns.Msg).SetRcode(q, dns.RcodeServerFailure).Pack()
	}
	if c.SetWriteDeadline(time.Now().Add(time.Second)) == nil {
		_, _ = c.Write(dnsFrame(answer))
	}
}

func bootstrapExchange(parent context.Context, dial bootstrapDial, network string, budget time.Duration, q *dns.Msg, request []byte) []byte {
	ctx, cancel := context.WithTimeout(parent, budget)
	defer cancel()
	c, err := dial(ctx, network)
	if err != nil {
		return nil
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	if c.SetDeadline(deadline) != nil {
		return nil
	}
	var reply []byte
	if network == "tcp" {
		if _, err := c.Write(dnsFrame(request)); err != nil {
			return nil
		}
		reply = readDNSFrame(c, replyLimit)
	} else {
		if _, err := c.Write(request); err != nil {
			return nil
		}
		buf := make([]byte, replyLimit+1)
		n, err := c.Read(buf)
		if err != nil || n > replyLimit {
			return nil
		}
		reply = buf[:n]
	}
	var response dns.Msg
	if response.Unpack(reply) != nil || !response.Response || response.Truncated ||
		response.Id != q.Id || response.Opcode != dns.OpcodeQuery || len(response.Question) != 1 {
		return nil
	}
	got, want := response.Question[0], q.Question[0]
	if !strings.EqualFold(got.Name, want.Name) || got.Qtype != want.Qtype || got.Qclass != want.Qclass {
		return nil
	}
	return reply
}
