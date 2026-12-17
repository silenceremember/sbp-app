package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/amnezia-vpn/libagw/gateway"
)

// Only the public services catalogue is used for discovery. Device grants,
// revocations and subscription keys never participate in a retry sweep.
const (
	premiumDiscoveryTimeout = 26 * time.Second
	premiumStateLimit       = 64 << 10
	catalogEndpoint         = "v1/services"
)

func premiumInternetIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsGlobalUnicast() && !ip.IsPrivate() && !netip.MustParsePrefix("100.64.0.0/10").Contains(ip)
}

// Check the actual peer selected by the resolver, not just IP literals in
// URLs. Do not apply this policy to the explicitly selected Windows proxy.
func premiumInternetTransport() *http.Transport {
	t := premiumTransport(0)
	d := &net.Dialer{Control: func(_, addr string, _ syscall.RawConn) error {
		peer, err := netip.ParseAddrPort(addr)
		if err != nil || !premiumInternetIP(peer.Addr()) {
			return errors.New("non-public gateway destination")
		}
		return nil
	}}
	t.DialContext = d.DialContext
	return t
}

func validGatewayURL(u *url.URL) bool {
	if u == nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawPath != "" || strings.Contains(u.Path, "..") || strings.Contains(u.Host, "%") {
		return false
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil {
		return premiumInternetIP(ip)
	}
	h := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	return strings.Contains(h, ".") && !strings.HasSuffix(h, ".localhost") && !strings.HasSuffix(h, ".local")
}

type premiumDiscovery struct {
	version   string
	transport http.RoundTripper
	base      string
	status    int
}

func (d *premiumDiscovery) Do(r *http.Request) (*http.Response, error) {
	if !validGatewayURL(r.URL) || r.Host != r.URL.Host {
		return nil, errors.New("invalid gateway URL")
	}
	switch r.Method {
	case http.MethodPost:
		if !strings.HasSuffix(r.URL.Path, "/"+catalogEndpoint) {
			return nil, errors.New("invalid discovery endpoint")
		}
	case http.MethodGet:
		if !strings.HasSuffix(r.URL.Path, "/lmbd-health") && !(r.URL.Scheme == "https" && strings.HasSuffix(r.URL.Path, ".json")) {
			return nil, errors.New("invalid gateway lookup")
		}
	default:
		return nil, errors.New("invalid discovery method")
	}
	// The SDK owns target selection. One guarded round trip per attempt prevents
	// redirects and bounds both encrypted lists and API responses.
	round := premiumDirect{version: d.version, transport: d.transport}
	response, err := round.roundTrip(r)
	if err == nil && r.Method == http.MethodPost {
		d.base = strings.TrimSuffix(r.URL.String(), catalogEndpoint)
		d.status = response.StatusCode
	}
	return response, err
}

type premiumRoute struct {
	Base  string
	State string
	Count int
}

// libagw uses the exact PEM bytes for its published discovery format.
// AmneziaVPN ships LF separators and no trailing newline in this value.
func premiumDiscoveryPEM(value string) []byte {
	return []byte(strings.TrimSpace(strings.ReplaceAll(value, "\r\n", "\n")))
}

func discoverPremium(req premiumInput, t http.RoundTripper, primary, fallback []string) (premiumRoute, string) {
	var empty premiumRoute
	d := &premiumDiscovery{version: req.Version, transport: t}
	client := gateway.New(gateway.Config{
		GatewayEndpoint: premiumBase, PublicKeyPEM: premiumDiscoveryPEM(req.GatewayKey), HTTPClient: d,
		S3PrimaryEndpoints: primary, S3FallbackEndpoints: fallback, RequestTimeout: premiumTimeout,
		ProxyStorageTimeout: 3 * time.Second, ProxyRequestTimeout: premiumTimeout, ProxyHealthTimeout: time.Second,
	})
	if req.GatewayState != "" {
		if raw, err := base64.StdEncoding.DecodeString(req.GatewayState); err == nil && len(raw) <= premiumStateLimit {
			_ = client.ImportState(raw)
		}
	}
	catalog, _ := json.Marshal(map[string]string{
		"cli_name": "SBP App", "app_version": req.Version, "os_version": runtime.GOOS,
		"app_language": "ru", "installation_uuid": req.Installation,
	})
	ctx, cancel := context.WithTimeout(context.Background(), premiumDiscoveryTimeout)
	defer cancel()
	res, err := client.Post(ctx, catalogEndpoint, catalog, gateway.PostOptions{ServiceType: premiumService, UserCountryCode: req.UserCountry})
	if err != nil {
		return empty, premiumTransportError(err, false)
	}
	if reason := premiumFailure("catalog", d.status, res.Body); reason != "" {
		return empty, reason
	}
	count := catalogCount(res.Body)
	if d.status != http.StatusOK || d.base == "" || count == 0 {
		return empty, "premium_response"
	}
	route := premiumRoute{Base: d.base, Count: count}
	if data := client.ExportState(); len(data) <= premiumStateLimit {
		route.State = base64.StdEncoding.EncodeToString(data)
	}
	return route, ""
}

func catalogCount(raw []byte) int {
	var catalog struct {
		Services []struct {
			Type string `json:"service_type"`
		} `json:"services"`
	}
	if json.Unmarshal(raw, &catalog) != nil {
		return 0
	}
	for _, service := range catalog.Services {
		if strings.TrimSpace(service.Type) == "" {
			return 0
		}
	}
	return len(catalog.Services)
}

func premiumTransportError(err error, invalid bool) string {
	var ge *gateway.Error
	errors.As(err, &ge)
	switch {
	case errors.Is(err, context.DeadlineExceeded), ge != nil && ge.Code == gateway.TimeoutError:
		return "premium_timeout"
	case ge != nil && ge.Code == gateway.ConfigError:
		return "premium_gateway_key"
	case invalid, ge != nil && ge.Code == gateway.DecryptError:
		return "premium_response"
	default:
		return "premium_network"
	}
}
