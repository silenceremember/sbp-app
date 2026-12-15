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
	"strconv"
	"strings"
	"testing"
	"time"
)

// Use this test binary in an isolated folder as a fake app, installer and
// updater. Production signing keys and the user's installation are never used.
func TestMain(m *testing.M) {
	if key := os.Getenv("SBP_TEST_UPDATE_KEY"); key != "" {
		switch filepath.Base(os.Args[0]) {
		case "verified-installer.exe":
			if strings.Join(os.Args[1:], " ") != "/S /UPDATE" {
				os.Exit(2)
			}
			if os.WriteFile("installed.ok", []byte("installed"), 0600) != nil {
				os.Exit(3)
			}
			os.Exit(0)
		case "sbp-app.exe":
			_ = os.WriteFile("started.app", []byte("started"), 0600)
			if ack := os.Getenv("SBP_UPDATE_ACK"); ack != "" {
				_ = os.WriteFile(ack, []byte("ready"), 0600)
			}
			os.Exit(0)
		default:
			trustedKey = key
			main()
			os.Exit(0)
		}
	}
	os.Exit(m.Run())
}

func TestInstallOnExitAndRestart(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows updater subprocesses")
	}
	pub, secret, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	next, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"portable-zip", "nsis"} {
		for _, noRestart := range []bool{false, true} {
			t.Run(kind+"/exit="+strconv.FormatBool(noRestart), func(t *testing.T) {
				must := func(err error) {
					t.Helper()
					if err != nil {
						t.Fatal(err)
					}
				}
				dir := t.TempDir()
				app := filepath.Join(dir, "client", "sbp-app.exe")
				must(os.Mkdir(filepath.Dir(app), 0700))
				pkg := filepath.Join(dir, "verified.package")
				target := "windows-x86_64"
				config := filepath.Join(filepath.Dir(app), "sbp-app.json")
				if kind == "portable-zip" {
					target += "-portable"
					must(os.WriteFile(app, []byte("previous"), 0600))
					must(os.WriteFile(config, []byte("my settings"), 0600))
					file, err := os.Create(pkg)
					must(err)
					z := zip.NewWriter(file)
					entry, err := z.CreateHeader(&zip.FileHeader{Name: "sbp-app.exe", Method: zip.Store})
					must(err)
					_, err = entry.Write(next)
					must(err)
					must(z.Close())
					must(file.Close())
				} else {
					must(os.WriteFile(app, next, 0600))
					must(os.WriteFile(pkg, next, 0600))
				}
				hash, size, err := digest(pkg)
				must(err)
				r := release{
					Schema: "sbp.app.release.v1", Version: "1.0.0", Channel: "stable",
					Sequence: 4, Expires: time.Now().Add(time.Hour).Unix(),
					Artifacts: map[string]artifact{
						target: {Filename: "verified.package", Size: size, SHA256: hash, Kind: kind},
					},
				}
				payload, err := json.Marshal(r)
				must(err)
				e, err := json.Marshal(envelope{
					KeyID: "sbp-app-2026", Payload: base64.StdEncoding.EncodeToString(payload),
					Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(secret, payload)),
				})
				must(err)
				manifest := filepath.Join(dir, "release.signed.json")
				must(os.WriteFile(manifest, e, 0600))
				parent := exec.Command(os.Args[0], "-test.run=^$")
				must(parent.Run())
				cmd := exec.Command(os.Args[0], "--manifest", manifest, "--package", pkg,
					"--executable", app, "--parent", strconv.Itoa(parent.Process.Pid),
					"--target", target, "--sequence", "4", "--no-restart="+strconv.FormatBool(noRestart))
				cmd.Dir = dir
				cmd.Env = append(os.Environ(), "SBP_TEST_UPDATE_KEY="+base64.StdEncoding.EncodeToString(pub))
				out, err := cmd.CombinedOutput()
				if err != nil {
					t.Fatalf("helper failed: %v %s", err, out)
				}
				if kind == "portable-zip" {
					settings, err := os.ReadFile(config)
					must(err)
					files, err := os.ReadDir(filepath.Dir(app))
					must(err)
					if len(files) != 2 || string(settings) != "my settings" {
						t.Fatal("portable files changed")
					}
					if noRestart {
						previous, err := os.ReadFile(filepath.Join(dir, "previous-portable.exe"))
						must(err)
						if string(previous) != "previous" {
							t.Fatal("missing recovery launcher")
						}
					}
				} else {
					_, err = os.Stat(filepath.Join(dir, "installed.ok"))
					must(err)
				}
				_, err = os.Stat(filepath.Join(dir, "started.app"))
				if noRestart {
					if !os.IsNotExist(err) {
						t.Fatal("application restarted on exit")
					}
					result, err := os.ReadFile(filepath.Join(dir, "update-result.json"))
					must(err)
					var pending map[string]string
					must(json.Unmarshal(result, &pending))
					if pending["pending_version"] != r.Version {
						t.Fatal("missing startup receipt")
					}
					if kind == "portable-zip" {
						current, _, err := digest(app)
						must(err)
						if pending["launcher_sha256"] != current {
							t.Fatal("incorrect installed launcher digest")
						}
					}
				} else {
					// The installed app is started asynchronously after NSIS exits.
					for deadline := time.Now().Add(3 * time.Second); os.IsNotExist(err) && time.Now().Before(deadline); {
						time.Sleep(20 * time.Millisecond)
						_, err = os.Stat(filepath.Join(dir, "started.app"))
					}
					must(err)
				}
			})
		}
	}
}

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
