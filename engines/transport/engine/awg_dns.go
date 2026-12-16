package engine

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"slices"
	"strings"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// The netstack resolver waits five seconds per DNS server. The first server
// alone can exhaust the HTTPS probe. Stagger lookups inside the tunnel and
// keep the first one alive during a cold handshake. Never use host DNS.
type awgResolver struct {
	ctx     context.Context
	session *awgSession
	dial    func(context.Context, string, string) (net.Conn, error)
	servers []string
	types   []dnsmessage.Type
	delay   time.Duration
}

func newAWGResolver(ctx context.Context, s *awgSession, c awgConfig, dial func(context.Context, string, string) (net.Conn, error)) *awgResolver {
	r := &awgResolver{ctx: ctx, session: s, dial: dial, delay: 650 * time.Millisecond}
	v4 := slices.ContainsFunc(c.addresses, netip.Addr.Is4)
	v6 := slices.ContainsFunc(c.addresses, netip.Addr.Is6)
	if v4 {
		r.types = append(r.types, dnsmessage.TypeA)
	}
	if v6 {
		r.types = append(r.types, dnsmessage.TypeAAAA)
	}
	for _, ip := range c.dns {
		if ip.Is4() && !v4 || ip.Is6() && !v6 {
			continue
		}
		addr := netip.AddrPortFrom(ip, 53).String()
		if !slices.Contains(r.servers, addr) {
			r.servers = append(r.servers, addr)
		}
	}
	return r
}

func (r *awgResolver) Resolve(parent context.Context, host string) (context.Context, net.IP, error) {
	if ip := net.ParseIP(host); ip != nil {
		return parent, ip, nil
	}
	ctx, cancel := context.WithTimeout(parent, 4*time.Second)
	defer cancel()
	stop := context.AfterFunc(r.ctx, cancel)
	defer stop()
	name, err := dnsmessage.NewName(strings.TrimSuffix(host, ".") + ".")
	if err == nil && r.ctx.Err() == nil && ctx.Err() == nil {
		if ip := r.lookup(ctx, name); ip != nil {
			r.session.dnsReady.Add(1)
			return parent, ip, nil
		}
	}
	r.session.dnsFailed.Add(1)
	return parent, nil, errors.New("tunnel DNS lookup failed")
}

type awgDNSReply struct {
	ip       net.IP
	notFound bool
}

func (r *awgResolver) lookup(ctx context.Context, name dnsmessage.Name) net.IP {
	replies := make(chan awgDNSReply)
	next, pending := 0, 0
	timer := time.NewTimer(r.delay)
	defer timer.Stop()
	start := func() {
		server := r.servers[next]
		next++
		for _, kind := range r.types {
			pending++
			go func() {
				result := r.query(ctx, server, dnsmessage.Question{Name: name, Type: kind, Class: dnsmessage.ClassINET})
				select {
				case replies <- result:
				case <-ctx.Done():
				}
			}()
		}
		timer.Reset(r.delay)
	}
	for pending > 0 || next < len(r.servers) {
		if ctx.Err() != nil {
			return nil
		}
		if pending == 0 {
			start()
		}
		select {
		case <-ctx.Done():
			return nil
		case result := <-replies:
			if result.ip != nil || result.notFound {
				return result.ip
			}
			pending--
		case <-timer.C:
			if next < len(r.servers) {
				start()
			}
		}
	}
	return nil
}

func (r *awgResolver) query(ctx context.Context, server string, q dnsmessage.Question) awgDNSReply {
	var id [2]byte
	rand.Read(id[:])
	msg := dnsmessage.Message{Header: dnsmessage.Header{ID: binary.BigEndian.Uint16(id[:]), RecursionDesired: true}, Questions: []dnsmessage.Question{q}}
	wire, err := msg.Pack()
	if err != nil {
		return awgDNSReply{}
	}
	for _, protocol := range []string{"udp", "tcp"} {
		reply, err := r.exchange(ctx, protocol, server, wire)
		if err != nil || !reply.Response || reply.ID != msg.ID || len(reply.Questions) != 1 || reply.Questions[0] != q {
			return awgDNSReply{}
		}
		if reply.Truncated {
			continue
		}
		if reply.RCode != dnsmessage.RCodeSuccess {
			return awgDNSReply{notFound: reply.RCode == dnsmessage.RCodeNameError}
		}
		name := q.Name.String()
		for _, rr := range reply.Answers {
			if rr.Header.Class != dnsmessage.ClassINET || !strings.EqualFold(name, rr.Header.Name.String()) {
				continue
			}
			switch a := rr.Body.(type) {
			case *dnsmessage.CNAMEResource:
				name = a.CNAME.String()
			case *dnsmessage.AResource:
				if q.Type == dnsmessage.TypeA {
					return awgDNSReply{ip: net.IP(a.A[:])}
				}
			case *dnsmessage.AAAAResource:
				if q.Type == dnsmessage.TypeAAAA {
					return awgDNSReply{ip: net.IP(a.AAAA[:])}
				}
			}
		}
		break
	}
	return awgDNSReply{}
}

func (r *awgResolver) exchange(ctx context.Context, proto, server string, wire []byte) (dnsmessage.Message, error) {
	var reply dnsmessage.Message
	conn, err := r.dial(ctx, proto, server)
	if err != nil {
		return reply, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	if proto == "tcp" {
		wire = append(binary.BigEndian.AppendUint16(nil, uint16(len(wire))), wire...)
	}
	if _, err := conn.Write(wire); err != nil {
		return reply, err
	}
	var data []byte
	if proto == "tcp" {
		var size [2]byte
		if _, err := io.ReadFull(conn, size[:]); err != nil {
			return reply, err
		}
		data = make([]byte, binary.BigEndian.Uint16(size[:]))
		if _, err := io.ReadFull(conn, data); err != nil {
			return reply, err
		}
	} else {
		data = make([]byte, 4096)
		n, err := conn.Read(data)
		if err != nil {
			return reply, err
		}
		data = data[:n]
	}
	err = reply.Unpack(data)
	return reply, err
}
