//go:build js && wasm

package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/netip"
	"sync"
	"syscall/js"
	"time"

	"tailscale.com/control/controlclient"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnauth"
	"tailscale.com/ipn/ipnlocal"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/net/netns"
	"tailscale.com/net/tsdial"
	"tailscale.com/tailcfg"
	"tailscale.com/tsd"
	"tailscale.com/types/logid"
	"tailscale.com/wgengine"
	"tailscale.com/wgengine/netstack"
)

var ipnStateNames = map[ipn.State]string{
	ipn.NoState:          "NoState",
	ipn.InUseOtherUser:   "InUseOtherUser",
	ipn.NeedsLogin:       "NeedsLogin",
	ipn.NeedsMachineAuth: "NeedsMachineAuth",
	ipn.Stopped:          "Stopped",
	ipn.Starting:         "Starting",
	ipn.Running:          "Running",
}

type tsNode struct {
	controlURL string
	authKey    string
	hostname   string
	ephemeral  bool

	dialer *tsdial.Dialer
	lb     *ipnlocal.LocalBackend
	eng    wgengine.Engine

	directHTTP *HTTPSession

	mu           sync.Mutex
	closed       bool
	watchCancel  context.CancelFunc
	exitNodeID   tailcfg.StableNodeID
	sshConns     map[int]*SSHConn
	nextSSHID    int
	httpSessions map[int]*HTTPSession
	nextHTTPID   int
	funcs        funcPool
}

func createTSNode(jsConfig js.Value) (*tsNode, error) {
	netns.SetEnabled(false)

	var store ipn.StateStore
	if jsStore := jsConfig.Get("stateStorage"); !jsStore.IsUndefined() && !jsStore.IsNull() {
		store = &jsStateStore{jsStore}
	} else {
		store = new(mem.Store)
	}

	controlURL := jsStringProp(jsConfig, "controlURL", ipn.DefaultControlURL)
	if controlURL == "" {
		controlURL = ipn.DefaultControlURL
	}
	authKey := jsStringProp(jsConfig, "authKey", "")
	hostname := jsStringProp(jsConfig, "hostname", "dsh-browser")
	ephemeral := jsBoolProp(jsConfig, "ephemeral", false)
	debugLog := jsBoolProp(jsConfig, "debug", false)

	logf := func(format string, args ...any) {
		if debugLog {
			log.Printf("[ts-wasm] "+format, args...)
		}
	}

	sys := tsd.NewSystem()
	sys.Set(store)

	dialer := &tsdial.Dialer{Logf: logf}
	dialer.SetBus(sys.Bus.Get())

	eng, err := wgengine.NewUserspaceEngine(logf, wgengine.Config{
		Dialer:        dialer,
		SetSubsystem:  sys.Set,
		ControlKnobs:  sys.ControlKnobs(),
		HealthTracker: sys.HealthTracker.Get(),
		ExtraRootCAs:  sys.ExtraRootCAs,
		Metrics:       sys.UserMetricsRegistry(),
		EventBus:      sys.Bus.Get(),
	})
	if err != nil {
		return nil, fmt.Errorf("wgengine.NewUserspaceEngine: %w", err)
	}
	sys.Set(eng)

	ns, err := netstack.Create(logf, sys.Tun.Get(), eng, sys.MagicSock.Get(), dialer, sys.DNSManager.Get(), sys.ProxyMapper())
	if err != nil {
		eng.Close()
		return nil, fmt.Errorf("netstack.Create: %w", err)
	}
	ns.SetMetricsRegistry(sys.UserMetricsRegistry())
	sys.Set(ns)
	ns.ProcessLocalIPs = true
	ns.ProcessSubnets = true

	dialer.UseNetstackForIP = func(netip.Addr) bool { return true }
	dialer.NetstackDialTCP = func(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
		conn, err := ns.DialContextTCP(ctx, dst)
		if err != nil {
			return nil, err
		}
		return conn, nil
	}
	dialer.NetstackDialUDP = func(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
		conn, err := ns.DialContextUDP(ctx, dst)
		if err != nil {
			return nil, err
		}
		return conn, nil
	}
	sys.NetstackRouter.Set(true)
	sys.Tun.Get().Start()

	loginFlags := controlclient.LoginDefault
	if ephemeral {
		loginFlags = controlclient.LoginEphemeral
	}

	lb, err := ipnlocal.NewLocalBackend(logf, logid.PublicID{}, sys, loginFlags)
	if err != nil {
		eng.Close()
		return nil, fmt.Errorf("ipnlocal.NewLocalBackend: %w", err)
	}
	if err := ns.Start(lb); err != nil {
		lb.Shutdown()
		return nil, fmt.Errorf("netstack.Start: %w", err)
	}

	node := &tsNode{
		controlURL:   controlURL,
		authKey:      authKey,
		hostname:     hostname,
		ephemeral:    ephemeral,
		dialer:       dialer,
		lb:           lb,
		eng:          eng,
		directHTTP:   NewDirectHTTPSession(dialer.UserDial),
		sshConns:     make(map[int]*SSHConn),
		httpSessions: make(map[int]*HTTPSession),
	}
	return node, nil
}

func (n *tsNode) jsObject() map[string]any {
	return map[string]any{
		"start": n.funcs.add(func(_ js.Value, args []js.Value) any {
			if len(args) != 1 {
				return jsError(errors.New("start expects callbacks object"))
			}
			n.start(args[0])
			return nil
		}),
		"login": n.funcs.add(func(_ js.Value, _ []js.Value) any {
			go n.lb.StartLoginInteractive(context.Background())
			return nil
		}),
		"logout": n.funcs.add(func(_ js.Value, _ []js.Value) any {
			return makePromise(func() (any, error) {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				return nil, n.lb.Logout(ctx, ipnauth.Self)
			})
		}),
		"setPrefs": n.funcs.add(func(_ js.Value, args []js.Value) any {
			if len(args) != 1 {
				return makePromise(func() (any, error) { return nil, errors.New("setPrefs expects prefs object") })
			}
			return n.jsSetPrefs(args[0])
		}),
		"close": n.funcs.add(func(_ js.Value, _ []js.Value) any {
			n.close()
			return nil
		}),
		"fetch": n.funcs.add(func(_ js.Value, args []js.Value) any {
			return n.jsFetch(args)
		}),
		"openWebSocket": n.funcs.add(func(_ js.Value, args []js.Value) any {
			return n.jsOpenWebSocket(args)
		}),
		"sshConnect": n.funcs.add(func(_ js.Value, args []js.Value) any {
			return n.jsSSHConnect(args)
		}),
		"sshExec": n.funcs.add(func(_ js.Value, args []js.Value) any {
			return n.jsSSHExec(args)
		}),
		"sshPing": n.funcs.add(func(_ js.Value, args []js.Value) any {
			return n.jsSSHPing(args)
		}),
		"sshOpenHttpSession": n.funcs.add(func(_ js.Value, args []js.Value) any {
			return n.jsSSHOpenHTTPSession(args)
		}),
		"sshClose": n.funcs.add(func(_ js.Value, args []js.Value) any {
			return n.jsSSHClose(args)
		}),
		"lookup": n.funcs.add(func(_ js.Value, args []js.Value) any {
			return n.jsLookup(args)
		}),
		"dialTcp": n.funcs.add(func(_ js.Value, args []js.Value) any {
			return n.jsDialTCP(args)
		}),
		"dialUdp": n.funcs.add(func(_ js.Value, args []js.Value) any {
			return n.jsDialUDP(args)
		}),
	}
}

func (n *tsNode) start(callbacks js.Value) {
	emitState := func(s ipn.State) {
		if fn := callbacks.Get("notifyState"); fn.Type() == js.TypeFunction {
			name, ok := ipnStateNames[s]
			if !ok {
				name = s.String()
			}
			fn.Invoke(name)
		}
	}
	emitNetMap := func() {
		fn := callbacks.Get("notifyNetMap")
		if fn.Type() != js.TypeFunction {
			return
		}
		nm := n.lb.NetMapWithPeers()
		if nm == nil {
			return
		}
		n.mu.Lock()
		exitID := n.exitNodeID
		n.mu.Unlock()
		snap := BuildNetMapSnapshot(nm, exitID)
		raw, err := json.Marshal(snap)
		if err != nil {
			return
		}
		fn.Invoke(string(raw))
	}

	emitState(ipn.NoState)

	watchCtx, cancel := context.WithCancel(context.Background())
	n.mu.Lock()
	if n.watchCancel != nil {
		n.watchCancel()
	}
	n.watchCancel = cancel
	n.mu.Unlock()

	var ready sync.WaitGroup
	ready.Add(1)
	go n.lb.WatchNotifications(
		watchCtx,
		ipn.NotifyInitialState|ipn.NotifyPeerChanges,
		ready.Done,
		func(notif *ipn.Notify) bool {
			defer func() {
				if r := recover(); r != nil {
					if fn := callbacks.Get("notifyPanicRecover"); fn.Type() == js.TypeFunction {
						fn.Invoke(fmt.Sprint(r))
					}
				}
			}()
			if notif.State != nil {
				emitState(*notif.State)
			}
			if notif.Prefs != nil && notif.Prefs.Valid() {
				n.mu.Lock()
				n.exitNodeID = notif.Prefs.ExitNodeID()
				n.mu.Unlock()
			}
			if notif.SelfChange != nil || len(notif.PeersChanged) > 0 || len(notif.PeersRemoved) > 0 || notif.Prefs != nil {
				emitNetMap()
			}
			if notif.BrowseToURL != nil && *notif.BrowseToURL != "" {
				if fn := callbacks.Get("notifyBrowseToURL"); fn.Type() == js.TypeFunction {
					fn.Invoke(*notif.BrowseToURL)
				}
			}
			return true
		},
	)
	ready.Wait()

	go func() {
		prefs := ipn.NewPrefs()
		prefs.ControlURL = n.controlURL
		prefs.RouteAll = false
		prefs.WantRunning = true
		prefs.Hostname = n.hostname
		err := n.lb.Start(ipn.Options{
			UpdatePrefs: prefs,
			AuthKey:     n.authKey,
		})
		if err != nil {
			if fn := callbacks.Get("notifyError"); fn.Type() == js.TypeFunction {
				fn.Invoke(err.Error())
			}
		}
	}()
}

func (n *tsNode) jsSetPrefs(jsPrefs js.Value) js.Value {
	mp := &ipn.MaskedPrefs{}
	if v := jsPrefs.Get("exitNodeId"); !v.IsUndefined() {
		mp.ExitNodeIDSet = true
		if v.Type() == js.TypeString {
			mp.Prefs.ExitNodeID = tailcfg.StableNodeID(v.String())
		} else {
			mp.Prefs.ExitNodeID = ""
		}
	}
	if v := jsPrefs.Get("routeAll"); v.Type() == js.TypeBoolean {
		mp.RouteAllSet = true
		mp.Prefs.RouteAll = v.Bool()
	}
	return makePromise(func() (any, error) {
		updated, err := n.lb.EditPrefs(mp)
		if err != nil {
			return nil, err
		}
		n.mu.Lock()
		n.exitNodeID = updated.ExitNodeID()
		n.mu.Unlock()
		return map[string]any{
			"exitNodeId": string(updated.ExitNodeID()),
			"routeAll":   updated.RouteAll(),
		}, nil
	})
}

func (n *tsNode) getHTTPSession(sessionID int) (*HTTPSession, error) {
	if sessionID == 0 {
		return n.directHTTP, nil
	}
	n.mu.Lock()
	s := n.httpSessions[sessionID]
	n.mu.Unlock()
	if s == nil {
		return nil, fmt.Errorf("unknown http session %d", sessionID)
	}
	return s, nil
}

func (n *tsNode) close() {
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return
	}
	n.closed = true
	cancel := n.watchCancel
	n.watchCancel = nil
	sshConns := make([]*SSHConn, 0, len(n.sshConns))
	for _, c := range n.sshConns {
		sshConns = append(sshConns, c)
	}
	clear(n.sshConns)
	httpSessions := make([]*HTTPSession, 0, len(n.httpSessions))
	for _, s := range n.httpSessions {
		httpSessions = append(httpSessions, s)
	}
	clear(n.httpSessions)
	n.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	for _, s := range httpSessions {
		s.Close()
	}
	for _, c := range sshConns {
		_ = c.Close()
	}
	n.directHTTP.Close()
	n.lb.Shutdown()
	n.funcs.releaseAll()
}

type jsStateStore struct {
	jsStorage js.Value
}

func (s *jsStateStore) ReadState(id ipn.StateKey) ([]byte, error) {
	jsVal := s.jsStorage.Call("getState", string(id))
	if jsVal.IsUndefined() || jsVal.IsNull() || jsVal.String() == "" {
		return nil, ipn.ErrStateNotExist
	}
	return hex.DecodeString(jsVal.String())
}

func (s *jsStateStore) WriteState(id ipn.StateKey, bs []byte) error {
	s.jsStorage.Call("setState", string(id), hex.EncodeToString(bs))
	return nil
}
