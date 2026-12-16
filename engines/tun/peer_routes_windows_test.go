package main

import (
	"errors"
	"net/netip"
	"testing"

	"golang.org/x/sys/windows"
)

type fakePeerTable struct {
	rows                       map[netip.Addr]peerRow
	creates, renewals, deletes int
	failCreate                 int
	failDelete                 bool
}

func (f *fakePeerTable) list() ([]peerRow, error) {
	var rows []peerRow
	for _, row := range f.rows {
		rows = append(rows, row)
	}
	return rows, nil
}

func (f *fakePeerTable) lookup(key peerRow) (*peerRow, error) {
	row, ok := f.rows[key.DestinationPrefix.Prefix().Addr()]
	if !ok {
		return nil, windows.ERROR_NOT_FOUND
	}
	return &row, nil
}

func (f *fakePeerTable) create(row peerRow) error {
	f.creates++
	ip := row.DestinationPrefix.Prefix().Addr()
	if f.failCreate == f.creates {
		// A foreign route appears between list and Create.
		row.Metric = 5
		row.ValidLifetime = ^uint32(0)
		f.rows[ip] = row
		return windows.ERROR_OBJECT_ALREADY_EXISTS
	}
	if _, ok := f.rows[ip]; ok {
		return errors.New("already present")
	}
	f.rows[ip] = row
	return nil
}

func (f *fakePeerTable) renew(row peerRow) error {
	f.renewals++
	f.rows[row.DestinationPrefix.Prefix().Addr()] = row
	return nil
}

func (f *fakePeerTable) remove(row peerRow) error {
	if f.failDelete {
		f.failDelete = false
		return errors.New("delete failed")
	}
	f.deletes++
	delete(f.rows, row.DestinationPrefix.Prefix().Addr())
	return nil
}

func testPeerRoutes(t *testing.T) (*peerRoutes, *fakePeerTable) {
	t.Helper()
	r := newPeerRoutes(false) // no reads or writes against the Windows routing table
	f := &fakePeerTable{rows: make(map[netip.Addr]peerRow)}
	r.table = f
	t.Cleanup(r.close)
	if err := r.replace([]string{"1.1.1.1"}); err != nil || len(f.rows) != 0 {
		t.Fatal("auto routing disabled")
	}
	for _, hop := range []string{"192.168.10.1", "fe80::1%12"} {
		gw := peerRow{InterfaceLUID: 42}
		ip := netip.MustParseAddr(hop)
		if err := gw.NextHop.SetAddr(ip); err != nil {
			t.Fatal(err)
		}
		r.gateway[ip.BitLen()] = gw
	}
	return r, f
}

func TestPeerRoutesRejectNonPublic(t *testing.T) {
	r, f := testPeerRoutes(t)
	err := r.replace([]string{
		"", "example.org", "1.1.1.1:443", "8.8.8.0/24", "0.1.2.3", "100.64.1.2",
		"127.0.0.1", "169.254.1.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "192.0.2.1",
		"198.18.0.1", "198.51.100.1", "203.0.113.1", "224.1.2.3", "240.1.2.3", "255.255.255.255",
		"::", "::1", "fd01::1", "fe80::1%12", "ff01::1", "2001:db8::1", "2001::1", "2002::1",
		"64:ff9b::808:808", "::ffff:192.168.0.1", "2606:4700:4700::1111%12",
	})
	if err != nil || f.creates != 0 {
		t.Fatalf("unexpected route for special address, creates=%d err=%v", f.creates, err)
	}
}

func TestPeerRoutesLeaseAndSwitch(t *testing.T) {
	r, f := testPeerRoutes(t)
	const v4, v6 = "1.1.1.1", "2606:4700:4700::1111"
	if err := r.replace([]string{v4, v4, v6}); err != nil || len(f.rows) != 2 || f.creates != 2 {
		t.Fatalf("add failed: %v", err)
	}
	for ip, row := range f.rows {
		gw := r.gateway[ip.BitLen()]
		if !row.DestinationPrefix.Prefix().IsSingleIP() || row.NextHop.Addr() != gw.NextHop.Addr() ||
			row.InterfaceLUID != gw.InterfaceLUID || row.Immortal || row.ValidLifetime != peerLeaseSeconds {
			t.Fatal("invalid host lease")
		}
		row.ValidLifetime, row.PreferredLifetime = 20, 20
		f.rows[ip] = row
	}
	if err := r.replace([]string{v6}); err != nil || f.deletes != 1 || f.renewals != 1 ||
		f.rows[netip.MustParseAddr(v6)].ValidLifetime != peerLeaseSeconds {
		t.Fatalf("replace failed: %v", err)
	}
	r.close()
	r.close()
	if len(f.rows) != 0 || f.deletes != 2 || r.replace([]string{v4}) == nil {
		t.Fatal("close did not release leases")
	}
}

func TestPeerRoutesNeverAdoptForeignRow(t *testing.T) {
	r, f := testPeerRoutes(t)
	peers := []string{"8.8.8.8"}
	if err := r.replace(peers); err != nil {
		t.Fatal(err)
	}
	ip := netip.MustParseAddr(peers[0])
	foreign := f.rows[ip]
	foreign.Metric++
	f.rows[ip] = foreign
	if err := r.replace(peers); err != nil {
		t.Fatal(err)
	}
	if err := r.replace(peers); err != nil {
		t.Fatal(err)
	}
	r.close()
	if f.rows[ip] != foreign || f.deletes != 0 || f.renewals != 0 || f.creates != 1 {
		t.Fatal("foreign route was modified")
	}
}

func TestPeerRoutesRollback(t *testing.T) {
	r, f := testPeerRoutes(t)
	if err := r.replace([]string{"8.8.8.8"}); err != nil {
		t.Fatal(err)
	}
	f.failCreate = 3
	if err := r.replace([]string{"1.1.1.1", "9.9.9.9"}); err == nil || len(f.rows) != 2 || len(r.owned) != 1 {
		t.Fatal("partial additions not rolled back")
	}
	if _, ok := r.owned[netip.MustParseAddr("8.8.8.8")]; !ok {
		t.Fatal("lost previous lease")
	}
	f.failDelete = true
	if err := r.replace([]string{"8.8.4.4"}); err == nil || len(f.rows) != 2 {
		t.Fatal("failed removal did not roll back")
	}
	r.close()
	if len(f.rows) != 1 {
		t.Fatal("collision was not preserved")
	}
	for _, row := range f.rows {
		if row.Metric != 5 {
			t.Fatal("collision was modified")
		}
	}
}
