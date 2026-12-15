package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var errBlocked = errors.New("destination blocked")

// Keep the app's public exit separate from private networks, even for a
// public-looking hostname that resolves to a local address.
var reserved = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"), netip.MustParsePrefix("2001::/32"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
}

var nat64 = netip.MustParsePrefix("64:ff9b::/96")

func publicIP(ip netip.Addr) bool {
	if nat64.Contains(ip) {
		bytes := ip.As16()
		ip = netip.AddrFrom4([4]byte(bytes[12:]))
	}
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" {
		return false
	}
	for _, prefix := range reserved {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

type dialFunc func(ctx context.Context, network, host string, port uint16) (net.Conn, error)

func dialPublic(ctx context.Context, network, host string, port uint16) (net.Conn, error) {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if port == 0 || port == 25 || port == 465 || port == 587 ||
		strings.ContainsAny(host, "%/\x00") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".localhost") {
		return nil, errBlocked
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if !publicIP(ip) {
			return nil, errBlocked
		}
	} else if !strings.Contains(host, ".") || strings.Contains(host, ":") {
		return nil, errBlocked
	}
	// Control runs for each resolved endpoint, immediately before connect.
	// The system resolver and the dialer's IPv4/IPv6 racing stay intact.
	d := net.Dialer{
		Timeout: 15 * time.Second,
		Control: func(_, address string, _ syscall.RawConn) error {
			peer, err := netip.ParseAddrPort(address)
			if err == nil && publicIP(peer.Addr()) {
				return nil
			}
			return errBlocked
		},
	}
	return d.DialContext(ctx, network, net.JoinHostPort(host, strconv.Itoa(int(port))))
}
