package main

import (
	"archive/zip"
	"os"
	"path/filepath"
	"testing"
)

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
