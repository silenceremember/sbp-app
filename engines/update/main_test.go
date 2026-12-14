package main

import (
	"archive/zip"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestParentAlreadyExited(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows OpenProcess semantics")
	}
	if err := waitForParent(0); err == nil {
		t.Fatal("accepted invalid parent PID")
	}
	cmd := exec.Command(os.Args[0], "-test.run=^$")
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	if err := waitForParent(cmd.Process.Pid); err != nil {
		t.Fatalf("the app already exited before package verification finished: %v", err)
	}
}

func TestSignedReleaseChannels(t *testing.T) {
	pub, secret, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	old := trustedKey
	t.Cleanup(func() { trustedKey = old })
	trustedKey = base64.StdEncoding.EncodeToString(pub)
	const target = "windows-x86_64-portable"
	for _, tc := range []struct {
		channel, version string
		valid            bool
	}{
		{"stable", "0.3.0", true},
		{"stable", "1.0.0+build.8", true},
		{"beta", "0.3.0-beta.4", true},
		{"beta", "12.34.56-beta.102", true},
		{"beta", "0.3.0", false},
		{"stable", "0.3.0-beta.4", false},
		{"beta", "0.3.0-rc.4", false},
		{"beta", "0.3.0-beta.04", false},
		{"beta", "0.3.0-beta.", false},
		{"beta", "0.3.0-beta.4.1", false},
		{"beta", "0.3.0-beta.4+dev", false},
		{"beta", "0.03.0-beta.4", false},
		{"preview", "0.3.0-beta.4", false},
		{"stable", "", false},
	} {
		t.Run(tc.channel+"/"+tc.version, func(t *testing.T) {
			r := release{
				Schema: "sbp.app.release.v1", Version: tc.version, Channel: tc.channel,
				Sequence: 4, Expires: time.Now().Add(time.Hour).Unix(),
				Artifacts: map[string]artifact{
					target: {Filename: "app.zip", Size: 1, SHA256: strings.Repeat("a", 64), Kind: "portable-zip"},
				},
			}
			payload, err := json.Marshal(r)
			if err != nil {
				t.Fatal(err)
			}
			sig := ed25519.Sign(secret, payload)
			encode := func() []byte {
				data, err := json.Marshal(envelope{
					KeyID: "sbp-app-2026", Payload: base64.StdEncoding.EncodeToString(payload),
					Signature: base64.StdEncoding.EncodeToString(sig),
				})
				if err != nil {
					t.Fatal(err)
				}
				return data
			}
			if _, _, err = verify(encode(), target); (err == nil) != tc.valid {
				t.Fatalf("want valid=%v, got %v", tc.valid, err)
			}
			sig[0] ^= 1
			if _, _, err = verify(encode(), target); err == nil {
				t.Fatal("accepted invalid signature")
			}
		})
	}
}

func TestArchiveCannotOverwriteSettingsOrEscapeRoot(t *testing.T) {
	for _, name := range []string{"../outside.exe", "C:/outside.exe", "engines/../../settings.bin", "data/settings.bin", "/absolute", "engines\\x.exe"} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			archive := filepath.Join(dir, "test.zip")
			file, _ := os.Create(archive)
			z := zip.NewWriter(file)
			entry, _ := z.Create(name)
			entry.Write([]byte("bad"))
			z.Close()
			file.Close()
			if _, err := extract(archive, filepath.Join(dir, "out"), "sbp-app.exe"); err == nil {
				t.Fatal("unsafe archive accepted")
			}
		})
	}
}
func TestPortableArchiveRequiresApplication(t *testing.T) {
	dir := t.TempDir()
	archive := filepath.Join(dir, "test.zip")
	file, _ := os.Create(archive)
	z := zip.NewWriter(file)
	entry, _ := z.Create("engines/xray.exe")
	entry.Write([]byte("engine"))
	z.Close()
	file.Close()
	if _, err := extract(archive, filepath.Join(dir, "out"), "sbp-app.exe"); err == nil {
		t.Fatal("missing executable accepted")
	}
}

func TestStandaloneUpdatesOnlyReplaceTheLauncher(t *testing.T) {
	for _, extra := range []string{"", "sbp-app.json", "engines/extra.exe", "WebView2Loader.dll", "portable.flag"} {
		dir := t.TempDir()
		archive := filepath.Join(dir, "test.zip")
		file, _ := os.Create(archive)
		z := zip.NewWriter(file)
		entry, _ := z.Create("sbp-app.exe")
		entry.Write([]byte("next"))
		if extra != "" {
			z.Create(extra)
		}
		z.Close()
		file.Close()
		out := filepath.Join(dir, "out")
		files, err := extractPortable(archive, out, filepath.Join(dir, "Custom.exe"), true)
		if extra != "" {
			if err == nil {
				t.Fatalf("accepted extra file %q", extra)
			}
			continue
		}
		data, readErr := os.ReadFile(filepath.Join(out, "Custom.exe"))
		if err != nil || len(files) != 1 || files[0] != "Custom.exe" || readErr != nil || string(data) != "next" {
			t.Fatalf("renamed launcher was not preserved: %v %v %v", files, err, readErr)
		}
	}
}
