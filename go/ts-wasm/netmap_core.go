package main

import (
	"tailscale.com/net/tsaddr"
	"tailscale.com/tailcfg"
	"tailscale.com/types/netmap"
)

// NetMapSnapshot is the JSON payload emitted to JavaScript on self/peer/prefs updates.
type NetMapSnapshot struct {
	Self      SelfNodeInfo   `json:"self"`
	Peers     []PeerNodeInfo `json:"peers"`
	LockedOut bool           `json:"lockedOut"`
}

// SelfNodeInfo summarizes this browser Tailscale node.
type SelfNodeInfo struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	HostName      string   `json:"hostName"`
	Addresses     []string `json:"addresses"`
	MachineKey    string   `json:"machineKey"`
	NodeKey       string   `json:"nodeKey"`
	MachineStatus string   `json:"machineStatus"`
}

// PeerNodeInfo summarizes a tailnet peer visible to this node.
type PeerNodeInfo struct {
	ID                  string   `json:"id"`
	Name                string   `json:"name"`
	HostName            string   `json:"hostName"`
	OS                  string   `json:"os"`
	Addresses           []string `json:"addresses"`
	MachineKey          string   `json:"machineKey"`
	NodeKey             string   `json:"nodeKey"`
	Online              *bool    `json:"online,omitempty"`
	TailscaleSSHEnabled bool     `json:"tailscaleSSHEnabled"`
	ExitNodeOption      bool     `json:"exitNodeOption"`
	ExitNodeActive      bool     `json:"exitNodeActive"`
}

var machineStatusNames = map[tailcfg.MachineStatus]string{
	tailcfg.MachineUnknown:      "Unknown",
	tailcfg.MachineUnauthorized: "Unauthorized",
	tailcfg.MachineAuthorized:   "Authorized",
	tailcfg.MachineInvalid:      "Invalid",
}

// BuildNetMapSnapshot converts a Tailscale NetworkMap into a stable JS-facing snapshot.
func BuildNetMapSnapshot(nm *netmap.NetworkMap, activeExitNodeID tailcfg.StableNodeID) NetMapSnapshot {
	selfAddrs := make([]string, 0, nm.GetAddresses().Len())
	for _, ap := range nm.GetAddresses().All() {
		selfAddrs = append(selfAddrs, ap.Addr().String())
	}
	var selfID, selfHostName string
	if nm.SelfNode.Valid() {
		selfID = string(nm.SelfNode.StableID())
		selfHostName = nm.SelfNode.Hostinfo().Hostname()
	}

	peers := make([]PeerNodeInfo, 0, len(nm.Peers))
	for _, p := range nm.Peers {
		name := p.Name()
		if name == "" {
			name = p.Hostinfo().Hostname()
		}
		addrs := make([]string, 0, p.Addresses().Len())
		for _, ap := range p.Addresses().All() {
			addrs = append(addrs, ap.Addr().String())
		}
		exitOption := tsaddr.ContainsExitRoutes(p.AllowedIPs())
		exitActive := activeExitNodeID != "" && p.StableID() == activeExitNodeID
		peers = append(peers, PeerNodeInfo{
			ID:                  string(p.StableID()),
			Name:                name,
			HostName:            p.Hostinfo().Hostname(),
			OS:                  p.Hostinfo().OS(),
			Addresses:           addrs,
			MachineKey:          p.Machine().String(),
			NodeKey:             p.Key().String(),
			Online:              p.Online().Clone(),
			TailscaleSSHEnabled: p.Hostinfo().TailscaleSSHEnabled(),
			ExitNodeOption:      exitOption,
			ExitNodeActive:      exitActive,
		})
	}

	lockedOut := nm.TKAEnabled && nm.SelfNode.Valid() && nm.SelfNode.KeySignature().Len() == 0
	return NetMapSnapshot{
		Self: SelfNodeInfo{
			ID:            selfID,
			Name:          nm.SelfName(),
			HostName:      selfHostName,
			Addresses:     selfAddrs,
			MachineKey:    nm.MachineKey.String(),
			NodeKey:       nm.NodeKey.String(),
			MachineStatus: machineStatusNames[nm.GetMachineStatus()],
		},
		Peers:     peers,
		LockedOut: lockedOut,
	}
}
