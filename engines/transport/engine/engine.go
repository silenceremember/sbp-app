package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/kulikov0/headless-client/webrtc"
	"whitelist-bypass/relay/common"
	"whitelist-bypass/relay/pion"
	joiner "whitelist-bypass/relay/pion/headless-joiner-common"
	"whitelist-bypass/relay/tunnel"
	"whitelist-bypass/relay/tunnel/rtc"
)

type Config struct {
	BootstrapDNS    string             `json:"bootstrap_dns"`
	Bootstrap       Bootstrap          `json:"bootstrap,omitzero"`
	BeforeConnect   func(string) error `json:"-"`
	TransportRoutes bool               `json:"transport_routes"`
	AWGUpstream     *AWGUpstream       `json:"awg_upstream,omitempty"`
	Provider        string             `json:"provider"`
	Params          json.RawMessage    `json:"params"`
	Port            int                `json:"port"`
	Username        string             `json:"username"`
	Password        string             `json:"password"`
	Cache           map[string]string  `json:"cache"`
}

type Snapshot struct {
	State      string            `json:"state"`
	ErrorCode  string            `json:"error_code,omitempty"`
	CaptchaURL string            `json:"captcha_url,omitempty"`
	Cache      map[string]string `json:"cache,omitempty"`
	Metrics    map[string]uint64 `json:"metrics,omitempty"`
}

type provider interface {
	RunWithParams(string)
	Close()
}

// Telemost also reports errors from WebRTC callbacks and media setup while
// RunWithParams is still handling its own retry loop. Treat them as a loss of
// connectivity. Only bounded stage counters are exposed to the parent.
type telemostStatus struct{ *Session }

func (s telemostStatus) EmitStatusError(message string) {
	// No callback or response text, URLs, or participant IDs leave the engine.
	switch {
	case strings.HasPrefix(message, "get connection: status 502:"), strings.HasPrefix(message, "get connection: status 503:"), strings.HasPrefix(message, "get connection: status 504:"):
		s.count("room_unavailable")
	case strings.HasPrefix(message, "get connection: status "), strings.HasPrefix(message, "waiting room check-access: status "):
		s.count("room_rejected")
	case strings.Contains(message, "DNS lookup failed"), message == "DNS resolve failed":
		s.count("room_dns_failed")
	case strings.HasPrefix(message, "get connection: ") && (strings.HasSuffix(message, "timeout") ||
		strings.HasSuffix(message, "EOF") || strings.Contains(message, "context deadline exceeded") || strings.Contains(message, "Client.Timeout exceeded")):
		s.count("room_network_failed")
	case message == "ws connect failed":
		s.count("room_signal_failed")
	case message == "subscriber connection failed", message == "publisher connection failed":
		s.count("room_media_failed")
	default:
		s.count("room_error")
	}
	s.EmitStatus(common.StatusTunnelLost)
}

// Telemost reads tracks concurrently into one receiver. KCP unlocks after
// decoding a batch, before the bridge has delivered all of its messages.
// Serialize input through delivery per joiner so a later close cannot pass
// a pending TCP write. Packet reads and unrelated sessions stay independent.
func telemostTrackReader(read joiner.ReadTrackFunc) joiner.ReadTrackFunc {
	var delivery sync.Mutex
	return func(track *webrtc.TrackRemote, handler func([]byte), logFn func(string, ...any), prefix string) {
		read(track, func(frame []byte) {
			delivery.Lock()
			defer delivery.Unlock()
			handler(frame)
		}, logFn, prefix)
	}
}

type Session struct {
	metricsMu    sync.Mutex
	metrics      map[string]uint64
	routesMu     sync.Mutex
	routes       map[string]bool
	localIP      string
	mu           sync.Mutex
	ctx          context.Context
	cancel       context.CancelFunc
	config       Config
	provider     provider
	bridge       *tunnel.RelayBridge
	state        string
	errorCode    string
	captchaURL   string
	cache        map[string]string
	stopped      bool
	done         chan struct{}
	listenerDone chan struct{}
}

type Runtime interface {
	Snapshot() Snapshot
	Stop(time.Duration) bool
}

// Validate checks provider input without starting listeners or joining a room.
func Validate(config Config) error {
	var params map[string]any
	if len(config.Params) > 64*1024 || json.Unmarshal(config.Params, &params) != nil || params == nil {
		return errors.New("invalid provider configuration")
	}
	if config.Provider == "amneziawg" {
		_, err := parseAWGParams(config, params)
		return err
	}
	switch config.Provider {
	case "telemost", "vk", "dion", "bitrix", "blink":
	default:
		return errors.New("unsupported provider")
	}
	for key := range params {
		switch key {
		case "joinLink", "roomId", "displayName", "tunnelMode", "vp8Fps", "vp8Batch", "reliable", "dualTrack":
		default:
			return errors.New("unsupported provider parameter")
		}
	}
	link, _ := params["joinLink"].(string)
	parsed, err := url.Parse(link)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil {
		return errors.New("invalid join link")
	}
	return nil
}

func New(config Config) (Runtime, error) {
	if config.Port < 1024 || config.Port > 65535 || len(config.Username) < 16 || len(config.Password) < 32 {
		return nil, errors.New("invalid local proxy configuration")
	}
	var params map[string]any
	if len(config.Params) > 64*1024 || json.Unmarshal(config.Params, &params) != nil || params == nil {
		return nil, errors.New("invalid provider configuration")
	}
	if config.Provider == "amneziawg" {
		return newAWG(config, params)
	}
	for key := range params {
		switch key {
		case "joinLink", "roomId", "displayName", "tunnelMode", "vp8Fps", "vp8Batch", "reliable", "dualTrack":
		default:
			return nil, errors.New("unsupported provider parameter")
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Session{ctx: ctx, cancel: cancel, config: config, state: "starting", routes: map[string]bool{}, cache: map[string]string{}, done: make(chan struct{})}
	if socket, err := net.Dial("udp4", "1.1.1.1:53"); err == nil {
		s.localIP = socket.LocalAddr().(*net.UDPAddr).IP.String()
		_ = socket.Close()
	}
	for key, value := range config.Cache {
		s.cache[key] = value
	}
	logFn := s.recordEvent
	switch config.Provider {
	case "telemost":
		p := joiner.NewTelemostHeadlessJoiner(logFn, s.resolve, telemostStatus{s}, s, pion.AddTunnelTracks, telemostTrackReader(pion.ReadTrack))
		p.OnConnected = s.connected
		s.provider = p
	case "vk":
		p := joiner.NewVKHeadlessJoiner(logFn, s.resolve, s, s, pion.AddTunnelTracks, pion.ReadTrack)
		p.OnConnected = s.connected
		s.provider = p
	case "dion":
		p := joiner.NewDionHeadlessJoiner(logFn, s.resolve, s, s)
		p.OnConnected = s.connected
		s.provider = p
	case "bitrix":
		p := joiner.NewBitrixHeadlessJoiner(logFn, s.resolve, s, s)
		p.OnConnected = s.connected
		s.provider = p
	case "blink":
		p := joiner.NewBlinkHeadlessJoiner(logFn, s.resolve, s, s)
		p.OnConnected = s.connected
		s.provider = p
	default:
		cancel()
		return nil, errors.New("unsupported provider")
	}
	go func() {
		defer close(s.done)
		if config.Provider == "vk" {
			link, _ := params["joinLink"].(string)
			name, _ := params["displayName"].(string)
			auth, err := joiner.RunVKAuth(link, name, logFn, s.EmitStatus, s, s.resolve)
			if err != nil {
				s.EmitStatusError("")
				return
			}
			var authenticated map[string]any
			if json.Unmarshal([]byte(auth), &authenticated) != nil {
				s.EmitStatusError("")
				return
			}
			for _, key := range []string{"tunnelMode", "vp8Fps", "vp8Batch", "dualTrack", "reliable"} {
				if value, ok := params[key]; ok {
					authenticated[key] = value
				}
			}
			config.Params, _ = json.Marshal(authenticated)
		}
		if s.ctx.Err() != nil {
			return
		}
		s.runProvider(string(config.Params))
	}()
	return s, nil
}

func (s *Session) runProvider(params string) {
	s.provider.RunWithParams(params)
	// Both providers retry inside RunWithParams. Bitrix can also return
	// silently after the meeting ends. Keep the first explicit failure.
	switch s.config.Provider {
	case "telemost":
		s.fail("")
	case "bitrix":
		s.fail("bitrix_call_ended")
	}
}

func (s *Session) resolve(host string) (string, error) {
	s.count("dns_started")
	addresses, err := s.providerIPs(host)
	if err != nil || len(addresses) == 0 {
		s.count("dns_failed")
		return "", errors.New("provider DNS lookup failed")
	}
	s.count("dns_ready")
	if err := s.protectAddress(addresses[0].String()); err != nil {
		return "", err
	}
	return addresses[0].String(), nil
}

// An unanswered bootstrap query must not outlive the room's HTTP timeout.
// Retry a lost datagram over TCP on the same configured resolver. Never
// consult a different DNS service or retry an authoritative negative answer.
func (s *Session) providerIPs(host string) ([]net.IP, error) {
	if resolver := s.config.Bootstrap.Resolver; resolver != nil {
		// The authenticated service handles UDP and TCP retries upstream.
		ctx, cancel := context.WithTimeout(s.ctx, bootstrapTimeout)
		defer cancel()
		return resolver.LookupIP(ctx, "ip4", host)
	}
	ip := net.ParseIP(s.config.BootstrapDNS)
	if ip == nil || net.ParseIP(host) != nil {
		return net.DefaultResolver.LookupIP(s.ctx, "ip4", host)
	}
	addr := net.JoinHostPort(ip.String(), "53")
	return lookupBootstrap(s.ctx, host, addr, 2*time.Second, func() { s.count("dns_tcp") })
}

func lookupBootstrap(ctx context.Context, host, addr string, timeout time.Duration, retry func()) ([]net.IP, error) {
	query := func(tcp bool) ([]net.IP, error) {
		attempt, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		resolver := net.Resolver{PreferGo: true, Dial: func(c context.Context, network, _ string) (net.Conn, error) {
			if tcp {
				network = "tcp"
			}
			return (&net.Dialer{}).DialContext(c, network, addr)
		}}
		return resolver.LookupIP(attempt, "ip4", host)
	}
	addrs, err := query(false)
	var dns *net.DNSError
	if err == nil || ctx.Err() != nil || (errors.As(err, &dns) && dns.IsNotFound) {
		return addrs, err
	}
	retry()
	return query(true)
}

func (s *Session) connected(data tunnel.DataTunnel) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped || s.state == "failed" {
		return
	}
	s.errorCode = ""
	if s.bridge != nil {
		s.bridge.SwapTunnel(data)
		s.state = "connected"
		return
	}
	readBuffer := common.VP8BufSize
	switch data.(type) {
	case *rtc.DCTunnel, *rtc.MultiTrackKCPTunnel:
		readBuffer = common.DCBufSize
	}
	bridge := tunnel.NewRelayBridgeWithAuth(data, "joiner", readBuffer, s.recordEvent, s.config.Username, s.config.Password)
	if acknowledging, ok := s.provider.(interface{ MarkConfigAcked() }); ok {
		bridge.SetOnConfigAck(acknowledging.MarkConfigAcked)
	}
	bridge.SetPersistentListener(true)
	bridge.MarkReady()
	s.bridge = bridge
	s.listenerDone = make(chan struct{})
	s.state = "connected"
	go func() {
		defer close(s.listenerDone)
		if bridge.ListenSOCKS(fmt.Sprintf("127.0.0.1:%d", s.config.Port)) != nil {
			s.EmitStatusError("")
		}
	}()
}

func (s *Session) EmitStatus(status string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped || s.state == "failed" {
		return
	}
	if status == common.StatusTunnelLost || status == common.StatusReconnecting {
		// Only connected() can confirm that a replacement tunnel is usable.
		s.state = "reconnecting"
		return
	}
	if strings.HasPrefix(status, "CAPTCHA:") {
		value := strings.TrimPrefix(status, "CAPTCHA:")
		address, err := url.Parse(value)
		if err == nil && address.Scheme == "http" && address.Hostname() == "127.0.0.1" && address.User == nil {
			s.captchaURL = value
			s.state = "captcha"
		}
	}
}

func (s *Session) EmitStatusError(message string) {
	// Never retain raw provider errors. They may include room identifiers,
	// credentials, server responses or the full signaling URL.
	code := ""
	if s.config.Provider == "bitrix" {
		code = bitrixErrorCode(message)
	}
	s.fail(code)
}

func (s *Session) fail(code string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped || s.state == "failed" {
		return
	}
	s.state, s.errorCode = "failed", code
}

func bitrixErrorCode(message string) string {
	// Ignore body snippets; classify the error, not arbitrary response text.
	reason, _, _ := strings.Cut(strings.ToLower(message), ", body ")
	switch {
	case strings.Contains(reason, "tryjoincall: no active call"):
		return "bitrix_call_inactive"
	case strings.HasPrefix(reason, "bad join link"):
		return "bitrix_invalid_link"
	case strings.Contains(reason, "timeout"), strings.Contains(reason, "timed out"),
		strings.Contains(reason, "deadline exceeded"), strings.Contains(reason, "join did not arrive"):
		return "bitrix_network_timeout"
	case strings.HasPrefix(reason, "signal connect:"), strings.HasPrefix(reason, "signal closed"):
		return "bitrix_signal_failed"
	case strings.HasPrefix(reason, "media session:"), strings.HasPrefix(reason, "media start:"):
		return "bitrix_media_failed"
	case strings.HasPrefix(reason, "join as guest:") && (strings.HasSuffix(reason, ": eof") ||
		strings.Contains(reason, "unexpected eof") || strings.Contains(reason, "server closed idle connection") ||
		strings.Contains(reason, "status 502") || strings.Contains(reason, "status 503") ||
		strings.Contains(reason, "status 504")):
		return "bitrix_network_failed"
	case strings.Contains(reason, "dial tcp"), strings.Contains(reason, "dns lookup failed"),
		strings.Contains(reason, "no such host"), strings.Contains(reason, "network is unreachable"),
		strings.Contains(reason, "connection reset"), strings.Contains(reason, "connection refused"),
		strings.Contains(reason, "tls:"), strings.Contains(reason, "x509:"):
		return "bitrix_network_failed"
	case strings.HasPrefix(reason, "join as guest: slb join:"):
		return "bitrix_room_assignment_failed"
	case strings.HasPrefix(reason, "join as guest: conference params not found"),
		strings.HasPrefix(reason, "join as guest: fetch conference page:"):
		return "bitrix_conference_unavailable"
	case strings.HasPrefix(reason, "join as guest:"):
		return "bitrix_guest_failed"
	default:
		return ""
	}
}

func (s *Session) Save(key, value string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.stopped && len(key) <= 256 && len(value) <= 64*1024 {
		s.cache[key] = value
	}
}

func (s *Session) Load(key string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cache[key]
}

func (s *Session) Snapshot() Snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	cache := make(map[string]string, len(s.cache))
	for key, value := range s.cache {
		cache[key] = value
	}
	s.metricsMu.Lock()
	metrics := make(map[string]uint64, len(s.metrics))
	for key, value := range s.metrics {
		metrics[key] = value
	}
	s.metricsMu.Unlock()
	return Snapshot{State: s.state, ErrorCode: s.errorCode, CaptchaURL: s.captchaURL, Cache: cache, Metrics: metrics}
}

// Classify format strings only: never retain rendered provider logs, addresses or tokens.
func (s *Session) recordEvent(format string, _ ...any) {
	key := ""
	switch {
	case strings.HasPrefix(format, "telemost-joiner: getting connection"):
		key = "room_request"
	case strings.HasPrefix(format, "telemost-joiner: in waiting room"):
		key = "room_waiting"
	case strings.HasPrefix(format, "telemost-joiner: peer_id="):
		key = "room_assigned"
	case format == "telemost-joiner: ws connected":
		key = "room_signal_ready"
	case strings.HasPrefix(format, "telemost-joiner: sub remote track:"):
		key = "room_track"
	case strings.Contains(format, "TIMEOUT"):
		key = "connect_timeout"
	case strings.Contains(format, "SOCKS CONNECTED"):
		key = "connect_ok"
	case strings.Contains(format, "SOCKS CONNECT") && strings.Contains(format, "failed"):
		key = "connect_failed"
	case strings.Contains(format, "closeAll"):
		key = "tunnel_reset"
	case strings.Contains(format, "unknown conn"):
		key = "unknown_stream"
	case strings.Contains(format, "reconnect"):
		key = "reconnect_event"
	case strings.Contains(format, "ERROR"):
		key = "provider_error"
	case strings.Contains(format, "write to socks"):
		key = "local_write_error"
	case strings.Contains(format, "kcp reliability active"):
		key = "reliable_transport"
	}
	if key == "" {
		return
	}
	s.count(key)
}

func (s *Session) count(key string) {
	s.metricsMu.Lock()
	defer s.metricsMu.Unlock()
	if s.metrics == nil {
		s.metrics = make(map[string]uint64)
	}
	s.metrics[key]++
}

func (s *Session) Stop(timeout time.Duration) bool {
	s.mu.Lock()
	first := !s.stopped
	s.stopped = true
	s.state = "stopping"
	bridge, listenerDone := s.bridge, s.listenerDone
	s.mu.Unlock()
	if first {
		s.cancel()
		if s.config.Provider == "vk" {
			joiner.StopCaptchaProxy()
		}
		s.provider.Close()
		if bridge != nil {
			bridge.Close()
		}
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for _, done := range []chan struct{}{s.done, listenerDone} {
		if done == nil {
			continue
		}
		select {
		case <-done:
		case <-timer.C:
			return false
		}
	}
	s.mu.Lock()
	s.state, s.errorCode, s.captchaURL = "stopped", "", ""
	s.mu.Unlock()
	return true
}
