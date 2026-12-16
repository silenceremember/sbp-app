package engine

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/conn"
	"github.com/amnezia-vpn/amneziawg-go/v3/device"
	"github.com/amnezia-vpn/amneziawg-go/v3/tun/netstack"
	socks "github.com/things-go/go-socks5"
)

type awgConfig struct {
	addresses, dns []netip.Addr
	mtu            int
	uapi           string
	peer           netip.AddrPort
}

func parseAWG(raw string) (awgConfig, error) {
	return parseAWGProfile(raw, false)
}

func parseAWGParams(config Config, params map[string]any) (awgConfig, error) {
	raw, ok := params["configuration"].(string)
	if !ok || config.TransportRoutes {
		return awgConfig{}, errors.New("invalid AmneziaWG proxy parameters")
	}
	if config.AWGUpstream == nil {
		if len(params) != 1 {
			return awgConfig{}, errors.New("invalid AmneziaWG proxy parameters")
		}
		return parseAWG(raw)
	}
	// Older transports reject unknown parameters. Require the marker and
	// credentials together so no partial configuration can select direct UDP.
	if len(params) != 2 || params["require_upstream"] != true || !config.AWGUpstream.valid() {
		return awgConfig{}, errAWGUpstream
	}
	return parseAWGProfile(raw, true)
}

func parseAWGProfile(raw string, chained bool) (awgConfig, error) {
	c := awgConfig{mtu: 1280}
	var uapi strings.Builder
	section := ""
	private, peer, endpoint, allowed := false, false, false, false
	fail := errors.New("invalid AmneziaWG proxy configuration")
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(strings.SplitN(line, "#", 2)[0])
		if line == "" {
			continue
		}
		if line == "[Interface]" && section == "" {
			section = "interface"
			continue
		}
		if line == "[Peer]" && section == "interface" {
			section = "peer"
			uapi.WriteString("replace_peers=true\n")
			continue
		}
		key, value, found := strings.Cut(line, "=")
		key, value = strings.ToLower(strings.TrimSpace(key)), strings.TrimSpace(value)
		if !found || value == "" || section == "" {
			return c, fail
		}
		if key == "address" || key == "dns" {
			if section != "interface" {
				return c, fail
			}
			for _, part := range strings.Split(value, ",") {
				part = strings.TrimSpace(part)
				var ip netip.Addr
				var err error
				if key == "address" {
					prefix, e := netip.ParsePrefix(part)
					err = e
					ip = prefix.Addr()
				} else {
					ip, err = netip.ParseAddr(part)
				}
				if err != nil || ip.IsUnspecified() || ip.IsMulticast() {
					return c, fail
				}
				if key == "address" {
					c.addresses = append(c.addresses, ip)
				} else {
					c.dns = append(c.dns, ip)
				}
			}
			continue
		}
		if key == "mtu" {
			var err error
			c.mtu, err = strconv.Atoi(value)
			if section != "interface" || err != nil || c.mtu < 576 || c.mtu > 9000 {
				return c, fail
			}
			continue
		}
		if key == "privatekey" || key == "publickey" || key == "presharedkey" || key == "headerprotectionkey" {
			decoded, err := base64.StdEncoding.DecodeString(value)
			if err != nil || len(decoded) != 32 {
				return c, fail
			}
			value = hex.EncodeToString(decoded)
			switch key {
			case "headerprotectionkey":
				if section != "interface" {
					return c, fail
				}
				key = "header_protection_key"
			case "privatekey":
				if section != "interface" || private {
					return c, fail
				}
				key = "private_key"
				private = true
			case "publickey":
				if section != "peer" || peer {
					return c, fail
				}
				key = "public_key"
				peer = true
			case "presharedkey":
				if section != "peer" || !peer {
					return c, fail
				}
				key = "preshared_key"
			}
		} else if section == "interface" {
			switch key {
			case "jc", "jmin", "jmax", "s1", "s2", "s3", "s4", "h1", "h2", "h3", "h4", "i1", "i2", "i3", "i4", "i5":
			case "listenport":
				key = "listen_port"
			case "contentpaddingaddition":
				key = "content_padding_addition"
			case "rekeyaftertime":
				key = "rekey_after_time"
			case "rekeytimeout":
				key = "rekey_timeout"
			case "rejectaftertime":
				key = "reject_after_time"
			case "keepalivetimeout":
				key = "keepalive_timeout"
			case "maxhandshakeattempts":
				key = "max_handshake_attempts"
			case "randomtrailers":
				key = "random_trailers"
			case "disablecookies":
				key = "disable_cookies"
			default:
				return c, fail
			}
		} else {
			if !peer {
				return c, fail
			}
			switch key {
			case "endpoint":
				if chained {
					// Resolving a hostname here would send DNS outside the chain.
					address, err := netip.ParseAddrPort(value)
					ip := address.Addr().Unmap()
					if err != nil || endpoint || address.Port() == 0 || ip.Zone() != "" || ip.IsUnspecified() || ip.IsMulticast() {
						return c, fail
					}
					c.peer = netip.AddrPortFrom(ip, address.Port())
					value = c.peer.String()
				} else {
					address, err := net.ResolveUDPAddr("udp", value)
					if err != nil || address.Port == 0 || address.IP.IsUnspecified() {
						return c, fail
					}
					value = address.String()
				}
				endpoint = true
			case "persistentkeepalive":
				key = "persistent_keepalive_interval"
			case "allowedips":
				for _, part := range strings.Split(value, ",") {
					prefix, err := netip.ParsePrefix(strings.TrimSpace(part))
					if err != nil {
						return c, fail
					}
					uapi.WriteString("allowed_ip=" + prefix.Masked().String() + "\n")
					allowed = true
				}
				continue
			default:
				return c, fail
			}
		}
		if key == "random_trailers" || key == "disable_cookies" {
			switch strings.ToLower(value) {
			case "on", "yes":
				value = "true"
			case "off", "no":
				value = "false"
			}
		}
		uapi.WriteString(key + "=" + value + "\n")
	}
	if !private || !peer || !endpoint || !allowed || len(c.addresses) == 0 {
		return c, fail
	}
	if len(c.dns) == 0 {
		c.dns = []netip.Addr{netip.MustParseAddr("1.1.1.1")}
	}
	c.uapi = uapi.String()
	return c, nil
}

type awgSession struct {
	dnsReady    atomic.Uint64
	dnsFailed   atomic.Uint64
	handshake   bool
	mu          sync.Mutex
	device      *device.Device
	upstream    *awgSOCKSBind
	listener    net.Listener
	connections map[net.Conn]bool
	cancel      context.CancelFunc
	done        chan struct{}
	state       string
	once        sync.Once
}

func newAWG(config Config, params map[string]any) (*awgSession, error) {
	c, err := parseAWGParams(config, params)
	if err != nil {
		return nil, err
	}
	tun, network, err := netstack.CreateNetTUN(c.addresses, c.dns, c.mtu)
	if err != nil {
		return nil, errors.New("could not create proxy network")
	}
	var bind conn.Bind
	var upstream *awgSOCKSBind
	if config.AWGUpstream != nil {
		upstream = &awgSOCKSBind{upstream: *config.AWGUpstream, peer: c.peer}
		bind = upstream
	} else {
		bind = conn.NewDefaultBind()
	}
	d := device.NewDevice(tun, bind, device.NewLogger(device.LogLevelSilent, ""))
	if err = d.IpcSet(c.uapi); err != nil {
		d.Close()
		return nil, errors.New("could not configure proxy network")
	}
	if err = d.Up(); err != nil {
		d.Close()
		return nil, errors.New("could not start proxy network")
	}
	listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(config.Port)))
	if err != nil {
		d.Close()
		return nil, errors.New("proxy listener unavailable")
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &awgSession{device: d, upstream: upstream, listener: listener, cancel: cancel, connections: map[net.Conn]bool{}, done: make(chan struct{}), state: "connected"}
	resolver := newAWGResolver(ctx, s, c, network.DialContext)
	server := socks.NewServer(
		socks.WithCredential(socks.StaticCredentials{config.Username: config.Password}),
		socks.WithResolver(resolver),
		socks.WithDial(func(_ context.Context, protocol, address string) (net.Conn, error) {
			dialCtx, stop := context.WithTimeout(ctx, 20*time.Second)
			defer stop()
			// SOCKS UDP datagrams can carry a domain without going through Resolve.
			if host, port, err := net.SplitHostPort(address); err == nil && net.ParseIP(host) == nil {
				_, ip, err := resolver.Resolve(dialCtx, host)
				if err != nil {
					return nil, err
				}
				address = net.JoinHostPort(ip.String(), port)
			}
			return network.DialContext(dialCtx, protocol, address)
		}),
	)
	go func() {
		defer close(s.done)
		for {
			client, err := listener.Accept()
			if err != nil {
				return
			}
			s.mu.Lock()
			if s.state != "connected" {
				s.mu.Unlock()
				client.Close()
				return
			}
			s.connections[client] = true
			s.mu.Unlock()
			go func() {
				_ = server.ServeConn(client)
				s.mu.Lock()
				delete(s.connections, client)
				s.mu.Unlock()
			}()
		}
	}()
	return s, nil
}

// The device writes a single UAPI snapshot including private keys. Inspect
// just the handshake flag in place, never retain or log the payload.
type handshakeReader struct{ seen, ready bool }

func (h *handshakeReader) Write(data []byte) (int, error) {
	n := len(data)
	for line := range bytes.Lines(data) {
		if value, ok := bytes.CutPrefix(line, []byte("last_handshake_time_sec=")); ok {
			seconds, err := strconv.ParseUint(string(bytes.TrimSpace(value)), 10, 64)
			if err == nil {
				h.seen = true
				h.ready = h.ready || seconds != 0
			}
		}
	}
	return n, nil
}

func (s *awgSession) Snapshot() Snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state == "connected" && s.upstream != nil && s.upstream.failed.Load() {
		return Snapshot{State: "failed", ErrorCode: "awg_upstream_failed"}
	}
	snap := Snapshot{State: s.state}
	if s.state != "connected" {
		return snap
	}
	snap.Metrics = map[string]uint64{
		"dns_ready": s.dnsReady.Load(), "dns_failed": s.dnsFailed.Load(),
	}
	// This is an initial handshake, not a liveness signal. Stop polling
	// UAPI once the peer has authenticated. Runtime still checks HTTPS.
	if !s.handshake {
		var result handshakeReader
		if s.device.IpcGetOperation(&result) != nil || !result.seen {
			return snap
		}
		s.handshake = result.ready
	}
	snap.Metrics["awg_handshake"] = 0
	if s.handshake {
		snap.Metrics["awg_handshake"] = 1
	}
	return snap
}

func (s *awgSession) Stop(timeout time.Duration) bool {
	s.once.Do(func() {
		s.mu.Lock()
		s.state = "stopping"
		s.cancel()
		s.listener.Close()
		for client := range s.connections {
			client.Close()
		}
		s.mu.Unlock()
		go func() { s.device.Close(); s.mu.Lock(); s.state = "stopped"; s.mu.Unlock() }()
	})
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		s.mu.Lock()
		stopped := s.state == "stopped" && len(s.connections) == 0
		s.mu.Unlock()
		if stopped {
			return true
		}
		select {
		case <-deadline.C:
			return false
		case <-tick.C:
		}
	}
}
