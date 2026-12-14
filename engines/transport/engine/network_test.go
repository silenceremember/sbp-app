package engine

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
)

func TestTransportRouteAcknowledgementIsRequiredAndRetried(t *testing.T) {
	want := errors.New("route installation failed")
	calls := 0
	s := &Session{ctx: context.Background(), routes: map[string]bool{}, config: Config{BeforeConnect: func(ip string) error {
		calls++
		if ip != "192.0.2.1" {
			t.Fatalf("unexpected transport address %q", ip)
		}
		if calls == 1 {
			return want
		}
		return nil
	}}}
	if err := s.protectAddress("192.0.2.1:443"); !errors.Is(err, want) {
		t.Fatal("missing route acknowledgement was accepted")
	}
	if err := s.protectAddress("192.0.2.1:3478"); err != nil {
		t.Fatal(err)
	}
	if err := s.protectAddress("192.0.2.1:443"); err != nil || calls != 2 {
		t.Fatal("successful route was not reused")
	}
}

func TestConcurrentTransportProtectionAndCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var calls atomic.Int32
	s := &Session{ctx: ctx, routes: map[string]bool{}, config: Config{BeforeConnect: func(string) error {
		calls.Add(1)
		return nil
	}}}
	var pending sync.WaitGroup
	for range 20 {
		pending.Go(func() {
			if err := s.protectAddress("192.0.2.1:443"); err != nil {
				t.Error(err)
			}
		})
	}
	pending.Wait()
	if calls.Load() != 1 {
		t.Fatal("concurrent transports installed duplicate routes")
	}
	cancel()
	if !errors.Is(s.protectAddress("192.0.2.2:443"), context.Canceled) || calls.Load() != 1 {
		t.Fatal("cancelled transport installed a route")
	}
}

func TestUnprotectedIPv6CannotEnterTunnel(t *testing.T) {
	s := &Session{ctx: context.Background(), routes: map[string]bool{}, config: Config{BeforeConnect: func(string) error {
		t.Fatal("unexpected route installation")
		return nil
	}}}
	if err := s.protectAddress("[2001:db8::1]:443"); err == nil {
		t.Fatal("unprotected IPv6 transport was accepted")
	}
	if err := s.protectAddress("127.0.0.1:1080"); err != nil {
		t.Fatal("local transport was rejected")
	}
}
