package main

import (
	"context"
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"

	"sbp-app/transport/engine"
)

func TestConfigureResolver(t *testing.T) {
	original := net.DefaultResolver
	t.Cleanup(func() { net.DefaultResolver = original })
	configureResolver(engine.Config{})
	if net.DefaultResolver != original {
		t.Fatal("empty configuration replaced the system resolver")
	}
	configureResolver(engine.Config{BootstrapDNS: "127.0.0.1"})
	if net.DefaultResolver == original || !net.DefaultResolver.PreferGo || net.DefaultResolver.Dial == nil {
		t.Fatal("legacy bootstrap DNS resolver was not selected")
	}

	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	raw, err := json.Marshal(map[string]any{
		"bootstrap_dns": "127.0.0.1",
		"bootstrap":     map[string]any{"port": listener.Addr().(*net.TCPAddr).Port, "key": strings.Repeat("cd", 32)},
	})
	if err != nil {
		t.Fatal(err)
	}
	var config engine.Config
	if err := json.Unmarshal(raw, &config); err != nil {
		t.Fatal(err)
	}
	configureResolver(config)
	if net.DefaultResolver != config.Bootstrap.Resolver || !net.DefaultResolver.PreferGo {
		t.Fatal("bootstrap service did not take precedence over direct DNS")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	c, err := net.DefaultResolver.Dial(ctx, "udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, ok := c.(*net.TCPConn); !ok || c.RemoteAddr().String() != listener.Addr().String() {
		t.Fatal("resolver did not force TCP to the configured loopback service")
	}
}
