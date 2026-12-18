package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPremiumRejectsInvalidDiscoveryDestination(t *testing.T) {
	for _, value := range []string{"http://127.0.0.1/", "http://[::1]/", "http://10.2.3.4/", "http://100.64.33.4/", "http://[::ffff:192.168.10.1]/", "http://169.254.169.254/", "http://localhost/", "file:///tmp/", "https://user@provider.example/", "https://test.example/?token=123"} {
		u, err := url.Parse(value)
		if err == nil && validGatewayURL(u) {
			t.Fatal("untrusted gateway accepted")
		}
	}
	if string(premiumDiscoveryPEM("pem1\r\npem2\r\n")) != "pem1\npem2" {
		t.Fatal("discovery PEM changed")
	}
}

func TestPremiumRestoresGatewayAndKeepsMutationSingleShot(t *testing.T) {
	key, pub := testRSA(t)
	const backup = "https://reserve.example.invalid/api/"
	raw := testJSON(t, testRequest(pub, "config"))
	input, ok := readPremiumInput(strings.NewReader(raw))
	if !ok {
		t.Fatal("bad fixture")
	}
	input.GatewayState = base64.StdEncoding.EncodeToString([]byte(testJSON(t, map[string]any{"version": 1, "working_proxy": backup})))
	catalogCalls, mutations := 0, 0
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		switch r.URL.String() {
		case backup + catalogEndpoint:
			catalogCalls++
			body, res := testEnvelope(t, r, key, `{"services":[{"service_type":"amnezia-premium"}]}`)
			if r.UserAgent() != "SBP App/"+testVersion || body["cli_name"] != "SBP App" || body["os_version"] != runtime.GOOS ||
				body["app_version"] != testVersion || body["installation_uuid"] != testInstall || body["app_language"] != "ru" || len(body) != 5 {
				t.Fatal("wrong native identity or unexpected fields in discovery")
			}
			return res, nil
		case backup + "v1/config":
			mutations++
			return nil, context.DeadlineExceeded
		default:
			t.Fatal("unexpected target")
			return nil, nil
		}
	})
	route, err := discoverPremium(input, transport, nil, nil)
	if err != "" || route.Count != 1 || route.Base != backup || route.State == "" {
		t.Fatal("cached gateway not used", err)
	}
	reply := postPremium(input, transport, route.Base)
	if reply.Error != "premium_timeout" || catalogCalls != 1 || mutations != 1 {
		t.Fatal("wrong number of attempts", reply.Error)
	}
}

func TestPremiumStaleGatewayDoesNotDisplaceDirect(t *testing.T) {
	key, pub := testRSA(t)
	req := premiumInput{Installation: testInstall, Version: testVersion, GatewayKey: pub, Action: "catalog"}
	for _, stale := range []string{"invalid", "", base64.StdEncoding.EncodeToString([]byte(`{"version":1,"working_proxy":"http://127.0.0.1/"}`))} {
		req.GatewayState = stale
		route, err := discoverPremium(req, roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.String() != premiumBase+catalogEndpoint {
				t.Fatal("invalid route followed")
			}
			_, response := testEnvelope(t, r, key, `{"services":[{"service_type":"amnezia-premium"}]}`)
			return response, nil
		}), nil, nil)
		if err != "" || route.Base != premiumBase {
			t.Fatal("direct request failed", err)
		}
	}
}

// Optional live test. Only the anonymous catalog is used. No keys or device grants.
func TestPremiumPublicCatalogFailover(t *testing.T) {
	if os.Getenv("SBP_TEST_PUBLIC_CATALOG") != "1" {
		t.Skip("live catalog disabled")
	}
	pem, err := os.ReadFile("../../../../src-tauri/src/amnezia-gateway-public.pem")
	if err != nil {
		t.Fatal(err)
	}
	req := premiumInput{Action: "catalog", Installation: uuid.NewString(), GatewayKey: string(pem), Version: "0.3.0-beta.37"}
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("HTTPS_PROXY", "")
	direct := premiumInternetTransport()
	attempts, lookups := 0, 0
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Hostname() == "gw.amnezia.org" {
			attempts++
			return nil, context.DeadlineExceeded
		}
		if r.Method == http.MethodGet {
			lookups++
		}
		return direct.RoundTrip(r)
	})
	for i := 0; i < 2; i++ {
		before := time.Now()
		route, code := discoverPremium(req, transport, premiumPrimaryStores, premiumFallbackStores)
		if code != "" || route.Count == 0 || route.State == "" || route.Base == premiumBase {
			t.Fatal("catalog via backup failed", code)
		}
		raw, err := base64.StdEncoding.DecodeString(route.State)
		if err != nil || !json.Valid(raw) {
			t.Fatal("bad SDK state")
		}
		t.Log("catalog received", time.Since(before).Round(time.Millisecond), "primary attempts", attempts, "lookups", lookups)
		if i == 1 && (attempts > 0 || lookups > 0) {
			t.Fatal("working route was not restored")
		}
		req.GatewayState = route.State
		attempts, lookups = 0, 0
	}
}
