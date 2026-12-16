package main

import (
	"crypto/rand"
	"encoding/binary"
	"errors"
	"net/netip"
	"sync"
	"time"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"
)

// Windows ignores IP_UNICAST_IF on forwarding interfaces. Only in that
// case lease exact transport routes through the pre-TUN gateway. Never
// change forwarding, interface metrics or routes covering a whole subnet.
const peerLeaseSeconds = 90

type peerRow = winipcfg.MibIPforwardRow2

type peerRouteTable interface {
	list() ([]peerRow, error)
	lookup(peerRow) (*peerRow, error)
	create(peerRow) error
	renew(peerRow) error
	remove(peerRow) error
}

type windowsPeerTable struct{}

func (windowsPeerTable) list() ([]peerRow, error) {
	return winipcfg.GetIPForwardTable2(windows.AF_UNSPEC)
}

func (windowsPeerTable) lookup(row peerRow) (*peerRow, error) {
	return row.InterfaceLUID.Route(row.DestinationPrefix.Prefix(), row.NextHop.Addr())
}

func (windowsPeerTable) create(row peerRow) error { return row.Create() }
func (windowsPeerTable) renew(row peerRow) error  { return row.Set() }
func (windowsPeerTable) remove(row peerRow) error { return row.Delete() }

type peerRoutes struct {
	ipv4Only bool
	mu       sync.Mutex
	table    peerRouteTable
	gateway  map[int]peerRow // keyed by address bit length
	wanted   map[netip.Addr]bool
	owned    map[netip.Addr]peerRow
	timer    *time.Timer
	closed   bool
}

func newPeerRoutes(autoRoute bool) *peerRoutes {
	r := &peerRoutes{table: windowsPeerTable{}, gateway: make(map[int]peerRow), owned: make(map[netip.Addr]peerRow)}
	if !autoRoute {
		return r
	}
	var hasV4, hasV6 bool
	for _, family := range []winipcfg.AddressFamily{windows.AF_INET, windows.AF_INET6} {
		rows, err := winipcfg.GetIPForwardTable2(family)
		if err != nil {
			continue
		}
		// Choose the winning default first. A forwarding backup interface
		// must never override a non-forwarding primary.
		var best peerRow
		var forwarding bool
		cost := ^uint64(0)
		for _, row := range rows {
			if row.DestinationPrefix.PrefixLength != 0 || row.Loopback || row.ValidLifetime == 0 {
				continue
			}
			nic, err := row.InterfaceLUID.Interface()
			if err != nil || nic.OperStatus != winipcfg.IfOperStatusUp ||
				nic.Type == winipcfg.IfTypeSoftwareLoopback || nic.Type == winipcfg.IfTypePropVirtual || nic.Alias() == "SBP App" {
				continue
			}
			ip, err := row.InterfaceLUID.IPInterface(family)
			if err != nil || !ip.Connected {
				continue
			}
			if metric := uint64(ip.Metric) + uint64(row.Metric); metric < cost {
				best, cost, forwarding = row, metric, ip.ForwardingEnabled
			}
		}
		hop := best.NextHop.Addr()
		if cost != ^uint64(0) {
			// Enumerated before WinTun. A virtual v6 address does not mean
			// the network had a usable IPv6 route before we connected.
			if family == windows.AF_INET {
				hasV4 = true
			} else {
				hasV6 = true
			}
		}
		if forwarding && hop.IsValid() && !hop.IsUnspecified() && !hop.IsMulticast() && !hop.IsLoopback() {
			r.gateway[hop.BitLen()] = best
		}
	}
	r.ipv4Only = hasV4 && !hasV6
	return r
}

// netip.IsGlobalUnicast includes private, documentation and reserved ranges.
var nonPeerRanges = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.31.196.0/24"), netip.MustParsePrefix("192.52.193.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("192.175.48.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"), netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"), netip.MustParsePrefix("2620:4f:8000::/48"),
	netip.MustParsePrefix("3fff::/20"),
}

func publicPeer(ip netip.Addr) bool {
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" || (ip.Is6() && ip.As16()[0]>>5 != 1) {
		return false
	}
	for _, p := range nonPeerRanges {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

func (r *peerRoutes) replace(peers []string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return errors.New("peer routes closed")
	}
	next := make(map[netip.Addr]bool)
	for _, text := range peers {
		ip, err := netip.ParseAddr(text)
		if _, ok := r.gateway[ip.BitLen()]; ok && err == nil && publicPeer(ip) {
			next[ip] = true
		}
	}
	defer r.schedule()
	if err := r.apply(next); err != nil {
		// Drop partial additions even when enumeration now fails. Restore any
		// old leases already released, using Create only.
		return errors.Join(err, r.releaseExcept(r.wanted), r.apply(r.wanted))
	}
	r.wanted = next
	return nil
}

// Called with mu held. A killed helper cannot leave permanent host routes.
func (r *peerRoutes) schedule() {
	if r.timer != nil || (len(r.wanted) == 0 && len(r.owned) == 0) {
		return
	}
	r.timer = time.AfterFunc(peerLeaseSeconds*time.Second/3, func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.closed {
			return
		}
		r.timer = nil
		_ = r.apply(r.wanted)
		r.schedule()
	})
}

func (r *peerRoutes) apply(next map[netip.Addr]bool) error {
	if len(next) == 0 {
		return r.releaseExcept(nil)
	}
	rows, err := r.table.list()
	if err != nil {
		return err
	}
	occupied := make(map[netip.Addr]bool)
	for _, row := range rows {
		if p := row.DestinationPrefix.Prefix(); p.IsSingleIP() {
			occupied[p.Addr()] = true
		}
	}
	for ip := range next {
		if _, ok := r.owned[ip]; ok {
			row, err := r.checkOwner(ip)
			if err != nil {
				return err
			}
			if row != nil {
				row.ValidLifetime, row.PreferredLifetime = peerLeaseSeconds, peerLeaseSeconds
				if err := r.table.renew(*row); err != nil {
					return err
				}
				continue
			}
		}
		if occupied[ip] {
			continue // never adopt a pre-existing host route, even on a different gateway
		}
		gw := r.gateway[ip.BitLen()]
		var tag [2]byte
		rand.Read(tag[:])
		row := peerRow{
			InterfaceLUID: gw.InterfaceLUID, NextHop: gw.NextHop,
			Protocol: winipcfg.RouteProtocolNetMgmt, SitePrefixLength: uint8(ip.BitLen()),
			ValidLifetime: peerLeaseSeconds, PreferredLifetime: peerLeaseSeconds,
			Metric: 4096 + uint32(binary.BigEndian.Uint16(tag[:])&0xfff),
		}
		if err := row.DestinationPrefix.SetPrefix(netip.PrefixFrom(ip, ip.BitLen())); err != nil {
			return err
		}
		if err := r.table.create(row); err != nil {
			return err // collision after enumeration is never ours
		}
		r.owned[ip] = row
	}
	return r.releaseExcept(next)
}

// The IP Helper key excludes the metric. Re-read immediately before Set
// or Delete and relinquish ownership if the lease has been replaced.
func (r *peerRoutes) checkOwner(ip netip.Addr) (*peerRow, error) {
	old := r.owned[ip]
	row, err := r.table.lookup(old)
	if errors.Is(err, windows.ERROR_NOT_FOUND) {
		delete(r.owned, ip)
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if row.InterfaceLUID != old.InterfaceLUID || row.NextHop.Addr() != old.NextHop.Addr() ||
		row.DestinationPrefix.Prefix() != old.DestinationPrefix.Prefix() || row.Metric != old.Metric ||
		row.Protocol != old.Protocol || row.Immortal || row.Publish || row.Loopback ||
		row.ValidLifetime > peerLeaseSeconds || row.PreferredLifetime > peerLeaseSeconds {
		delete(r.owned, ip)
		return nil, nil
	}
	return row, nil
}

func (r *peerRoutes) releaseExcept(keep map[netip.Addr]bool) error {
	var result error
	for ip := range r.owned {
		if keep[ip] {
			continue
		}
		row, err := r.checkOwner(ip)
		if err == nil && row != nil {
			err = r.table.remove(*row)
			if err == nil || errors.Is(err, windows.ERROR_NOT_FOUND) {
				delete(r.owned, ip)
				continue
			}
		}
		result = errors.Join(result, err)
	}
	return result
}

func (r *peerRoutes) close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	if r.timer != nil {
		r.timer.Stop()
	}
	_ = r.releaseExcept(nil)
}
