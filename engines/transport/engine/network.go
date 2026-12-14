package engine

import (
	"context"
	"errors"
	"net"

	"github.com/kulikov0/headless-client/webrtc"
	"github.com/pion/transport/v4"
	"whitelist-bypass/relay/common"
)

func (s *Session) ConfigureSettingEngine(settings *webrtc.SettingEngine) {
	settings.SetNet(&routedNetwork{Net: &common.AndroidNet{LocalIP: s.localIP}, before: s.protectAddress})
}

func (s *Session) protectAddress(address string) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		host = address
	}
	ip := net.ParseIP(host)
	if ip == nil {
		resolved, err := s.resolve(host)
		if err != nil {
			return err
		}
		ip = net.ParseIP(resolved)
	}
	if s.ctx.Err() != nil {
		return s.ctx.Err()
	}
	if s.config.BeforeConnect == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
		return nil
	}
	if ip.To4() == nil {
		return errors.New("IPv6 transport is unavailable in this tunnel mode")
	}
	s.routesMu.Lock()
	defer s.routesMu.Unlock()
	key := ip.String()
	if s.routes[key] {
		return nil
	}
	if err := s.config.BeforeConnect(key); err != nil {
		return err
	}
	s.routes[key] = true
	return nil
}

type routedNetwork struct {
	transport.Net
	before func(string) error
}

func (n *routedNetwork) Dial(network, address string) (net.Conn, error) {
	if err := n.before(address); err != nil {
		return nil, err
	}
	return n.Net.Dial(network, address)
}
func (n *routedNetwork) DialTCP(network string, local, remote *net.TCPAddr) (transport.TCPConn, error) {
	if err := n.before(remote.String()); err != nil {
		return nil, err
	}
	return n.Net.DialTCP(network, local, remote)
}
func (n *routedNetwork) DialUDP(network string, local, remote *net.UDPAddr) (transport.UDPConn, error) {
	if err := n.before(remote.String()); err != nil {
		return nil, err
	}
	connection, err := n.Net.DialUDP(network, local, remote)
	if err != nil {
		return nil, err
	}
	return &routedUDP{UDPConn: connection, before: n.before}, nil
}
func (n *routedNetwork) ListenUDP(network string, local *net.UDPAddr) (transport.UDPConn, error) {
	connection, err := n.Net.ListenUDP(network, local)
	if err != nil {
		return nil, err
	}
	return &routedUDP{UDPConn: connection, before: n.before}, nil
}
func (n *routedNetwork) ListenPacket(network, address string) (net.PacketConn, error) {
	connection, err := n.Net.ListenPacket(network, address)
	if err != nil {
		return nil, err
	}
	return &routedPacket{PacketConn: connection, before: n.before}, nil
}
func (n *routedNetwork) CreateDialer(dialer *net.Dialer) transport.Dialer {
	return &routedDialer{Dialer: n.Net.CreateDialer(dialer), before: n.before}
}
func (n *routedNetwork) CreateListenConfig(config *net.ListenConfig) transport.ListenConfig {
	return &routedListenConfig{ListenConfig: n.Net.CreateListenConfig(config), before: n.before}
}

type routedUDP struct {
	transport.UDPConn
	before func(string) error
}

func (c *routedUDP) WriteTo(data []byte, address net.Addr) (int, error) {
	if err := c.before(address.String()); err != nil {
		return 0, err
	}
	return c.UDPConn.WriteTo(data, address)
}
func (c *routedUDP) WriteToUDP(data []byte, address *net.UDPAddr) (int, error) {
	if err := c.before(address.String()); err != nil {
		return 0, err
	}
	return c.UDPConn.WriteToUDP(data, address)
}
func (c *routedUDP) WriteMsgUDP(data, oob []byte, address *net.UDPAddr) (int, int, error) {
	if address != nil {
		if err := c.before(address.String()); err != nil {
			return 0, 0, err
		}
	}
	return c.UDPConn.WriteMsgUDP(data, oob, address)
}

type routedPacket struct {
	net.PacketConn
	before func(string) error
}

func (c *routedPacket) WriteTo(data []byte, address net.Addr) (int, error) {
	if err := c.before(address.String()); err != nil {
		return 0, err
	}
	return c.PacketConn.WriteTo(data, address)
}

type routedDialer struct {
	transport.Dialer
	before func(string) error
}

func (d *routedDialer) Dial(network, address string) (net.Conn, error) {
	if err := d.before(address); err != nil {
		return nil, err
	}
	return d.Dialer.Dial(network, address)
}

type routedListenConfig struct {
	transport.ListenConfig
	before func(string) error
}

func (c *routedListenConfig) ListenPacket(ctx context.Context, network, address string) (net.PacketConn, error) {
	connection, err := c.ListenConfig.ListenPacket(ctx, network, address)
	if err != nil {
		return nil, err
	}
	return &routedPacket{PacketConn: connection, before: c.before}, nil
}
