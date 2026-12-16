// SBP's short-lived elevated Windows TUN helper. No service or shell commands.
package main

import (
	"bufio"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"time"

	box "github.com/sagernet/sing-box"
	"github.com/sagernet/sing-box/adapter"
	"github.com/sagernet/sing-box/include"
	"github.com/sagernet/sing-box/option"
	SJSON "github.com/sagernet/sing/common/json"
	"github.com/sagernet/sing/service"
)

func main() {
	address := flag.String("control", "", "Loopback control endpoint")
	nonce := flag.String("nonce", "", "Single-use parent nonce")
	flag.Parse()
	host, _, err := net.SplitHostPort(*address)
	if err != nil || net.ParseIP(host) == nil || !net.ParseIP(host).IsLoopback() {
		return
	}
	if bytes, err := hex.DecodeString(*nonce); err != nil || len(bytes) != 32 {
		return
	}
	control, err := net.DialTimeout("tcp", *address, 10*time.Second)
	if err != nil {
		return
	}
	defer control.Close()
	encoder := json.NewEncoder(control)
	_ = encoder.Encode(map[string]string{"nonce": *nonce})
	_ = control.SetReadDeadline(time.Now().Add(15 * time.Second))
	input := bufio.NewScanner(control)
	input.Buffer(make([]byte, 1024), 8*1024*1024)
	if !input.Scan() {
		return
	}
	var config Config
	if json.Unmarshal(input.Bytes(), &config) != nil || config.Port < 1024 || config.Port > 65535 {
		return
	}
	_ = control.SetReadDeadline(time.Time{})
	executable, err := os.Executable()
	if err != nil {
		return
	}
	engineRoot := filepath.Dir(executable)
	configuration, err := makeConfiguration(engineRoot, config)
	if err != nil {
		_ = encoder.Encode(map[string]string{"error": "vpn_configuration_failed"})
		return
	}
	// Snapshot Windows' original default routes before installing our own.
	peers := newPeerRoutes(config.Network == nil || config.Network.AutoRoute)
	defer peers.close()
	dnsFallback := adaptDNS(configuration, peers.ipv4Only)
	data, _ := json.Marshal(configuration)
	ctx, cancel := context.WithCancel(include.Context(context.Background()))
	defer cancel()
	var options option.Options
	if SJSON.UnmarshalContext(ctx, data, &options) != nil {
		_ = encoder.Encode(map[string]string{"error": "vpn_configuration_failed"})
		return
	}
	instance, err := box.New(box.Options{Context: ctx, Options: options})
	if err != nil {
		_ = encoder.Encode(map[string]string{"error": "vpn_create_failed"})
		return
	}
	defer instance.Close()
	if err = instance.Start(); err != nil {
		_ = encoder.Encode(map[string]string{"error": "vpn_start_failed"})
		return
	}
	// Windows can report the new route before sing-box sees its address.
	// Process matching ignores non-local sources, so the first transport
	// would be sent into its own, still unconnected SOCKS listener.
	if !waitForDevice(instance.Network(), time.Now().Add(4*time.Second)) {
		_ = encoder.Encode(map[string]string{"error": "vpn_adapter_not_ready"})
		return
	}
	reset, err := dnsReset(ctx, configuration)
	if err != nil {
		_ = encoder.Encode(map[string]string{"error": "vpn_configuration_failed"})
		return
	}
	ready := map[string]any{"ready": true, "dns_reset": reset != nil, "peer_routes": true, "dns_ipv4_only": dnsFallback}
	if config.BootstrapDNS != "" {
		bootstrap, stop, err := startBootstrap(ctx, config.BootstrapDNS)
		if err != nil {
			_ = encoder.Encode(map[string]string{"error": "vpn_configuration_failed"})
			return
		}
		defer stop()
		ready["bootstrap"] = bootstrap
	}
	if encoder.Encode(ready) != nil {
		return
	}
	serveControl(input, encoder, reset, peers.replace)
}

const deviceIPv4 = "172.29.255.1"

// Keep IPv6 capture enabled to avoid routing around the adapter. When Windows
// only had a v4 default route, don't advertise AAAA answers to applications
// under the default IPv4 preference. Never change explicit IPv6 preferences.
func adaptDNS(configuration map[string]any, ipv4Only bool) bool {
	dns, _ := configuration["dns"].(map[string]any)
	if !ipv4Only || dns["strategy"] != "prefer_ipv4" {
		return false
	}
	dns["strategy"] = "ipv4_only"
	return true
}

func waitForDevice(manager adapter.NetworkManager, deadline time.Time) bool {
	ip := netip.MustParseAddr(deviceIPv4)
	for {
		if manager.UpdateInterfaces() == nil {
			for _, nic := range manager.InterfaceFinder().Interfaces() {
				if nic.Name != "SBP App" {
					continue
				}
				for _, prefix := range nic.Addresses {
					if prefix.Addr().Unmap() == ip {
						return true
					}
				}
			}
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// A reused TUN outlives the previous engine's SOCKS UDP association. Invalidate
// only connections routed through that engine. ClearCache also flushes Windows
// DNS, while a network-wide reset would terminate unrelated connections.
func dnsReset(ctx context.Context, configuration map[string]any) (func(), error) {
	manager := service.FromContext[adapter.DNSTransportManager](ctx)
	if manager == nil {
		return nil, errors.New("DNS transport manager missing")
	}
	dns, _ := configuration["dns"].(map[string]any)
	servers, _ := dns["servers"].([]any)
	var transports []adapter.DNSTransport
	for _, raw := range servers {
		server, _ := raw.(map[string]any)
		if server["detour"] != "tunnel" {
			continue
		}
		tag, _ := server["tag"].(string)
		transport, found := manager.Transport(tag)
		if !found || tag == "" {
			return nil, errors.New("tunneled DNS transport missing")
		}
		transports = append(transports, transport)
	}
	if len(transports) == 0 {
		return nil, nil
	}
	return func() {
		for _, transport := range transports {
			transport.Reset()
		}
	}, nil
}

// Only the already authenticated parent may ask for a reset. EOF and protocol
// errors always tear down the helper and its routes as before.
func serveControl(input *bufio.Scanner, output *json.Encoder, reset func(), replace func([]string) error) {
	for input.Scan() {
		if input.Text() == "reset_dns" && reset != nil {
			reset()
			if output.Encode(map[string]bool{"dns_reset": true}) != nil {
				return
			}
			continue
		}
		var request struct {
			Peers []string `json:"peers"`
		}
		if replace == nil || len(input.Bytes()) > 8192 || json.Unmarshal(input.Bytes(), &request) != nil ||
			request.Peers == nil || len(request.Peers) > 128 {
			return
		}
		ok := replace(request.Peers) == nil
		if output.Encode(map[string]bool{"peer_routes": ok}) != nil || !ok {
			return
		}
	}
}

type TunNetwork struct {
	MTU         int    `json:"tun_mtu"`
	Stack       string `json:"tun_stack"`
	AutoRoute   bool   `json:"tun_auto_route"`
	StrictRoute bool   `json:"tun_strict_route"`
	IPv6        bool   `json:"tun_ipv6"`
	Sniff       bool   `json:"sniff"`
}
type Config struct {
	BootstrapDNS      string            `json:"bootstrap_dns"`
	CompiledRules     *[]map[string]any `json:"compiled_rules"`
	CompiledOutbounds []map[string]any  `json:"compiled_outbounds"`
	Experimental      map[string]any    `json:"experimental"`
	Network           *TunNetwork       `json:"network"`
	DNSConfig         map[string]any    `json:"dns_config"`
	DefaultRoute      string            `json:"default_route"`
	RuleSets          []map[string]any  `json:"rule_sets"`
	RoutingMode       string            `json:"routing_mode"`
	Port              int               `json:"port"`
	Rules             []struct {
		Kind   string `json:"kind"`
		Value  string `json:"value"`
		Action string `json:"action"`
	} `json:"rules"`
	DNS         []string `json:"dns"`
	DNSMode     string   `json:"dns_mode"`
	DNSStrategy string   `json:"dns_strategy"`
}

func makeConfiguration(engineRoot string, config Config) (map[string]any, error) {
	network := config.Network
	if network == nil {
		network = &TunNetwork{MTU: 1280, Stack: "mixed", AutoRoute: true, StrictRoute: true, IPv6: true, Sniff: true}
	}
	if network.MTU < 1280 || network.MTU > 9000 || (network.Stack != "mixed" && network.Stack != "system" && network.Stack != "gvisor") {
		return nil, errors.New("invalid TUN options")
	}
	addresses := []string{deviceIPv4 + "/30"}
	if network.IPv6 {
		addresses = append(addresses, "fdfe:5350::1/126")
	}
	appRoot := filepath.Dir(engineRoot)
	protected := []string{filepath.Join(engineRoot, "xray.exe"), filepath.Join(engineRoot, "sing-box.exe"), filepath.Join(engineRoot, "sbp-transport.exe"), filepath.Join(engineRoot, "sbp-tun.exe"), filepath.Join(appRoot, "sbp-app.exe"), filepath.Join(appRoot, "SBP App.exe")}
	configuration := map[string]any{
		"log":       map[string]any{"disabled": true},
		"dns":       map[string]any{"servers": []any{map[string]any{"type": "https", "tag": "remote-dns", "server": "1.1.1.1", "path": "/dns-query", "tls": map[string]any{"enabled": true, "server_name": "cloudflare-dns.com"}, "detour": "tunnel"}}, "final": "remote-dns"},
		"inbounds":  []any{map[string]any{"type": "tun", "tag": "device", "interface_name": "SBP App", "address": addresses, "mtu": network.MTU, "auto_route": network.AutoRoute, "strict_route": network.StrictRoute, "stack": network.Stack}},
		"outbounds": []any{map[string]any{"type": "socks", "tag": "tunnel", "server": "127.0.0.1", "server_port": config.Port, "version": "5"}, map[string]any{"type": "direct", "tag": "transport"}},
		"route":     map[string]any{"auto_detect_interface": true, "find_process": true, "final": "tunnel", "rules": []any{map[string]any{"process_path": protected, "action": "route", "outbound": "transport"}, map[string]any{"port": 53, "action": "hijack-dns"}}},
	}
	route := configuration["route"].(map[string]any)
	rules := route["rules"].([]any)
	if network.Sniff {
		rules = append(rules, map[string]any{"action": "sniff"})
	}
	if len(config.Rules) > 1024 {
		return nil, errors.New("invalid VPN settings")
	}
	if config.CompiledRules != nil {
		rules = append(rules, toAny(*config.CompiledRules)...)
		configuration["outbounds"] = append(configuration["outbounds"].([]any), toAny(config.CompiledOutbounds)...)
		if config.Experimental != nil {
			configuration["experimental"] = config.Experimental
		}
	}
	userRules := config.Rules
	if config.CompiledRules != nil {
		userRules = nil
	}
	if config.RoutingMode == "global" || config.RoutingMode == "direct" {
		userRules = nil
	} else if config.RoutingMode != "" && config.RoutingMode != "rules" {
		return nil, errors.New("invalid routing mode")
	}
	if config.RoutingMode == "direct" || (config.RoutingMode == "rules" && config.DefaultRoute == "direct") {
		route["final"] = "transport"
	}
	for _, rule := range userRules {
		if rule.Kind == "geoip" || rule.Kind == "ip_cidr" {
			rules = append(rules, map[string]any{"action": "resolve"})
			route["default_domain_resolver"] = "remote-dns"
			if config.DNSMode != "" && config.DNSMode != "engine" {
				route["default_domain_resolver"] = "selected-dns"
			}
			break
		}
	}
	for _, rule := range userRules {
		if len(rule.Value) > 256 || rule.Value == "" {
			return nil, errors.New("invalid VPN settings")
		}
		r := map[string]any{}
		switch rule.Kind {
		case "domain", "domain_suffix", "domain_keyword", "domain_regex", "ip_cidr", "process_name":
			r[rule.Kind] = []string{rule.Value}
		case "geosite", "geoip":
			r["rule_set"] = []string{rule.Kind + "-" + rule.Value}
		case "port":
			port, err := strconv.Atoi(rule.Value)
			if err != nil || port < 1 || port > 65535 {
				return nil, errors.New("invalid VPN settings")
			}
			r["port"] = port
		default:
			return nil, errors.New("invalid VPN settings")
		}
		switch rule.Action {
		case "block":
			r["action"] = "reject"
		case "proxy":
			r["action"] = "route"
			r["outbound"] = "tunnel"
		case "direct":
			r["action"] = "route"
			r["outbound"] = "transport"
		default:
			return nil, errors.New("invalid VPN settings")
		}
		rules = append(rules, r)
	}
	route["rules"] = rules
	if config.RoutingMode == "rules" || config.RoutingMode == "" {
		route["rule_set"] = config.RuleSets
	}
	if config.DNSConfig != nil {
		configuration["dns"] = config.DNSConfig
		route["default_domain_resolver"] = "selected-dns"
	} else if config.DNSMode != "" && config.DNSMode != "engine" {
		if len(config.DNS) == 0 || net.ParseIP(config.DNS[0]) == nil {
			return nil, errors.New("invalid VPN settings")
		}
		detour := "tunnel"
		if config.DNSMode == "direct" {
			detour = "transport"
		} else if config.DNSMode != "proxy" {
			return nil, errors.New("invalid VPN settings")
		}
		configuration["dns"] = map[string]any{"servers": []any{map[string]any{"type": "udp", "tag": "selected-dns", "server": config.DNS[0], "detour": detour}}, "final": "selected-dns", "strategy": config.DNSStrategy}
	}

	dns := configuration["dns"].(map[string]any)
	if config.DNSConfig == nil {
		dns["servers"] = append(dns["servers"].([]any), map[string]any{"type": "local", "tag": "bootstrap-dns"})
	}
	configuration["outbounds"].([]any)[1].(map[string]any)["domain_resolver"] = "bootstrap-dns"
	if config.DNSConfig != nil {
		configuration["outbounds"].([]any)[1].(map[string]any)["domain_resolver"] = "direct-dns"
	}

	return configuration, nil
}

func toAny(values []map[string]any) []any {
	result := make([]any, len(values))
	for i, value := range values {
		result[i] = value
	}
	return result
}
