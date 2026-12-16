package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"

	box "github.com/sagernet/sing-box"
	"github.com/sagernet/sing-box/adapter"
	"github.com/sagernet/sing-box/include"
	"github.com/sagernet/sing-box/option"
	SJSON "github.com/sagernet/sing/common/json"
	"github.com/sagernet/sing/service"
)

func TestDNSResetUsesRealRegistryWithoutStartingTun(t *testing.T) {
	ctx, cancel := context.WithCancel(include.Context(context.Background()))
	defer cancel()
	config, err := makeConfiguration(t.TempDir(), Config{
		Port: 19088,
		DNSConfig: map[string]any{"servers": []any{
			map[string]any{"type": "udp", "tag": "direct-dns", "server": "127.0.0.1", "detour": "transport"},
			map[string]any{"type": "udp", "tag": "selected-dns", "server": "127.0.0.1", "detour": "tunnel"},
		}, "final": "selected-dns"},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Construct the real DNS transports, without any inbound, route listener,
	// interface changes or external DNS query.
	delete(config, "inbounds")
	delete(config, "route")
	data, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	var options option.Options
	if err := SJSON.UnmarshalContext(ctx, data, &options); err != nil {
		t.Fatal(err)
	}
	instance, err := box.New(box.Options{Context: ctx, Options: options})
	if err != nil {
		t.Fatal(err)
	}
	defer instance.Close()
	if service.FromContext[adapter.DNSRouter](ctx) == nil {
		t.Fatal("DNS router not registered")
	}
	// Verify the direct outbound can be found through the same registry.
	// Starting this listener does not perform any upstream query.
	_, stop, err := startBootstrap(ctx, "192.0.2.53")
	if err != nil {
		t.Fatal(err)
	}
	stop()
	reset, err := dnsReset(ctx, config)
	if err != nil || reset == nil {
		t.Fatalf("no reset hook: %v", err)
	}
	reset()
	reset()
	servers := config["dns"].(map[string]any)["servers"].([]any)
	selected := servers[1].(map[string]any)
	selected["detour"] = "transport"
	if reset, err = dnsReset(ctx, config); err != nil || reset != nil {
		t.Fatal("direct DNS cannot be reset on a tunnel switch")
	}
	selected["detour"] = "tunnel"
	selected["tag"] = "not-registered"
	if _, err = dnsReset(ctx, config); err == nil {
		t.Fatal("unregistered transport accepted")
	}
}

func TestControlAcknowledgesEachResetAndStopsOnUnexpectedInput(t *testing.T) {
	for _, test := range []struct {
		input    string
		expected int
	}{
		{"", 0}, {"reset_dns\nreset_dns\n", 2}, {"reset_dns\nbad\nreset_dns\n", 1},
		{"unknown\n", 0},
	} {
		var output bytes.Buffer
		calls := 0
		serveControl(bufio.NewScanner(strings.NewReader(test.input)), json.NewEncoder(&output), func() { calls++ }, nil)
		if calls != test.expected || output.String() != strings.Repeat("{\"dns_reset\":true}\n", test.expected) {
			t.Fatalf("unexpected control result: %d / %q", calls, output.String())
		}
	}
}

func TestControlReplacesPeersWithoutRequiringDNSReset(t *testing.T) {
	var output bytes.Buffer
	var counts []int
	requests := "{\"peers\":[\"192.0.2.1\"]}\n{\"peers\":[]}\n{\"peers\":null}\n{\"peers\":[]}\n"
	serveControl(bufio.NewScanner(strings.NewReader(requests)), json.NewEncoder(&output), nil, func(peers []string) error {
		counts = append(counts, len(peers))
		return nil
	})
	if len(counts) != 2 || counts[0] != 1 || counts[1] != 0 || output.String() != strings.Repeat("{\"peer_routes\":true}\n", 2) {
		t.Fatal("invalid peer route switch")
	}
}
