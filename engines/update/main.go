package main

import (
	"archive/zip"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// Injected from release/update-key.json by the reproducible build script. Public material only.
var trustedKey string

type envelope struct {
	KeyID     string `json:"key_id"`
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}
type artifact struct {
	Filename string `json:"filename"`
	SHA256   string `json:"sha256"`
	Size     int64  `json:"size"`
	Kind     string `json:"kind"`
}
type release struct {
	Schema    string              `json:"schema"`
	Version   string              `json:"version"`
	Sequence  uint64              `json:"sequence"`
	Channel   string              `json:"channel"`
	Expires   int64               `json:"expires_at"`
	Artifacts map[string]artifact `json:"artifacts"`
}

// Match the client's channel policy even if the helper is invoked directly.
const versionNumber = `(0|[1-9][0-9]*)`
const versionCore = versionNumber + `\.` + versionNumber + `\.` + versionNumber

var stableVersion = regexp.MustCompile(`^` + versionCore + `(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$`)
var betaVersion = regexp.MustCompile(`^` + versionCore + `-beta\.` + versionNumber + `$`)

func validChannelVersion(channel, version string) bool {
	return channel == "stable" && stableVersion.MatchString(version) ||
		channel == "beta" && betaVersion.MatchString(version)
}

func verify(data []byte, target string) (release, artifact, error) {
	var e envelope
	var r release
	var a artifact
	if len(data) > 128*1024 || json.Unmarshal(data, &e) != nil || e.KeyID != "sbp-app-2026" {
		return r, a, errors.New("invalid manifest")
	}
	key, err := base64.StdEncoding.DecodeString(trustedKey)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return r, a, errors.New("invalid trust key")
	}
	payload, err := base64.StdEncoding.DecodeString(e.Payload)
	if err != nil {
		return r, a, err
	}
	signature, err := base64.StdEncoding.DecodeString(e.Signature)
	if err != nil || !ed25519.Verify(key, payload, signature) {
		return r, a, errors.New("invalid signature")
	}
	if json.Unmarshal(payload, &r) != nil || r.Schema != "sbp.app.release.v1" || r.Expires <= time.Now().Unix() || r.Sequence == 0 || !validChannelVersion(r.Channel, r.Version) {
		return r, a, errors.New("expired or invalid release")
	}
	a, ok := r.Artifacts[target]
	if !ok || a.Size < 1 || a.Size > 1024*1024*1024 || len(a.SHA256) != 64 {
		return r, a, errors.New("invalid artifact")
	}
	return r, a, nil
}
func digest(path string) (string, int64, error) {
	f, e := os.Open(path)
	if e != nil {
		return "", 0, e
	}
	defer f.Close()
	h := sha256.New()
	n, e := io.Copy(h, f)
	return hex.EncodeToString(h.Sum(nil)), n, e
}
func copyFile(src, dst string) error {
	input, e := os.Open(src)
	if e != nil {
		return e
	}
	defer input.Close()
	if e = os.MkdirAll(filepath.Dir(dst), 0700); e != nil {
		return e
	}
	out, e := os.CreateTemp(filepath.Dir(dst), ".sbp-update-")
	if e != nil {
		return e
	}
	name := out.Name()
	defer os.Remove(name)
	_, e = io.Copy(out, input)
	if e == nil {
		e = out.Sync()
	}
	closeErr := out.Close()
	if e == nil {
		e = closeErr
	}
	if e != nil {
		return e
	}
	return os.Rename(name, dst)
}
func allowed(name, executable string) bool {
	if strings.Contains(name, "\\") || strings.Contains(name, ":") || strings.HasPrefix(name, "/") {
		return false
	}
	parts := strings.Split(name, "/")
	for _, p := range parts {
		if p == "" || p == "." || p == ".." {
			return false
		}
	}
	return name == executable || name == "WebView2Loader.dll" || name == "portable.flag" || name == "BUILD.txt" || name == "LICENSE" || (strings.HasPrefix(name, "engines/") && len(parts) == 2)
}
func extract(archive, directory, executable string) ([]string, error) {
	z, err := zip.OpenReader(archive)
	if err != nil {
		return nil, err
	}
	defer z.Close()
	var files []string
	var total uint64
	found := false
	seen := map[string]bool{}
	for _, f := range z.File {
		if f.FileInfo().IsDir() {
			continue
		}
		name := f.Name
		if !allowed(name, executable) || f.Mode()&os.ModeSymlink != 0 || seen[strings.ToLower(name)] {
			return nil, errors.New("unsafe archive entry")
		}
		seen[strings.ToLower(name)] = true
		total += f.UncompressedSize64
		if total > 2*1024*1024*1024 {
			return nil, errors.New("archive too large")
		}
		path := filepath.Join(directory, filepath.FromSlash(name))
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return nil, err
		}
		in, err := f.Open()
		if err != nil {
			return nil, err
		}
		out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			in.Close()
			return nil, err
		}
		_, err = io.Copy(out, io.LimitReader(in, int64(f.UncompressedSize64)+1))
		in.Close()
		closeErr := out.Close()
		if err != nil {
			return nil, err
		}
		if closeErr != nil {
			return nil, closeErr
		}
		files = append(files, name)
		if name == executable {
			found = true
		}
	}
	if !found {
		return nil, errors.New("application executable missing")
	}
	return files, nil
}
func safeTarget(root, name string) (string, error) {
	path := filepath.Join(root, filepath.FromSlash(name))
	parent := filepath.Dir(path)
	// Refuse existing directory junctions/symlinks rather than following them into user data.
	for p := parent; p != root; p = filepath.Dir(p) {
		info, err := os.Lstat(p)
		if err == nil && info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("linked target directory")
		}
		if p == filepath.Dir(p) {
			return "", errors.New("invalid target")
		}
	}
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("linked target file")
	}
	return path, nil
}
func extractPortable(archive, stage, executable string, standalone bool) ([]string, error) {
	const launcher = "sbp-app.exe"
	name := filepath.Base(executable)
	if !standalone {
		return extract(archive, stage, name)
	}
	files, err := extract(archive, stage, launcher)
	if err != nil {
		return nil, err
	}
	if len(files) != 1 || !strings.EqualFold(filepath.Ext(name), ".exe") {
		return nil, errors.New("expected one portable launcher")
	}
	if name != launcher {
		if err = os.Rename(filepath.Join(stage, launcher), filepath.Join(stage, name)); err != nil {
			return nil, err
		}
	}
	return []string{name}, nil
}

// A deferred installation is acknowledged only after the user starts the
// updated application. Keep the receipt and backup outside the portable folder.
func pendingStartup(packagePath, version, launcherSHA string) error {
	data, err := json.Marshal(map[string]string{
		"pending_version": version, "launcher_sha256": launcherSHA,
	})
	if err != nil {
		return err
	}
	dir := filepath.Dir(packagePath)
	file, err := os.CreateTemp(dir, ".pending-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(file.Name(), filepath.Join(dir, "update-result.json"))
}

func portable(packagePath, executable, version string, restart bool) error {
	root := filepath.Dir(executable)
	_, markerErr := os.Lstat(filepath.Join(root, "portable.flag"))
	standalone := os.IsNotExist(markerErr)
	if standalone {
		info, err := os.Lstat(filepath.Join(root, "sbp-app.json"))
		if err != nil || !info.Mode().IsRegular() {
			return errors.New("portable configuration missing")
		}
	} else if markerErr != nil {
		return markerErr
	}
	stage, err := os.MkdirTemp(root, ".update-stage-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	backup, err := os.MkdirTemp(root, ".update-backup-")
	if err != nil {
		return err
	}
	files, err := extractPortable(packagePath, stage, executable, standalone)
	if err != nil {
		os.RemoveAll(backup)
		return err
	}
	existed := map[string]bool{}
	for _, name := range files {
		path, err := safeTarget(root, name)
		if err != nil {
			return err
		}
		if _, err = os.Stat(path); err == nil {
			existed[name] = true
			if err = copyFile(path, filepath.Join(backup, filepath.FromSlash(name))); err != nil {
				return err
			}
		}
	}
	applied := []string{}
	rollback := func() {
		for _, name := range applied {
			path, _ := safeTarget(root, name)
			if path == "" {
				continue
			}
			if existed[name] {
				_ = copyFile(filepath.Join(backup, filepath.FromSlash(name)), path)
			} else {
				_ = os.Remove(path)
			}
		}
	}
	for _, name := range files {
		path, _ := safeTarget(root, name)
		if err = copyFile(filepath.Join(stage, filepath.FromSlash(name)), path); err != nil {
			rollback()
			return err
		}
		applied = append(applied, name)
	}
	if !restart {
		// Do not start the new or previous application when the user chose Exit.
		// Verify the replacement on disk and retain the previous launcher until
		// the new version has opened the user's settings on a later launch.
		name := filepath.Base(executable)
		staged, _, err := digest(filepath.Join(stage, name))
		installed, _, readErr := digest(executable)
		if err != nil || readErr != nil || installed != staged {
			rollback()
			return errors.New("portable verification failed")
		}
		if err = copyFile(filepath.Join(backup, name), filepath.Join(filepath.Dir(packagePath), "previous-portable.exe")); err != nil {
			rollback()
			return err
		}
		if err = pendingStartup(packagePath, version, installed); err != nil {
			rollback()
			return err
		}
		_ = os.RemoveAll(backup)
		return nil
	}
	// Keep the previous binaries until the new application's own startup acknowledgement arrives.
	ack := filepath.Join(stage, "started.ok")
	command := exec.Command(executable)
	command.Env = append(os.Environ(), "SBP_UPDATE_ACK="+ack)
	if err = command.Start(); err != nil {
		rollback()
		return err
	}
	deadline := time.Now().Add(45 * time.Second)
	for time.Now().Before(deadline) {
		if _, err = os.Stat(ack); err == nil {
			_ = os.RemoveAll(backup)
			return nil
		}
		time.Sleep(250 * time.Millisecond)
	}
	_ = command.Process.Kill()
	_, _ = command.Process.Wait()
	rollback()
	_ = exec.Command(executable).Start()
	return errors.New("startup failed; previous version restored")
}

func waitForParent(pid int) error {
	if pid <= 0 || uint64(pid) > 1<<32-1 {
		return errors.New("invalid parent pid")
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		// The client can finish while the helper verifies a large package.
		// OpenProcess returns ERROR_INVALID_PARAMETER for a PID that is gone.
		if runtime.GOOS == "windows" && errors.Is(err, syscall.Errno(87)) {
			return nil
		}
		return err
	}
	done := make(chan error, 1)
	go func() {
		_, err := process.Wait()
		done <- err
	}()
	select {
	case err := <-done:
		return err
	case <-time.After(3 * time.Minute):
		return errors.New("application did not exit")
	}
}

func run() error {
	manifest := flag.String("manifest", "", "")
	packagePath := flag.String("package", "", "")
	executable := flag.String("executable", "", "")
	target := flag.String("target", "", "")
	parent := flag.Int("parent", 0, "")
	sequence := flag.Uint64("sequence", 0, "")
	noRestart := flag.Bool("no-restart", false, "Install on exit without reopening the application")
	flag.Parse()
	if *parent <= 0 || !filepath.IsAbs(*executable) {
		return errors.New("invalid invocation")
	}
	original, err := filepath.EvalSymlinks(*executable)
	if err != nil {
		return err
	}
	data, err := os.ReadFile(*manifest)
	if err != nil {
		return err
	}
	release, a, err := verify(data, *target)
	if err != nil {
		return err
	}
	if *sequence == 0 || release.Sequence != *sequence {
		return errors.New("release sequence mismatch")
	}
	hash, size, err := digest(*packagePath)
	if err != nil || size != a.Size || !strings.EqualFold(hash, a.SHA256) {
		return errors.New("package hash mismatch")
	}
	if err = waitForParent(*parent); err != nil {
		return err
	}
	hash, size, err = digest(*packagePath)
	if err != nil || size != a.Size || !strings.EqualFold(hash, a.SHA256) {
		return errors.New("package changed while waiting")
	}
	switch a.Kind {
	case "portable-zip":
		return portable(*packagePath, original, release.Version, !*noRestart)
	case "nsis":
		installer := filepath.Join(filepath.Dir(*packagePath), "verified-installer.exe")
		if err = copyFile(*packagePath, installer); err != nil {
			return err
		}
		if hash, size, err = digest(installer); err != nil || size != a.Size || !strings.EqualFold(hash, a.SHA256) {
			return errors.New("installer copy mismatch")
		}
		// Tauri's /UPDATE preserves the user's shortcut choices.
		if err = exec.Command(installer, "/S", "/UPDATE").Run(); err != nil {
			return err
		}
		if *noRestart {
			return pendingStartup(*packagePath, release.Version, "")
		}
		return exec.Command(original).Start()
	default:
		return errors.New("unsupported update kind")
	}
}
func main() {
	if err := run(); err != nil {
		if executable, e := os.Executable(); e == nil {
			_ = os.WriteFile(filepath.Join(filepath.Dir(executable), "update-result.json"), []byte(`{"success":false}`), 0600)
		}
		os.Exit(1)
	}
}
