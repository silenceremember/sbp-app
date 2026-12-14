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

	"whitelist-bypass/relay/common"
	"whitelist-bypass/relay/pion"
	joiner "whitelist-bypass/relay/pion/headless-joiner-common"
	"whitelist-bypass/relay/tunnel"
	"whitelist-bypass/relay/tunnel/rtc"
)

type Config struct {
	BootstrapDNS    string             `json:"bootstrap_dns"`
	BeforeConnect   func(string) error `json:"-"`
	TransportRoutes bool               `json:"transport_routes"`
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
		raw, _ := params["configuration"].(string)
		_, err := parseAWG(raw)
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
		p := joiner.NewTelemostHeadlessJoiner(logFn, s.resolve, s, s, pion.AddTunnelTracks, pion.ReadTrack)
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
		s.provider.RunWithParams(string(config.Params))
	}()
	return s, nil
}

func (s *Session) resolve(host string) (string, error) {
	addresses, err := net.DefaultResolver.LookupIP(s.ctx, "ip4", host)
	if err != nil || len(addresses) == 0 {
		return "", errors.New("provider DNS lookup failed")
	}
	if err := s.protectAddress(addresses[0].String()); err != nil {
		return "", err
	}
	return addresses[0].String(), nil
}

func (s *Session) connected(data tunnel.DataTunnel) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped {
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
	if s.stopped {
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
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.stopped {
		s.state = "failed"
		// Never pass raw provider errors to the UI. They can contain private room URLs.
		s.errorCode = ""
		if s.config.Provider == "bitrix" && strings.Contains(message, "tryJoinCall: no active call") {
			s.errorCode = "bitrix_call_inactive"
		}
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
	s.state, s.captchaURL = "stopped", ""
	s.mu.Unlock()
	return true
}
