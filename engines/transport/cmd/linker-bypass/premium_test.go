package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

const (
	testInstall = "e77e631c-064b-4ee6-9290-0cdc2c441b63"
	testTarget  = "a475b36d-9980-48d0-9081-02d407615444"
	testAccess  = "synthetic-only-account"
	testVersion = "0.3.0-beta.31"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func testRSA(t *testing.T) (*rsa.PrivateKey, string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return key, string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

func testRequest(publicPEM, action string) map[string]string {
	data := map[string]string{
		"action": action, "version": testVersion, "installation_uuid": testInstall,
		"gateway_key": publicPEM,
	}
	if action == "catalog" {
		return data
	}
	data["user_country_code"] = "RU"
	data["api_key"] = testAccess
	data["server_country_code"] = "NL-2"
	if action == "revoke" {
		data["target_uuid"] = testTarget
	}
	return data
}

func testJSON(t *testing.T, data any) string {
	t.Helper()
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// Test-only peer for the official SDK. The disposable RSA key never leaves
// this test and the fake RoundTripper never opens a socket.
func testEnvelope(t *testing.T, req *http.Request, key *rsa.PrivateKey, reply string) (map[string]any, *http.Response) {
	t.Helper()
	defer req.Body.Close()
	raw, err := io.ReadAll(req.Body)
	if err != nil || bytes.Contains(raw, []byte(testAccess)) || bytes.Contains(raw, []byte(testInstall)) {
		t.Fatal("invalid or unencrypted request")
	}
	var envelope map[string][]byte
	if json.Unmarshal(raw, &envelope) != nil || len(envelope) != 2 {
		t.Fatal("invalid SDK envelope")
	}
	keys, err := rsa.DecryptPKCS1v15(rand.Reader, key, envelope["key_payload"])
	if err != nil {
		t.Fatal(err)
	}
	var params map[string][]byte
	if json.Unmarshal(keys, &params) != nil || len(params["aes_iv"]) < aes.BlockSize {
		t.Fatal("invalid test envelope parameters")
	}
	block, err := aes.NewCipher(params["aes_key"])
	if err != nil {
		t.Fatal(err)
	}
	iv := params["aes_iv"][:aes.BlockSize]
	plain := envelope["api_payload"]
	if len(plain) == 0 || len(plain)%aes.BlockSize != 0 {
		t.Fatal("missing encrypted payload")
	}
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(plain, plain)
	padding := int(plain[len(plain)-1])
	var payload map[string]any
	if padding < 1 || padding > aes.BlockSize || json.Unmarshal(plain[:len(plain)-padding], &payload) != nil {
		t.Fatal("invalid test request")
	}
	padding = aes.BlockSize - len(reply)%aes.BlockSize
	response := append([]byte(reply), bytes.Repeat([]byte{byte(padding)}, padding)...)
	cipher.NewCBCEncrypter(block, iv).CryptBlocks(response, response)
	return payload, &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(response))}
}

func expectedClientMetadata() map[string]any {
	meta := map[string]any{
		"cli_name": "SBP App", "app_version": testVersion, "os_version": runtime.GOOS,
		"app_language": "ru", "installation_uuid": testInstall,
	}
	if runtime.GOOS == "windows" {
		meta["distribution"] = "github"
	}
	return meta
}

func TestPremiumAnonymousCatalog(t *testing.T) {
	key, public := testRSA(t)
	want := expectedClientMetadata()
	request := testJSON(t, testRequest(public, "catalog"))
	for _, test := range []struct{ response, expected string }{
		{`{"services":[{"service_type":"amnezia-premium","description":"sensitive"},{"service_type":"amnezia-free"}]}`, `{"data":{"services_count":2}}`},
		{`{"services":[]}`, `{"error":"premium_response"}`},
		{`{"services":[null]}`, `{"error":"premium_response"}`},
		{`{"services":[{}]}`, `{"error":"premium_response"}`},
		{`{"services":{"nested":true}}`, `{"error":"premium_response"}`},
		{`{"count":3}`, `{"error":"premium_response"}`},
		{`{"http_status":429,"services":[{"service_type":"amnezia-premium"}]}`, `{"error":"premium_rate_limit"}`},
	} {
		calls := 0
		transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			payload, response := testEnvelope(t, r, key, test.response)
			if r.URL.String() != premiumBase+"v1/services" || testJSON(t, payload) != testJSON(t, want) {
				t.Fatal("catalog request included unexpected fields or endpoint")
			}
			return response, nil
		})
		reply := premiumRequest(strings.NewReader(request), transport)
		if calls != 1 || testJSON(t, reply) != test.expected {
			t.Fatalf("unexpected catalog reply or call count, calls=%d error=%q", calls, reply.Error)
		}
	}
}

func TestPremiumLocalHTTPProxy(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://example.invalid:8000")
	t.Setenv("NO_PROXY", "*")
	if premiumTransport(0).Proxy != nil {
		t.Fatal("default transport must ignore proxy settings")
	}
	for raw, expected := range map[string]string{"1": "127.0.0.1:1", "10808": "127.0.0.1:10808", "65535": "127.0.0.1:65535"} {
		input := `{"action":"catalog","version":"1","installation_uuid":"` + testInstall + `","local_proxy_port":` + raw + `}`
		parsed, ok := readPremiumInput(strings.NewReader(input))
		if !ok {
			t.Fatal("valid proxy port rejected")
		}
		transport := premiumTransport(parsed.LocalProxyPort)
		r, err := http.NewRequest(http.MethodPost, premiumBase+"v1/services", nil)
		if err != nil || transport.Proxy == nil {
			t.Fatal("missing proxy")
		}
		proxy, err := transport.Proxy(r)
		if err != nil || proxy == nil || proxy.String() != "http://"+expected {
			t.Fatal("unexpected proxy address")
		}
		attempts := make(chan string, 2)
		transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			attempts <- addr
			return nil, errors.New("offline proxy")
		}
		if _, err := transport.RoundTrip(r); err == nil || len(attempts) != 1 || <-attempts != expected {
			t.Fatal("wrong dial address or unsolicited failover")
		}
	}
}

func TestPremiumActions(t *testing.T) {
	key, public := testRSA(t)
	var previousKey string
	for _, test := range []struct{ action, endpoint, reply string }{
		{"account", "v1/account_info", `{"available_countries":[{"server_country_code":"NL-2"}],"issued_configs":[],"active_device_count":0,"max_device_count":1}`},
		{"account", "v1/account_info", `{"active_device_count":1,"max_device_count":2}`},
		{"config", "v1/config", `{"http_status":200,"config":"vpn://synthetic"}`},
		{"config", "v1/config", `{"http_status":200,"config":"vpn://synthetic"}`},
		{"revoke", "v1/revoke_config", `{"http_status":200}`},
		{"revoke_native_config", "v1/revoke_native_config", `{}`},
	} {
		t.Run(test.action, func(t *testing.T) {
			calls := 0
			var sent map[string]any
			transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				if r.URL.String() != "http://gw.amnezia.org:80/"+test.endpoint || r.Method != http.MethodPost ||
					r.Header.Get("Authorization") != "" || r.UserAgent() != "SBP App/"+testVersion || strings.Contains(testJSON(t, r.Header), testAccess) {
					t.Fatal("unexpected method, endpoint or headers")
				}
				if deadline, ok := r.Context().Deadline(); !ok || time.Until(deadline) > premiumTimeout {
					t.Fatal("missing bounded timeout")
				}
				payload, response := testEnvelope(t, r, key, test.reply)
				sent = payload
				return response, nil
			})
			input := strings.NewReader(testJSON(t, testRequest(public, test.action)))
			result := premiumRequest(input, transport)
			if calls != 1 || result.Error != "" || string(result.Data) != test.reply {
				t.Fatalf("unexpected result, calls=%d error=%q", calls, result.Error)
			}
			expected := expectedClientMetadata()
			expected["service_type"] = "amnezia-premium"
			expected["user_country_code"] = "RU"
			expected["auth_data"] = map[string]string{"api_key": testAccess}
			switch test.action {
			case "account":
				expected["cli_version"] = testVersion
				expected["subscription_status"] = "active"
			case "config":
				private, err := base64.StdEncoding.DecodeString(result.PrivateKey)
				if err != nil || len(private) != 32 || private[0]&7 != 0 || private[31]&192 != 64 || result.PrivateKey == previousKey {
					t.Fatal("device key is absent, invalid or reused")
				}
				previousKey = result.PrivateKey
				device, err := ecdh.X25519().NewPrivateKey(private)
				if err != nil {
					t.Fatal(err)
				}
				expected["public_key"] = base64.StdEncoding.EncodeToString(device.PublicKey().Bytes())
				expected["server_country_code"] = "NL-2"
				expected["service_protocol"] = "awg"
				expected["app_version"] = "5.1.1.10"
			case "revoke":
				expected["installation_uuid"] = testTarget
				expected["server_country_code"] = "NL-2"
			case "revoke_native_config":
				expected["server_country_code"] = "NL-2"
				expected["service_protocol"] = "awg"
			}
			if test.action != "config" && result.PrivateKey != "" {
				t.Fatal("unexpected private key")
			}
			if testJSON(t, sent) != testJSON(t, expected) {
				t.Fatal("unexpected fields in gateway payload")
			}
		})
	}
}

func TestPremiumConnectEvent(t *testing.T) {
	key, public := testRSA(t)
	for _, protocol := range []string{"vless", "awg"} {
		req := testRequest(public, "config")
		req["service_protocol"] = protocol
		base := testJSON(t, req)
		for _, value := range []string{"true", "false"} {
			input := `{"is_connect_event":` + value + "," + base[1:]
			calls := 0
			transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				payload, response := testEnvelope(t, r, key, `{"config":"vpn://synthetic"}`)
				event, present := payload["is_connect_event"]
				if present != (value == "true") || (present && event != true) {
					t.Fatalf("bad connection event for %s with flag %s", protocol, value)
				}
				return response, nil
			})
			if reply := premiumRequest(strings.NewReader(input), transport); calls != 1 || reply.Error != "" {
				t.Fatalf("expected a single config grant for %s, error %q", protocol, reply.Error)
			}
		}
	}
}

func TestPremiumConfigProtocols(t *testing.T) {
	key, public := testRSA(t)
	var previous uuid.UUID
	for _, protocol := range []string{"vless", "vless", "awg"} {
		t.Run(protocol, func(t *testing.T) {
			request := testRequest(public, "config")
			request["service_protocol"] = protocol
			request["server_country_code"] = "GL"
			const body = `{"config":"vpn://synthetic"}`
			var sent string
			calls := 0
			transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				payload, response := testEnvelope(t, r, key, body)
				if r.UserAgent() != "SBP App/"+testVersion || payload["cli_name"] != "SBP App" || payload["os_version"] != runtime.GOOS {
					t.Fatal("wrong native grant identity")
				}
				if r.URL.String() != premiumBase+"v1/config" || payload["service_protocol"] != protocol ||
					payload["server_country_code"] != "GL" || payload["user_country_code"] != "RU" ||
					payload["installation_uuid"] != testInstall || payload["private_key"] != nil {
					t.Fatal("wrong protocol, country or grant fields")
				}
				sent, _ = payload["public_key"].(string)
				return response, nil
			})
			reply := premiumRequest(strings.NewReader(testJSON(t, request)), transport)
			if calls != 1 || reply.Error != "" || string(reply.Data) != body || sent == "" {
				t.Fatal("expected exactly one successful device grant")
			}
			if protocol == "vless" {
				id, err := uuid.Parse(sent)
				if err != nil || sent != id.String() || sent != reply.PrivateKey ||
					id.Version() != 4 || id.Variant() != uuid.RFC4122 || id == previous {
					t.Fatal("expected a fresh UUID v4 shared between the gateway and the client")
				}
				previous = id
			} else {
				raw, err := base64.StdEncoding.DecodeString(reply.PrivateKey)
				if err != nil {
					t.Fatal("missing AWG private key")
				}
				device, err := ecdh.X25519().NewPrivateKey(raw)
				if err != nil || base64.StdEncoding.EncodeToString(device.PublicKey().Bytes()) != sent {
					t.Fatal("AWG key pair mismatch")
				}
			}
		})
	}
}

func TestPremiumVlessRejectedGrantDoesNotReturnUUID(t *testing.T) {
	key, public := testRSA(t)
	req := testRequest(public, "config")
	req["service_protocol"] = "vless"
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		_, response := testEnvelope(t, r, key, `{"http_status":409}`)
		return response, nil
	})
	result := premiumRequest(strings.NewReader(testJSON(t, req)), transport)
	if result.Error != "premium_limit" || result.Data != nil || result.PrivateKey != "" {
		t.Fatal("rejected VLESS grant returned device data or incorrect error")
	}
}

func TestPremiumConfigAndRevocationResponses(t *testing.T) {
	key, public := testRSA(t)
	for _, test := range []struct {
		action     string
		status     int
		body, code string
	}{
		{"config", 200, `{"config":""}`, "premium_response"},
		{"config", 200, `{"http_status":409}`, "premium_limit"},
		{"config", 200, `{"http_status":404}`, "premium_not_found"},
		{"revoke", 200, `{"http_status":404}`, ""},
		{"revoke_native_config", 200, `{"http_status":404}`, ""},
		{"revoke_native_config", 404, `{"http_status":404}`, ""},
		{"revoke_native_config", 404, `{}`, "premium_not_found"},
		{"revoke_native_config", 200, `{"http_status":401}`, "premium_auth"},
		{"revoke", 200, `{"http_status":429}`, "premium_rate_limit"},
	} {
		t.Run(test.action, func(t *testing.T) {
			calls := 0
			transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				_, response := testEnvelope(t, r, key, test.body)
				response.StatusCode = test.status
				return response, nil
			})
			result := premiumRequest(strings.NewReader(testJSON(t, testRequest(public, test.action))), transport)
			if calls != 1 || result.Error != test.code || result.PrivateKey != "" {
				t.Fatalf("unexpected result, calls=%d error=%q want=%q", calls, result.Error, test.code)
			}
			if test.code == "" && string(result.Data) != `{"already_revoked":true}` ||
				test.code != "" && result.Data != nil {
				t.Fatal("unexpected data returned on error or repeated revocation")
			}
		})
	}
}

func TestPremiumSubscriptionHints(t *testing.T) {
	key, public := testRSA(t)
	for _, hint := range []string{"active", "expire_soon", "expired"} {
		req := testRequest(public, "account")
		req["subscription_status"] = hint
		transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
			payload, response := testEnvelope(t, r, key, `{"issued_configs":[],"available_countries":[]}`)
			if payload["subscription_status"] != hint {
				t.Error("renewal hint not propagated")
			}
			return response, nil
		})
		if reply := premiumRequest(strings.NewReader(testJSON(t, req)), transport); reply.Error != "" {
			t.Fatalf("could not send account request: %q", reply.Error)
		}
	}
}

func TestPremiumRejectsInvalidInputBeforeNetwork(t *testing.T) {
	key, public := testRSA(t)
	noNetwork := roundTripFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("invalid request reached the network")
		return nil, nil
	})
	assertFailure := func(raw, code string) {
		t.Helper()
		got := premiumRequest(strings.NewReader(raw), noNetwork)
		if got.Error != code || got.Data != nil || got.PrivateKey != "" {
			t.Fatalf("expected isolated error %q, got %q", code, got.Error)
		}
	}
	for name, value := range map[string]string{
		"action": "trial", "api_key": "bad key", "installation_uuid": "invalid", "user_country_code": "invalid/path",
		"server_country_code": "../other", "version": "", "gateway_url": "https://example.invalid", "target_uuid": testTarget,
		"os_version": "android", "cli_name": "other", "app_version": "1.2.3", "distribution": "github",
	} {
		req := testRequest(public, "config")
		req[name] = value
		assertFailure(testJSON(t, req), "premium_input")
	}
	// Obsolete .conf issuance must never reach the provider or reserve a slot.
	assertFailure(testJSON(t, testRequest(public, "native_config")), "premium_input")
	for _, value := range []string{"1", "0", "null", `"true"`, "[]", "{}", `true,"is_connect_event":false`} {
		raw := testJSON(t, testRequest(public, "config"))
		assertFailure(`{"is_connect_event":`+value+","+raw[1:], "premium_input")
	}
	for _, value := range []string{"", "VLESS", "awg ", "vless\n", "xray", "openvpn"} {
		req := testRequest(public, "config")
		req["service_protocol"] = value
		assertFailure(testJSON(t, req), "premium_input")
	}
	for _, action := range []string{"account", "catalog", "revoke", "revoke_native_config"} {
		req := testRequest(public, action)
		raw := testJSON(t, req)
		assertFailure(`{"is_connect_event":true,`+raw[1:], "premium_input")
		assertFailure(`{"is_connect_event":false,`+raw[1:], "premium_input")
		req["service_protocol"] = "vless"
		assertFailure(testJSON(t, req), "premium_input")
	}
	for _, action := range []string{"config", "revoke", "revoke_native_config"} {
		req := testRequest(public, action)
		req["subscription_status"] = "active"
		assertFailure(testJSON(t, req), "premium_input")
		delete(req, "subscription_status")
		delete(req, "server_country_code")
		assertFailure(testJSON(t, req), "premium_input")
	}
	badFileRevoke := testRequest(public, "revoke_native_config")
	badFileRevoke["target_uuid"] = testTarget
	assertFailure(testJSON(t, badFileRevoke), "premium_input")
	badHint := testRequest(public, "account")
	badHint["subscription_status"] = "invalid"
	assertFailure(testJSON(t, badHint), "premium_input")
	for _, field := range []string{"api_key", "target_uuid", "server_country_code", "user_country_code", "subscription_status"} {
		req := testRequest(public, "catalog")
		req[field] = "unexpected"
		assertFailure(testJSON(t, req), "premium_input")
	}
	for _, value := range []string{"0", "65536", "-1", "1.5", "null", "true", `"10808"`, `"example.invalid:8080"`, "[]", "{}"} {
		raw := testJSON(t, testRequest(public, "catalog"))
		assertFailure(`{"local_proxy_port":`+value+","+raw[1:], "premium_input")
	}
	req := testRequest(public, "revoke")
	delete(req, "target_uuid")
	assertFailure(testJSON(t, req), "premium_input")
	raw := testJSON(t, testRequest(public, "account"))
	for _, s := range []string{"", "[]", raw + "{}", raw + strings.Repeat(" ", premiumMaxInput), `{"action":"config",` + raw[1:]} {
		assertFailure(s, "premium_input")
	}
	private := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	for _, bad := range []string{"", "no key", public + public, string(private)} {
		assertFailure(testJSON(t, testRequest(bad, "account")), "premium_gateway_key")
	}
	var out bytes.Buffer
	runPremium([]string{"extra"}, strings.NewReader(raw), &out)
	if out.String() != "{\"error\":\"premium_input\"}\n" {
		t.Fatal("invalid argv was accepted")
	}
	out.Reset()
	runPremium(nil, strings.NewReader(testJSON(t, testRequest("", "account"))), &out)
	if out.String() != "{\"error\":\"premium_gateway_key\"}\n" {
		t.Fatal("unexpected IPC failure or leaked data")
	}
}

func TestPremiumTransportFailures(t *testing.T) {
	key, public := testRSA(t)
	raw := testJSON(t, testRequest(public, "config"))
	for _, test := range []struct {
		name       string
		status     int
		body, code string
	}{
		{"redirect", 307, `{"config":"synthetic"}`, "premium_response"},
		{"plaintext", 200, `{"config":"synthetic"}`, "premium_response"},
		{"oversize", 200, "", "premium_response"},
		{"offline", 0, "", "premium_network"},
		{"deadline", 0, "", "premium_timeout"},
		{"limit", 200, `{"http_status":409,"message":"synthetic-only-account"}`, "premium_limit"},
		{"transport failure", 403, `{"http_status":200,"config":"synthetic"}`, "premium_auth"},
		{"empty config", 200, `{"http_status":200}`, "premium_response"},
	} {
		t.Run(test.name, func(t *testing.T) {
			calls := 0
			transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				switch test.name {
				case "offline":
					return nil, errors.New(testAccess)
				case "deadline":
					return nil, context.DeadlineExceeded
				case "oversize":
					return &http.Response{StatusCode: 200, ContentLength: -1, Body: io.NopCloser(strings.NewReader(strings.Repeat("X", premiumMaxResponse+1)))}, nil
				case "plaintext":
					return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(test.body))}, nil
				}
				_, response := testEnvelope(t, r, key, test.body)
				response.StatusCode = test.status
				response.Header = http.Header{"Location": {"https://example.invalid/"}}
				return response, nil
			})
			reply := premiumRequest(strings.NewReader(raw), transport)
			if calls != 1 || reply.Error != test.code || reply.Data != nil || reply.PrivateKey != "" {
				t.Fatalf("expected a single sanitized error %q, calls=%d error=%q", test.code, calls, reply.Error)
			}
		})
	}
}

func TestPremiumDirectRestrictsDestination(t *testing.T) {
	const destination = premiumBase + "v1/account_info"
	block := roundTripFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("unexpected network call")
		return nil, nil
	})
	for _, test := range []struct {
		method, url, host string
		sent              bool
	}{
		{http.MethodGet, destination, "", false},
		{http.MethodPost, "https://example.invalid/", "", false},
		{http.MethodPost, destination, "example.invalid", false},
		{http.MethodPost, premiumBase + "v1/config", "", false},
		{http.MethodPost, destination, "", true},
	} {
		req, err := http.NewRequest(test.method, test.url, nil)
		if err != nil {
			t.Fatal(err)
		}
		if test.host != "" {
			req.Host = test.host
		}
		d := premiumDirect{url: destination, transport: block, sent: test.sent}
		if _, err := d.Do(req); err == nil || !d.invalid {
			t.Fatal("unexpected gateway destination was accepted")
		}
	}
}

func TestPremiumErrorMapping(t *testing.T) {
	for _, test := range []struct{ body, code string }{
		{`{"http_status":401}`, "premium_auth"},
		{`{"http_status":402}`, "premium_expired"},
		{`{"http_status":402,"captcha_id":"synthetic"}`, "premium_verification"},
		{`{"http_status":404}`, "premium_not_found"},
		{`{"http_status":408}`, "premium_timeout"},
		{`{"http_status":422,"message":"Failed to retrieve subscription information. Is it activated?"}`, "premium_expired"},
		{`{"http_status":428}`, "premium_verification"},
		{`{"http_status":429}`, "premium_rate_limit"},
		{`{"http_status":501}`, "premium_update"},
		{`{"http_status":500}`, "premium_rejected"},
		{`{"http_status":"200"}`, "premium_response"},
		{`{"http_status":401,"http_status":200,"available_countries":[]}`, "premium_response"},
		{`{"error":"synthetic"}`, "premium_rejected"},
		{`{"available_countries":{}}`, "premium_response"},
		{`{"available_countries":null,"issued_configs":null}`, "premium_response"},
		{`{"available_countries":null,"issued_configs":[]}`, ""},
		{`{"available_countries":[],"issued_configs":null}`, ""},
		{`null`, "premium_response"},
	} {
		if got := premiumFailure("account", 200, []byte(test.body)); got != test.code {
			t.Errorf("got %q, want %q", got, test.code)
		}
	}
}
