// Authenticated static distribution for SBP App. It never holds signing keys or GitHub credentials.
package main

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"flag"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type configuration struct {
	Listen             string   `json:"listen"`
	Directory          string   `json:"directory"`
	Certificate        string   `json:"certificate"`
	Key                string   `json:"key"`
	Panel              string   `json:"panel"`
	PanelCertificate   string   `json:"panel_certificate"`
	ManifestPath       string   `json:"manifest_path"`
	AllowedTokenHashes []string `json:"allowed_token_hashes"`
}

func main() {
	path := flag.String("config", "", "Server config")
	flag.Parse()
	raw, err := os.ReadFile(*path)
	if err != nil {
		log.Fatal("configuration unavailable")
	}
	var config configuration
	if json.Unmarshal(raw, &config) != nil || !filepath.IsAbs(config.Directory) || !strings.HasPrefix(config.Panel, "https://") {
		log.Fatal("invalid configuration")
	}
	certificate, err := os.ReadFile(config.PanelCertificate)
	if err != nil {
		log.Fatal("panel trust unavailable")
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(certificate) {
		log.Fatal("panel trust invalid")
	}
	client := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	var mu sync.Mutex
	cache := map[string]time.Time{}
	allowed := map[string]bool{}
	for _, hash := range config.AllowedTokenHashes {
		allowed[hash] = true
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "private, no-store")
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method", 405)
			return
		}
		authorization := r.Header.Get("Authorization")
		token := strings.TrimPrefix(authorization, "Bearer ")
		if token == authorization || len(token) != 43 {
			http.Error(w, "unauthorized", 401)
			return
		}
		digest := sha256.Sum256([]byte(token))
		hash := hex.EncodeToString(digest[:])
		if len(allowed) > 0 && !allowed[hash] {
			http.Error(w, "release not available", 404)
			return
		}
		mu.Lock()
		cached := cache[hash].After(time.Now())
		mu.Unlock()
		if !cached {
			request, err := http.NewRequestWithContext(r.Context(), "GET", config.Panel+config.ManifestPath, nil)
			if err != nil {
				http.Error(w, "configuration", 503)
				return
			}
			request.Header.Set("Authorization", authorization)
			response, err := client.Do(request)
			if err != nil {
				http.Error(w, "panel unavailable", 503)
				return
			}
			defer response.Body.Close()
			var manifest struct {
				Active  bool   `json:"active"`
				Expires string `json:"expires_at"`
			}
			err = json.NewDecoder(io.LimitReader(response.Body, 2*1024*1024)).Decode(&manifest)
			expiry, dateErr := time.Parse(time.RFC3339, manifest.Expires)
			if response.StatusCode != 200 || err != nil || !manifest.Active || dateErr != nil || !expiry.After(time.Now()) {
				http.Error(w, "unauthorized", 401)
				return
			}
			until := time.Now().Add(30 * time.Second)
			if expiry.Before(until) {
				until = expiry
			}
			mu.Lock()
			if len(cache) > 4096 {
				clear(cache)
			}
			cache[hash] = until
			mu.Unlock()
		}
		name := ""
		if r.URL.Path == "/v1/latest.json" {
			name = "latest.json"
		} else if strings.HasPrefix(r.URL.Path, "/v1/assets/") {
			name = strings.TrimPrefix(r.URL.Path, "/v1/assets/")
		}
		if name == "" || name != filepath.Base(name) || strings.ContainsAny(name, "\\:\x00") || strings.HasPrefix(name, ".") {
			http.NotFound(w, r)
			return
		}
		if name != "latest.json" {
			// Only artifacts named by the current published manifest are downloadable.
			data, err := os.ReadFile(filepath.Join(config.Directory, "assets.json"))
			if err != nil {
				http.NotFound(w, r)
				return
			}
			var names []string
			_ = json.Unmarshal(data, &names)
			found := false
			for _, n := range names {
				if n == name {
					found = true
				}
			}
			if !found {
				http.NotFound(w, r)
				return
			}
		}
		file, err := os.Open(filepath.Join(config.Directory, name))
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		if name == "latest.json" {
			w.Header().Set("Content-Type", "application/json")
		} else {
			w.Header().Set("Content-Type", "application/octet-stream")
		}
		http.ServeContent(w, r, name, info.ModTime(), file)
	})
	server := &http.Server{Addr: config.Listen, Handler: handler, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12}}
	log.Fatal(server.ListenAndServeTLS(config.Certificate, config.Key))
}
