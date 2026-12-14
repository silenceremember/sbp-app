package engine

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/amnezia-vpn/amneziawg-go/v3/conn"
)

// AWGUpstream identifies the previous local engine in an explicit proxy chain.
// The host cannot be configured, including in an imported profile.
type AWGUpstream struct {
	Port     uint16 `json:"port"`
	Username string `json:"username"`
	Password string `json:"password"`
}

func (u AWGUpstream) valid() bool {
	return u.Port != 0 && len(u.Username) > 0 && len(u.Username) <= 255 && len(u.Password) > 0 && len(u.Password) <= 255
}

var errAWGUpstream = errors.New("AmneziaWG upstream unavailable")

// UDP ASSOCIATE lives exactly as long as its authenticated TCP connection.
// Only the two local sockets are opened by this bind, never a socket to peer.
type awgSOCKSBind struct {
	upstream AWGUpstream
	peer     netip.AddrPort
	mu       sync.Mutex
	current  *awgAssociation
	failed   atomic.Bool
}

type awgAssociation struct {
	control net.Conn
	udp     *net.UDPConn
	header  []byte
	closing atomic.Bool
	done    chan struct{}
	writeMu sync.Mutex
	out     []byte
}

func (u AWGUpstream) associate() (net.Conn, uint16, error) {
	if !u.valid() {
		return nil, 0, errAWGUpstream
	}
	address := netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), u.Port)
	control, err := net.DialTimeout("tcp4", address.String(), 5*time.Second)
	if err != nil {
		return nil, 0, errAWGUpstream
	}
	relay, err := u.handshake(control)
	if err != nil {
		control.Close()
		return nil, 0, errAWGUpstream
	}
	return control, relay, nil
}

func (u AWGUpstream) handshake(control net.Conn) (uint16, error) {
	if err := control.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		return 0, err
	}
	exchange := func(request, response []byte) bool {
		if _, err := control.Write(request); err != nil {
			return false
		}
		_, err := io.ReadFull(control, response)
		return err == nil
	}
	var reply [2]byte
	if !exchange([]byte{5, 1, 2}, reply[:]) || reply != [2]byte{5, 2} {
		return 0, errAWGUpstream
	}
	auth := append([]byte{1, byte(len(u.Username))}, u.Username...)
	auth = append(auth, byte(len(u.Password)))
	auth = append(auth, u.Password...)
	if !exchange(auth, reply[:]) || reply != [2]byte{1, 0} {
		return 0, errAWGUpstream
	}
	var bound [10]byte
	if !exchange([]byte{5, 3, 0, 1, 0, 0, 0, 0, 0, 0}, bound[:4]) || [4]byte(bound[:4]) != [4]byte{5, 0, 0, 1} {
		return 0, errAWGUpstream
	}
	if _, err := io.ReadFull(control, bound[4:]); err != nil {
		return 0, err
	}
	// Xray can advertise INADDR_ANY. It still means this local engine.
	ip := [4]byte(bound[4:8])
	port := binary.BigEndian.Uint16(bound[8:])
	if (ip != [4]byte{127, 0, 0, 1} && ip != [4]byte{}) || port == 0 {
		return 0, errAWGUpstream
	}
	return port, control.SetDeadline(time.Time{})
}

func (b *awgSOCKSBind) Open(port uint16) ([]conn.ReceiveFunc, uint16, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.current != nil {
		return nil, 0, conn.ErrBindAlreadyOpen
	}
	if b.failed.Load() || !b.peer.IsValid() || b.peer.Port() == 0 {
		return nil, 0, errAWGUpstream
	}
	control, relay, err := b.upstream.associate()
	if err != nil {
		b.failed.Store(true)
		return nil, 0, err
	}
	local := func(port uint16) *net.UDPAddr {
		return &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: int(port)}
	}
	// A connected UDP socket also filters datagrams from other local ports.
	udp, err := net.DialUDP("udp4", local(port), local(relay))
	if err != nil {
		control.Close()
		return nil, 0, err
	}
	header := []byte{0, 0, 0, 1}
	if b.peer.Addr().Is6() {
		header[3] = 4
	}
	header = append(header, b.peer.Addr().AsSlice()...)
	header = binary.BigEndian.AppendUint16(header, b.peer.Port())
	a := &awgAssociation{control: control, udp: udp, header: header, done: make(chan struct{})}
	b.current = a
	go func() {
		defer close(a.done)
		var unexpected [1]byte
		_, _ = control.Read(unexpected[:])
		if !a.closing.Load() {
			b.failed.Store(true)
		}
		udp.Close()
		control.Close()
	}()
	buf := make([]byte, 65535)
	receive := func(packets [][]byte, sizes []int, endpoints []conn.Endpoint) (int, error) {
		for {
			n, err := udp.Read(buf)
			if err != nil {
				control.Close()
				return 0, net.ErrClosed
			}
			// Check RSV, FRAG, ATYP, address and port before delivering anything.
			if !bytes.HasPrefix(buf[:n], header) || n <= len(header) || n-len(header) > len(packets[0]) {
				continue
			}
			sizes[0] = copy(packets[0], buf[len(header):n])
			endpoints[0] = &conn.StdNetEndpoint{AddrPort: b.peer}
			return 1, nil
		}
	}
	return []conn.ReceiveFunc{receive}, udp.LocalAddr().(*net.UDPAddr).AddrPort().Port(), nil
}

func (b *awgSOCKSBind) Send(bufs [][]byte, endpoint conn.Endpoint) error {
	ep, ok := endpoint.(*conn.StdNetEndpoint)
	if !ok || ep == nil || ep.AddrPort != b.peer {
		return conn.ErrWrongEndpointType
	}
	b.mu.Lock()
	a := b.current
	b.mu.Unlock()
	if a == nil || b.failed.Load() {
		return net.ErrClosed
	}
	a.writeMu.Lock()
	defer a.writeMu.Unlock()
	for _, packet := range bufs {
		a.out = append(a.out[:0], a.header...)
		a.out = append(a.out, packet...)
		if _, err := a.udp.Write(a.out); err != nil {
			return err
		}
	}
	return nil
}

func (b *awgSOCKSBind) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if a := b.current; a != nil {
		a.closing.Store(true)
		a.control.Close()
		<-a.done
		b.current = nil
	}
	return nil
}

func (b *awgSOCKSBind) ParseEndpoint(s string) (conn.Endpoint, error) {
	if s != b.peer.String() {
		return nil, conn.ErrWrongEndpointType
	}
	return &conn.StdNetEndpoint{AddrPort: b.peer}, nil
}

func (*awgSOCKSBind) BatchSize() int { return 1 }
func (*awgSOCKSBind) SetMark(mark uint32) error {
	if mark != 0 {
		return errors.ErrUnsupported
	}
	return nil
}
