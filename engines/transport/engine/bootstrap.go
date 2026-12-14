package engine

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"strings"
	"time"
)

const bootstrapTimeout = 5 * time.Second

// Bootstrap is optional. Decode it before starting any transport so an invalid
// or null value never silently reverts to the direct DNS configuration.
type Bootstrap struct {
	Resolver *net.Resolver `json:"-"`
}

func (b *Bootstrap) UnmarshalJSON(data []byte) error {
	var endpoint struct {
		Key  string `json:"key"`
		Port uint16 `json:"port"`
	}
	var key [32]byte
	invalid := errors.New("invalid bootstrap configuration")
	if json.Unmarshal(data, &endpoint) != nil || endpoint.Port == 0 ||
		len(endpoint.Key) != hex.EncodedLen(len(key)) || endpoint.Key != strings.ToLower(endpoint.Key) {
		return invalid
	}
	if _, err := hex.Decode(key[:], []byte(endpoint.Key)); err != nil {
		return invalid
	}
	address := netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), endpoint.Port).String()
	b.Resolver = &net.Resolver{
		PreferGo: true,
		// Ignore both requested network and system DNS address. Returning a
		// TCPConn makes Go frame the one DNS request with a two-byte length.
		Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
			ctx, cancel := context.WithTimeout(ctx, bootstrapTimeout)
			defer cancel()
			c, err := (&net.Dialer{}).DialContext(ctx, "tcp4", address)
			if err != nil {
				return nil, err
			}
			deadline, _ := ctx.Deadline()
			if err = c.SetDeadline(deadline); err == nil {
				_, err = c.Write(key[:])
			}
			if err != nil {
				c.Close()
				return nil, err
			}
			return c, nil
		},
	}
	return nil
}
