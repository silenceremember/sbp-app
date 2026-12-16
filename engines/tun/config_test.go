package main

import (
	"context"
	"encoding/json"
	"github.com/sagernet/sing-box/include"
	"github.com/sagernet/sing-box/option"
	SJSON "github.com/sagernet/sing/common/json"
	"testing"
)

func TestAdaptiveDNSKeepsExplicitPreferencesAndIPv6Capture(t *testing.T) {
	for _, strategy := range []string{"prefer_ipv4", "prefer_ipv6", "ipv6_only", "ipv4_only"} {
		for _, v4Only := range []bool{false, true} {
			config, err := makeConfiguration(t.TempDir(), Config{Port: 10080, DNSConfig: map[string]any{"strategy": strategy}})
			if err != nil {
				t.Fatal(err)
			}
			want := strategy
			if v4Only && strategy == "prefer_ipv4" {
				want = "ipv4_only"
			}
			if adaptDNS(config, v4Only) != (want != strategy) || config["dns"].(map[string]any)["strategy"] != want {
				t.Fatalf("unexpected DNS mode for %s / v4-only=%v", strategy, v4Only)
			}
			if len(config["inbounds"].([]any)[0].(map[string]any)["address"].([]string)) != 2 {
				t.Fatal("lost IPv6 interception")
			}
		}
	}
}

func TestDeviceRoutingAndDNSAreAcceptedByBundledEngine(t *testing.T) {
	for _, mode := range []string{"engine", "proxy", "direct"} {
		var c Config
		if err := json.Unmarshal([]byte(`{"port":19088,"dns":["1.1.1.1"],"dns_strategy":"prefer_ipv4","rules":[{"kind":"process_name","value":"browser.exe","action":"direct"},{"kind":"domain_suffix","value":"example.com","action":"block"},{"kind":"ip_cidr","value":"10.0.0.0/8","action":"proxy"},{"kind":"port","value":"443","action":"proxy"}]}`), &c); err != nil {
			t.Fatal(err)
		}
		c.DNSMode = mode
		config, err := makeConfiguration(t.TempDir(), c)
		if err != nil {
			t.Fatal(err)
		}
		bytes, _ := json.Marshal(config)
		var options option.Options
		if err := SJSON.UnmarshalContext(include.Context(context.Background()), bytes, &options); err != nil {
			t.Fatalf("%s: %v", mode, err)
		}
		rules := config["route"].(map[string]any)["rules"].([]any)
		if rules[0].(map[string]any)["outbound"] != "transport" {
			t.Fatal("transport loop prevention must take precedence")
		}
	}
}
func TestRejectUnknownRoutingAction(t *testing.T) {
	var c Config
	_ = json.Unmarshal([]byte(`{"port":10808,"rules":[{"kind":"domain","value":"example.com","action":"unknown"}]}`), &c)
	if _, err := makeConfiguration(t.TempDir(), c); err == nil {
		t.Fatal("invalid action accepted")
	}
}

func TestQuickRoutingModes(t *testing.T) {
	for _, mode := range []string{"rules", "global", "direct"} {
		var c Config
		_ = json.Unmarshal([]byte(`{"port":10808,"rules":[{"kind":"domain","value":"example.com","action":"block"}]}`), &c)
		c.RoutingMode = mode
		config, err := makeConfiguration(t.TempDir(), c)
		if err != nil {
			t.Fatal(err)
		}
		route := config["route"].(map[string]any)
		wantFinal := "tunnel"
		if mode == "direct" {
			wantFinal = "transport"
		}
		if route["final"] != wantFinal {
			t.Fatalf("%s: unexpected final route", mode)
		}
		count := 3
		if mode == "rules" {
			count = 4
		}
		if len(route["rules"].([]any)) != count {
			t.Fatalf("%s: user rules were not toggled", mode)
		}
		data, _ := json.Marshal(config)
		var options option.Options
		if err := SJSON.UnmarshalContext(include.Context(context.Background()), data, &options); err != nil {
			t.Fatal(err)
		}
	}
}

func TestGeoRuleSetsAreAcceptedByBundledEngine(t *testing.T) {
	var c Config
	if err := json.Unmarshal([]byte(`{"port":10808,"rules":[{"kind":"geosite","value":"category-ads-all","action":"block"}],"rule_sets":[{"type":"remote","tag":"geosite-category-ads-all","format":"binary","url":"https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/category-ads-all.srs","download_detour":"transport","update_interval":"1d"}]}`), &c); err != nil {
		t.Fatal(err)
	}
	config, err := makeConfiguration(t.TempDir(), c)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(config)
	var options option.Options
	if err := SJSON.UnmarshalContext(include.Context(context.Background()), data, &options); err != nil {
		t.Fatal(err)
	}
}

func TestGlobalModeDoesNotDownloadDisabledRuleSets(t *testing.T) {
	var c Config
	_ = json.Unmarshal([]byte(`{"port":10808,"routing_mode":"global","rule_sets":[{"type":"remote","tag":"disabled","url":"https://invalid.example/rules.srs"}]}`), &c)
	result, err := makeConfiguration(t.TempDir(), c)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := result["route"].(map[string]any)["rule_set"]; ok {
		t.Fatal("global mode must not fetch disabled rule sets")
	}
}

func TestConfigurableTunAndDNS(t *testing.T) {
	for _, stack := range []string{"mixed", "system", "gvisor"} {
		c := Config{Port: 10808, Network: &TunNetwork{MTU: 1500, Stack: stack, AutoRoute: true, StrictRoute: false, IPv6: false, Sniff: false}, DNSConfig: map[string]any{
			"servers": []any{map[string]any{"type": "udp", "tag": "bootstrap-dns", "server": "1.1.1.1", "detour": "transport"}, map[string]any{"type": "udp", "tag": "direct-dns", "server": "1.1.1.1", "detour": "transport"}, map[string]any{"type": "https", "tag": "selected-dns", "server": "dns.example", "domain_resolver": "bootstrap-dns", "detour": "tunnel", "path": "/dns-query"}}, "final": "selected-dns",
		}}
		config, err := makeConfiguration(t.TempDir(), c)
		if err != nil {
			t.Fatal(err)
		}
		inlet := config["inbounds"].([]any)[0].(map[string]any)
		if inlet["mtu"] != 1500 || inlet["strict_route"] != false || len(inlet["address"].([]string)) != 1 {
			t.Fatal("TUN options ignored")
		}
		data, _ := json.Marshal(config)
		var options option.Options
		if err := SJSON.UnmarshalContext(include.Context(context.Background()), data, &options); err != nil {
			t.Fatal(err)
		}
		for _, r := range config["route"].(map[string]any)["rules"].([]any) {
			if r.(map[string]any)["action"] == "sniff" {
				t.Fatal("sniff disabled")
			}
		}
	}
	c := Config{Port: 10808, Network: &TunNetwork{MTU: 1, Stack: "mixed"}}
	if _, err := makeConfiguration(t.TempDir(), c); err == nil {
		t.Fatal("invalid MTU accepted")
	}
}
