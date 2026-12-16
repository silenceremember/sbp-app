//go:build !windows

package main

type peerRoutes struct{ ipv4Only bool }

func newPeerRoutes(bool) *peerRoutes       { return &peerRoutes{} }
func (*peerRoutes) replace([]string) error { return nil }
func (*peerRoutes) close()                 {}
