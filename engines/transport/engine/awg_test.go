package engine

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"
)

func testAWGConfig() string {
	key := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("a", 32)))
	return "[Interface]\nPrivateKey = " + key + "\nAddress = 10.10.10.2/32\nDNS = 1.1.1.1\nJc = 3\n[Peer]\nPublicKey = " + key + "\nAllowedIPs = 0.0.0.0/0\nEndpoint = 127.0.0.1:9\n"
}

func TestAWGRejectsHooksAndInvalidKeys(t *testing.T) {
	for _, raw := range []string{
		strings.Replace(testAWGConfig(), "Jc = 3", "PostUp = command", 1),
		strings.Replace(testAWGConfig(), "Address = 10.10.10.2/32", "Address = invalid", 1),
		testAWGConfig() + "[Peer]\nPublicKey = invalid\n",
	} {
		if _, err := parseAWG(raw); err == nil {
			t.Fatal("accepted an unsafe or malformed configuration")
		}
	}
}

func TestAWGConvertsVersionThreeParameters(t *testing.T) {
	key := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("b", 32)))
	raw := strings.Replace(testAWGConfig(), "Jc = 3", "Jc = 3\nHeaderProtectionKey = "+key+"\nRandomTrailers = off\nDisableCookies = on", 1)
	c, err := parseAWG(raw)
	if err != nil || !strings.Contains(c.uapi, "header_protection_key="+strings.Repeat("62", 32)) || !strings.Contains(c.uapi, "random_trailers=false") || !strings.Contains(c.uapi, "disable_cookies=true") {
		t.Fatal("version-three parameters were not converted to UAPI")
	}
}

func TestAWGHandshakeReader(t *testing.T) {
	for _, tc := range []struct {
		value       string
		seen, ready bool
	}{
		{"0", true, false},
		{"1780000000", true, true},
		{"unknown", false, false},
	} {
		var h handshakeReader
		buf := []byte("private_key=private\nlast_handshake_time_sec=" + tc.value + "\nlast_handshake_time_nsec=11\nrx_bytes=942\n")
		if n, err := h.Write(buf); err != nil || n != len(buf) || h.seen != tc.seen || h.ready != tc.ready {
			t.Fatal("invalid handshake indication")
		}
	}
}

func TestAWGRequiresProxyAuthenticationAndReleasesPort(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	listener.Close()
	params, _ := json.Marshal(map[string]string{"configuration": testAWGConfig()})
	session, err := New(Config{Provider: "amneziawg", Port: port, Username: strings.Repeat("u", 16), Password: strings.Repeat("p", 32), Params: params})
	if err != nil {
		t.Fatal(err)
	}
	defer session.Stop(time.Second)
	if metrics := session.Snapshot().Metrics; len(metrics) != 3 || metrics["awg_handshake"] != 0 {
		t.Fatal("opening SOCKS must not imply a VPN handshake")
	}
	address := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	client, err := net.DialTimeout("tcp4", address, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	client.SetDeadline(time.Now().Add(time.Second))
	client.Write([]byte{5, 1, 0})
	answer := make([]byte, 2)
	if _, err := io.ReadFull(client, answer); err != nil || answer[0] != 5 || answer[1] != 255 {
		t.Fatal("unauthenticated SOCKS request was not rejected")
	}
	client.Close()
	if !session.Stop(time.Second) {
		t.Fatal("proxy did not stop")
	}
	listener, err = net.Listen("tcp4", address)
	if err != nil {
		t.Fatal("proxy retained its listener")
	}
	listener.Close()
}
