package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/amnezia-vpn/libagw/gateway"
	"github.com/google/uuid"
)

const (
	// The production endpoint from Amnezia's SecureAppSettingsRepository.
	// Only libagw's encrypted envelope can be sent to this HTTP endpoint.
	premiumBase        = "http://gw.amnezia.org:80/"
	premiumService     = "amnezia-premium"
	premiumTimeout     = 6 * time.Second
	premiumMaxInput    = 128 << 10
	premiumMaxResponse = 1 << 20
)

// The Premium adapter implements the Amnezia 5.1.1.10 gateway payload and
// AWG and VLESS schemas. Keep this compatibility version separate from the
// SBP client version. The caller is always identified as SBP App.
const (
	premiumClientName     = "SBP App"
	premiumAdapterVersion = "5.1.1.10"
)

type premiumReply struct {
	GatewayState string          `json:"gateway_state,omitempty"`
	Data         json.RawMessage `json:"data,omitempty"`
	PrivateKey   string          `json:"private_key,omitempty"`
	Error        string          `json:"error,omitempty"`
}

// One request per helper process. Credentials and generated device material
// only cross the private stdin/stdout pipes, never argv or the transport log.
func runPremium(args []string, in io.Reader, out io.Writer) {
	reply := premiumReply{Error: "premium_input"}
	if len(args) == 0 {
		reply = premiumRequest(in, nil)
	}
	_ = json.NewEncoder(out).Encode(reply)
}

// Zero (omitted) selects direct access. Otherwise use only the HTTP listener
// on IPv4 loopback selected by the host. Never inherit proxy environment
// variables or try another route after sending a request.
func premiumTransport(port uint16) *http.Transport {
	t := &http.Transport{
		DisableKeepAlives:      true,
		DisableCompression:     true,
		MaxResponseHeaderBytes: 32 << 10,
	}
	if port != 0 {
		t.Proxy = http.ProxyURL(&url.URL{Scheme: "http", Host: "127.0.0.1:" + strconv.Itoa(int(port))})
	}
	return t
}

var (
	premiumCountry  = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_-]{0,31}$`)
	premiumLocation = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
	premiumVersion  = regexp.MustCompile(`^[0-9][0-9A-Za-z.+_-]{0,63}$`)
	premiumAPIKey   = regexp.MustCompile(`^[!-~]+$`)
)

func premiumUUID(id string) bool {
	parsed, err := uuid.Parse(id)
	return len(id) == 36 && err == nil && parsed != uuid.Nil
}

func premiumPublicKey(data []byte) bool {
	block, rest := pem.Decode(data)
	if block == nil || block.Type != "PUBLIC KEY" || len(block.Headers) != 0 || bytes.Count(data, []byte("-----BEGIN ")) != 1 ||
		!bytes.HasPrefix(bytes.TrimSpace(data), []byte("-----BEGIN PUBLIC KEY-----")) || len(bytes.TrimSpace(rest)) != 0 {
		return false
	}
	key, err := x509.ParsePKIXPublicKey(block.Bytes)
	pub, ok := key.(*rsa.PublicKey)
	return err == nil && ok && pub.N.BitLen() >= 2048 && pub.N.BitLen() <= 8192 && pub.E == 65537
}

type premiumInput struct {
	Action, Version, Installation, GatewayKey string
	APIKey, UserCountry, Location, Target     string
	Protocol                                  string
	IsConnectEvent                            bool
	SubscriptionStatus, GatewayState          string
	LocalProxyPort                            uint16
}

// Reject ambiguous top-level fields such as duplicate action, target or status.
func premiumObject(raw []byte) map[string]json.RawMessage {
	if !utf8.Valid(raw) || !json.Valid(raw) {
		return nil
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	if start, _ := d.Token(); start != json.Delim('{') {
		return nil
	}
	obj := make(map[string]json.RawMessage)
	for d.More() {
		token, err := d.Token()
		name, ok := token.(string)
		var value json.RawMessage
		if err != nil || !ok || obj[name] != nil || d.Decode(&value) != nil {
			return nil
		}
		obj[name] = value
	}
	return obj
}

func readPremiumInput(in io.Reader) (premiumInput, bool) {
	var req premiumInput
	raw, err := io.ReadAll(io.LimitReader(in, premiumMaxInput+1))
	defer clear(raw)
	if err != nil || len(raw) > premiumMaxInput {
		return req, false
	}
	fields := map[string]*string{
		"action": &req.Action, "api_key": &req.APIKey, "installation_uuid": &req.Installation,
		"user_country_code": &req.UserCountry, "server_country_code": &req.Location,
		"target_uuid": &req.Target, "version": &req.Version, "gateway_key": &req.GatewayKey,
		"subscription_status": &req.SubscriptionStatus, "gateway_state": &req.GatewayState,
		"service_protocol": &req.Protocol,
	}
	input := premiumObject(raw)
	for name, value := range input {
		if name == "is_connect_event" {
			if string(value) != "true" && string(value) != "false" {
				return req, false
			}
			req.IsConnectEvent = string(value) == "true"
			continue
		}
		if name == "local_proxy_port" {
			if json.Unmarshal(value, &req.LocalProxyPort) != nil || req.LocalProxyPort == 0 {
				return req, false
			}
			continue
		}
		field := fields[name]
		if field == nil || value[0] != '"' || json.Unmarshal(value, field) != nil {
			return req, false
		}
		if name == "service_protocol" && req.Protocol != "awg" && req.Protocol != "vless" {
			return req, false
		}
		clear(value)
	}
	if len(req.GatewayState) > base64.StdEncoding.EncodedLen(premiumStateLimit) || !premiumUUID(req.Installation) || !premiumVersion.MatchString(req.Version) ||
		(req.Action != "account" && req.SubscriptionStatus != "") ||
		(req.Action != "revoke" && req.Target != "") ||
		(req.Action != "config" && (req.Protocol != "" || input["is_connect_event"] != nil)) {
		return req, false
	}
	if req.Action == "catalog" {
		return req, req.APIKey == "" && req.UserCountry == "" && req.Location == ""
	}
	if len(req.APIKey) > 4096 || !premiumAPIKey.MatchString(req.APIKey) || strings.Contains(req.APIKey, "://") ||
		(req.UserCountry != "" && !premiumCountry.MatchString(req.UserCountry)) {
		return req, false
	}
	switch req.Action {
	case "account":
		// Renewal hint only. The gateway determines validity and available slots.
		switch req.SubscriptionStatus {
		case "":
			req.SubscriptionStatus = "active"
		case "active", "expired", "expire_soon":
		default:
			return req, false
		}
		// A saved key may include a default server. Account lookups never send it.
		return req, req.Location == "" || premiumCountry.MatchString(req.Location)
	case "revoke":
		if !premiumUUID(req.Target) {
			return req, false
		}
		fallthrough
	case "config", "revoke_native_config":
		return req, premiumLocation.MatchString(req.Location)
	default:
		return req, false
	}
}

func premiumRequest(in io.Reader, transport http.RoundTripper) premiumReply {
	req, ok := readPremiumInput(in)
	if !ok {
		return premiumReply{Error: "premium_input"}
	}
	key := []byte(req.GatewayKey)
	if !premiumPublicKey(key) {
		return premiumReply{Error: "premium_gateway_key"}
	}
	// An explicitly configured proxy is the user's route. Never fall back
	// outside that proxy. Without one, use the provider's own SDK discovery.
	base := premiumBase
	var state string
	if transport == nil {
		if req.LocalProxyPort != 0 {
			transport = premiumTransport(req.LocalProxyPort)
		} else {
			transport = premiumInternetTransport()
			route, failure := discoverPremium(req, transport, premiumPrimaryStores, premiumFallbackStores)
			if failure != "" {
				return premiumReply{Error: failure}
			}
			base, state = route.Base, route.State
			if req.Action == "catalog" {
				summary, _ := json.Marshal(map[string]int{"services_count": route.Count})
				return premiumReply{Data: summary, GatewayState: state}
			}
		}
	}
	reply := postPremium(req, transport, base)
	if reply.Error == "" {
		reply.GatewayState = state
	}
	return reply
}

// Discovery and authenticated calls share the native target identity.
// The Android PIE is compiled with GOOS=android. No values from a subscription
// or a profile can override the platform or the client name.
func (req premiumInput) clientMetadata() map[string]any {
	payload := map[string]any{
		"cli_name": premiumClientName, "app_version": req.Version, "os_version": runtime.GOOS, "app_language": "ru",
		"installation_uuid": req.Installation,
	}
	if runtime.GOOS == "windows" {
		payload["distribution"] = "github"
	}
	return payload
}

func postPremium(req premiumInput, transport http.RoundTripper, base string) premiumReply {
	key := []byte(req.GatewayKey)
	payload := req.clientMetadata()
	if req.Action != "catalog" {
		payload["service_type"] = premiumService
		payload["auth_data"] = map[string]string{"api_key": req.APIKey}
		if req.UserCountry != "" {
			payload["user_country_code"] = req.UserCountry
		}
	}
	var endpoint string
	var private [32]byte
	var vlessID string
	switch req.Action {
	case "catalog":
		endpoint = "v1/services"
	case "account":
		endpoint = "v1/account_info"
		payload["cli_version"] = req.Version
		payload["subscription_status"] = req.SubscriptionStatus
	case "config":
		endpoint = "v1/config"
		payload["app_version"] = premiumAdapterVersion
		// Refresh and test grants are not connection events.
		if req.IsConnectEvent {
			payload["is_connect_event"] = true
		}
		switch req.Protocol {
		case "vless":
			// Amnezia registers the Xray UUID in public_key. There is no
			// WireGuard key pair or private-key substitution for this grant.
			id, err := uuid.NewRandom()
			if err != nil {
				return premiumReply{Error: "premium_rejected"}
			}
			vlessID = id.String()
			payload["public_key"] = vlessID
			payload["service_protocol"] = "vless"
		case "", "awg":
			if _, err := rand.Read(private[:]); err != nil {
				return premiumReply{Error: "premium_rejected"}
			}
			defer clear(private[:])
			// WireGuard stores the clamped X25519 scalar.
			private[0] &= 248
			private[31] &= 127
			private[31] |= 64
			device, err := ecdh.X25519().NewPrivateKey(private[:])
			if err != nil {
				return premiumReply{Error: "premium_rejected"}
			}
			payload["public_key"] = base64.StdEncoding.EncodeToString(device.PublicKey().Bytes())
			payload["service_protocol"] = "awg"
		default:
			return premiumReply{Error: "premium_input"}
		}
		payload["server_country_code"] = req.Location
	case "revoke":
		endpoint = "v1/revoke_config"
		payload["installation_uuid"] = req.Target
		payload["server_country_code"] = req.Location
	case "revoke_native_config":
		// Files are identified by their country, not a remote device UUID.
		endpoint = "v1/revoke_native_config"
		payload["service_protocol"] = "awg"
		payload["server_country_code"] = req.Location
	default:
		return premiumReply{Error: "premium_input"}
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return premiumReply{Error: "premium_input"}
	}
	defer clear(body)
	ctx, cancel := context.WithTimeout(context.Background(), premiumTimeout)
	defer cancel()
	direct := &premiumDirect{url: base + endpoint, transport: transport, version: req.Version}
	client := gateway.New(gateway.Config{
		GatewayEndpoint: base, PublicKeyPEM: key,
		RequestTimeout: premiumTimeout, HTTPClient: direct,
		// Exactly one authenticated POST to the selected API route.
	})
	res, err := client.Post(ctx, endpoint, body, gateway.PostOptions{
		ServiceType: premiumService, UserCountryCode: req.UserCountry,
	})
	if err != nil {
		return premiumReply{Error: premiumTransportError(err, direct.invalid)}
	}
	if failure := premiumFailure(req.Action, direct.status, res.Body); failure != "" {
		// The provider treats a previously revoked record as success. Only
		// accept an explicit API status, never a missing HTTP endpoint.
		if (req.Action == "revoke" || req.Action == "revoke_native_config") &&
			failure == "premium_not_found" && (direct.status == http.StatusOK || direct.status == http.StatusNotFound) &&
			string(premiumObject(res.Body)["http_status"]) == "404" {
			return premiumReply{Data: json.RawMessage(`{"already_revoked":true}`)}
		}
		return premiumReply{Error: failure}
	}
	if req.Action == "catalog" {
		// A diagnostic reports only the number of services, never their details.
		count := catalogCount(res.Body)
		if direct.status != http.StatusOK || count == 0 {
			return premiumReply{Error: "premium_response"}
		}
		summary, _ := json.Marshal(map[string]int{"services_count": count})
		return premiumReply{Data: summary}
	}
	reply := premiumReply{Data: res.Body}
	if vlessID != "" {
		reply.PrivateKey = vlessID
	} else if req.Action == "config" {
		reply.PrivateKey = base64.StdEncoding.EncodeToString(private[:])
	}
	return reply
}

// Use RoundTrip directly so redirects can never replay the encrypted POST.
// Bound the ciphertext before the SDK reads or decrypts it.
type premiumDirect struct {
	version       string
	url           string
	transport     http.RoundTripper
	sent, invalid bool
	status        int
}

func (d *premiumDirect) Do(r *http.Request) (*http.Response, error) {
	if d.sent || r.Method != http.MethodPost || r.URL.String() != d.url || r.Host != r.URL.Host {
		d.invalid = true
		return nil, errors.New("unexpected gateway request")
	}
	d.sent = true
	return d.roundTrip(r)
}
func (d *premiumDirect) roundTrip(r *http.Request) (*http.Response, error) {
	r.Header.Set("User-Agent", premiumClientName+"/"+d.version)
	res, err := d.transport.RoundTrip(r)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	d.status = res.StatusCode
	if d.status < 200 || (d.status >= 300 && d.status < 400) || res.ContentLength > premiumMaxResponse {
		d.invalid = true
		return nil, errors.New("invalid gateway response")
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, premiumMaxResponse+1))
	if err != nil {
		return nil, err
	}
	if len(body) > premiumMaxResponse {
		d.invalid = true
		return nil, errors.New("gateway response too large")
	}
	res.Body = io.NopCloser(bytes.NewReader(body))
	return res, nil
}

func premiumFailure(action string, status int, body []byte) string {
	doc := premiumObject(body)
	if doc == nil {
		return "premium_response"
	}
	if raw, ok := doc["http_status"]; ok {
		var apiStatus int
		if json.Unmarshal(raw, &apiStatus) != nil || apiStatus < 200 || apiStatus > 599 {
			return "premium_response"
		}
		if apiStatus >= 300 {
			status = apiStatus
		}
	}
	var message string
	_ = json.Unmarshal(doc["message"], &message)
	message = strings.TrimSpace(message)
	switch status {
	case 401, 403:
		return "premium_auth"
	case 402:
		lower := strings.ToLower(message)
		if doc["captcha_id"] != nil || doc["captcha_image"] != nil || strings.Contains(lower, "captcha") || strings.Contains(lower, "rate_limit_exceeded") {
			return "premium_verification"
		}
		return "premium_expired"
	case 404:
		return "premium_not_found"
	case 408:
		return "premium_timeout"
	case 409:
		return "premium_limit"
	case 422:
		if message == "Failed to retrieve subscription information. Is it activated?" {
			return "premium_expired"
		}
	case 428:
		return "premium_verification"
	case 429:
		return "premium_rate_limit"
	case 501:
		return "premium_update"
	}
	if status < 200 || status >= 300 || doc["error"] != nil || doc["captcha_id"] != nil || doc["captcha_image"] != nil {
		return "premium_rejected"
	}
	switch action {
	case "account":
		// Older responses omit the country list. The native caller validates
		// typed counts, devices and countries before publishing account state.
		for _, field := range []string{"available_countries", "issued_configs", "active_device_count", "max_device_count"} {
			if string(doc[field]) == "null" {
				delete(doc, field)
			}
		}
		countries, devices := doc["available_countries"], doc["issued_configs"]
		if (countries != nil && countries[0] != '[') || (devices != nil && devices[0] != '[') ||
			(countries == nil && devices == nil && doc["active_device_count"] == nil && doc["max_device_count"] == nil) {
			return "premium_response"
		}
	case "config":
		var config string
		if json.Unmarshal(doc["config"], &config) != nil || strings.TrimSpace(config) == "" {
			return "premium_response"
		}
	}
	return ""
}
