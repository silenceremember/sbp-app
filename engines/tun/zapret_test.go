package main

import (
	"context"
	"encoding/json"
	"testing"

	box "github.com/sagernet/sing-box"
	"github.com/sagernet/sing-box/include"
	"github.com/sagernet/sing-box/option"
	"github.com/sagernet/sing-box/protocol/group"
	SJSON "github.com/sagernet/sing/common/json"
)

// Use the TUN helper's actual configuration and engine registry. Removing only
// the device inbound lets this run on a developer PC without changing routes.
func TestZapretSelectorsSurviveTransportReset(t *testing.T) {
	ctx, cancel := context.WithCancel(include.Context(context.Background()))
	defer cancel()
	rules := []map[string]any{{"domain": []string{"blocked.example"}, "action": "reject"}}
	config := Config{Port: 19088, RoutingMode: "rules", DefaultRoute: "proxy", CompiledRules: &rules,
		DNSConfig: map[string]any{"servers": []any{
			map[string]any{"type": "udp", "tag": "direct-dns", "server": "127.0.0.1", "detour": "transport"},
			map[string]any{"type": "udp", "tag": "selected-dns", "server": "127.0.0.1", "detour": "tunnel"},
		}, "final": "selected-dns"},
	}
	for _, name := range []string{"discord", "youtube"} {
		tag := "sbp-zapret-" + name
		rules = append(rules, map[string]any{
			"domain_suffix": []string{name + ".com"}, "port": []int{80, 443}, "action": "route", "outbound": tag,
		})
		config.CompiledOutbounds = append(config.CompiledOutbounds, map[string]any{
			"tag": tag, "type": "selector", "outbounds": []string{"tunnel", "transport"},
			"default": "tunnel", "interrupt_exist_connections": false,
		})
	}
	data, err := makeConfiguration(t.TempDir(), config)
	if err != nil {
		t.Fatal(err)
	}
	delete(data, "inbounds")
	routing := data["route"].(map[string]any)["rules"].([]any)
	if len(routing) < 3 || routing[len(routing)-3].(map[string]any)["action"] != "reject" {
		t.Fatal("explicit rule lost precedence over auto exceptions")
	}
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	var opts option.Options
	if err := SJSON.UnmarshalContext(ctx, raw, &opts); err != nil {
		t.Fatal(err)
	}
	instance, err := box.New(box.Options{Context: ctx, Options: opts})
	if err != nil {
		t.Fatal(err)
	}
	defer instance.Close()
	if err = instance.Start(); err != nil {
		t.Fatal(err)
	}
	get := func(name string) *group.Selector {
		out, _ := instance.Outbound().Outbound("sbp-zapret-" + name)
		selector, ok := out.(*group.Selector)
		if !ok {
			t.Fatalf("missing selector for %s", name)
		}
		return selector
	}
	discord, youtube := get("discord"), get("youtube")
	if discord.Selected("tcp").Tag() != "tunnel" || youtube.Selected("tcp").Tag() != "tunnel" {
		t.Fatal("unverified services must start on the tunnel")
	}
	if !discord.SelectOutbound("transport") {
		t.Fatal("direct route unavailable")
	}
	reset, err := dnsReset(ctx, data)
	if err != nil || reset == nil {
		t.Fatalf("no DNS reset hook: %v", err)
	}
	reset()
	if discord.Selected("tcp").Tag() != "transport" || youtube.Selected("tcp").Tag() != "tunnel" {
		t.Fatal("service selectors lost independence during reset")
	}
	if !discord.SelectOutbound("tunnel") || discord.Selected("tcp").Tag() != "tunnel" {
		t.Fatal("cannot restore tunnel after DNS reset")
	}
}
