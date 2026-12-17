package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"os"
	"sync"
	"time"

	"sbp-app/transport/engine"
)

func configureResolver(config engine.Config) {
	if resolver := config.Bootstrap.Resolver; resolver != nil {
		net.DefaultResolver = resolver
	} else if ip := net.ParseIP(config.BootstrapDNS); ip != nil {
		// Only transport bootstrap uses direct DNS; AWG user DNS remains inside its netstack.
		address := net.JoinHostPort(ip.String(), "53")
		net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 10 * time.Second}).DialContext(ctx, network, address)
		}}
	}
}

func main() {
	log.SetOutput(io.Discard)
	if len(os.Args) > 1 && os.Args[1] == "--premium" {
		runPremium(os.Args[2:], os.Stdin, os.Stdout)
		return
	}
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, 4096), 256*1024)
	output := json.NewEncoder(os.Stdout)
	var outputMu sync.Mutex
	send := func(value any) error { outputMu.Lock(); defer outputMu.Unlock(); return output.Encode(value) }
	if !input.Scan() {
		if len(os.Args) > 1 && os.Args[1] == "--check" {
			os.Exit(1)
		}
		return
	}
	var config engine.Config
	if json.Unmarshal(input.Bytes(), &config) != nil {
		if len(os.Args) > 1 && os.Args[1] == "--check" {
			os.Exit(1)
		}
		_ = send(engine.Snapshot{State: "failed"})
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "--check" {
		if engine.Validate(config) != nil {
			os.Exit(1)
		}
		return
	}
	configureResolver(config)
	stop := make(chan struct{})
	var routesMu sync.Mutex
	var routeSequence uint64
	routes := map[uint64]chan bool{}
	if config.TransportRoutes {
		config.BeforeConnect = func(ip string) error {
			routesMu.Lock()
			routeSequence++
			id := routeSequence
			reply := make(chan bool, 1)
			routes[id] = reply
			routesMu.Unlock()
			defer func() { routesMu.Lock(); delete(routes, id); routesMu.Unlock() }()
			if send(map[string]any{"route_id": id, "route_ip": ip}) != nil {
				return errors.New("route request failed")
			}
			timer := time.NewTimer(10 * time.Second)
			defer timer.Stop()
			select {
			case ok := <-reply:
				if ok {
					return nil
				}
				return errors.New("route rejected")
			case <-stop:
				return errors.New("transport stopping")
			case <-timer.C:
				return errors.New("route request timed out")
			}
		}
	}
	go func() {
		defer close(stop)
		for input.Scan() {
			var command struct {
				Operation string `json:"operation"`
				RouteID   uint64 `json:"route_id"`
				OK        bool   `json:"ok"`
			}
			if json.Unmarshal(input.Bytes(), &command) != nil || command.Operation == "stop" {
				return
			}
			if command.Operation == "route_result" {
				routesMu.Lock()
				reply := routes[command.RouteID]
				routesMu.Unlock()
				if reply != nil {
					select {
					case reply <- command.OK:
					default:
					}
				}
			}
		}
	}()
	session, err := engine.New(config)
	if err != nil {
		_ = send(engine.Snapshot{State: "failed"})
		return
	}
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			session.Stop(2 * time.Second)
			return
		case <-ticker.C:
			if send(session.Snapshot()) != nil {
				session.Stop(time.Second)
				return
			}
		}
	}
}
