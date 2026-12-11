package main

import (
	"bufio"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"
)

const (
	controlChannelLabel     = "kiki-peer-control-v1"
	tlsChannelLabel         = "kiki-peer-tls-v1"
	maxAttempts             = 64
	attemptSetupTimeout     = 30 * time.Second
	streamTokenBytes        = 32
	streamTokenTTL          = 15 * time.Second
	maxStreamTokens         = 64
	dcChunkBytes            = 16 * 1024
	dcBufferedLowThreshold  = 64 * 1024
	dcBufferedHighThreshold = 256 * 1024
	inboundQueueDepth       = 64
	maxStdinLineBytes       = 512 * 1024
)

type requestEnvelope struct {
	ID            string   `json:"id"`
	Cmd           string   `json:"cmd"`
	AttemptID     string   `json:"attemptId,omitempty"`
	Role          string   `json:"role,omitempty"`
	StunURLs      []string `json:"stunUrls,omitempty"`
	LoopbackPort  int      `json:"loopbackPort,omitempty"`
	AllowLoopback bool     `json:"allowLoopback,omitempty"`
	OfferSDP      string   `json:"offerSdp,omitempty"`
	Kind          string   `json:"kind,omitempty"`
	SDP           string   `json:"sdp,omitempty"`
	Candidates    []string `json:"candidates,omitempty"`
}

type responseEnvelope struct {
	ID       string          `json:"id"`
	OK       bool            `json:"ok"`
	Error    string          `json:"error,omitempty"`
	SDP      string          `json:"sdp,omitempty"`
	Token    string          `json:"token,omitempty"`
	Port     int             `json:"port,omitempty"`
	Attempts []attemptStatus `json:"attempts,omitempty"`
}

type eventEnvelope struct {
	Event           string `json:"event"`
	AttemptID       string `json:"attemptId"`
	Candidate       string `json:"candidate,omitempty"`
	LocalPort       int    `json:"localPort,omitempty"`
	LocalCandidate  string `json:"localCandidate,omitempty"`
	RemoteCandidate string `json:"remoteCandidate,omitempty"`
	RTTMs           int    `json:"rttMs,omitempty"`
	Reason          string `json:"reason,omitempty"`
	Error           string `json:"error,omitempty"`
}

type attemptStatus struct {
	AttemptID       string `json:"attemptId"`
	Role            string `json:"role"`
	State           string `json:"state"`
	LocalPort       int    `json:"localPort,omitempty"`
	LocalCandidate  string `json:"localCandidate,omitempty"`
	RemoteCandidate string `json:"remoteCandidate,omitempty"`
	RTTMs           int    `json:"rttMs,omitempty"`
	BytesSent       int64  `json:"bytesSent"`
	BytesReceived   int64  `json:"bytesReceived"`
}

type streamTokenEntry struct {
	raw       []byte
	expiresAt time.Time
}

type attemptState struct {
	id           string
	role         string
	loopbackPort int
	pc           *webrtc.PeerConnection
	controlDC    *webrtc.DataChannel

	mu              sync.Mutex
	closed          bool
	ready           bool
	remoteDescSet   bool
	queuedCands     []string
	listener        net.Listener
	localPort       int
	localCandidate  string
	remoteCandidate string
	rttMs           int
	tokens          []streamTokenEntry
	setupTimer      *time.Timer
	disconnectTimer *time.Timer

	bytesSent     atomic.Int64
	bytesReceived atomic.Int64
}

type helperRuntime struct {
	allowLoopbackEnv bool
	writeMu          sync.Mutex
	writer           *bufio.Writer

	mu       sync.Mutex
	attempts map[string]*attemptState
}

func newHelperRuntime() *helperRuntime {
	return &helperRuntime{
		allowLoopbackEnv: os.Getenv("KIKI_P2P_ALLOW_LOOPBACK") == "1",
		writer:           bufio.NewWriterSize(os.Stdout, 64*1024),
		attempts:         make(map[string]*attemptState),
	}
}

func (rt *helperRuntime) writeJSON(v any) {
	data, err := json.Marshal(v)
	if err != nil {
		return
	}
	rt.writeMu.Lock()
	defer rt.writeMu.Unlock()
	_, _ = rt.writer.Write(data)
	_ = rt.writer.WriteByte('\n')
	_ = rt.writer.Flush()
}

func (rt *helperRuntime) emitEvent(ev eventEnvelope) {
	rt.writeJSON(ev)
}

func filterStunURLs(raw []string) []string {
	out := make([]string, 0, len(raw))
	seen := make(map[string]struct{}, len(raw))
	for _, entry := range raw {
		trimmed := strings.TrimSpace(entry)
		if trimmed == "" {
			continue
		}
		lower := strings.ToLower(trimmed)
		if !strings.HasPrefix(lower, "stun:") {
			continue
		}
		if _, err := url.Parse(trimmed); err != nil {
			continue
		}
		if _, ok := seen[trimmed]; ok {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
		if len(out) >= 8 {
			break
		}
	}
	return out
}

var excludedICEOverlayPrefixes = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("fd7a:115c:a1e0::/48"),
	netip.MustParsePrefix("198.18.0.0/15"),
}

func candidateIPAllowed(ip net.IP, allowLoopback bool) bool {
	if ip == nil || ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
		return false
	}
	if ip.IsLoopback() && !allowLoopback {
		return false
	}
	addr, err := netip.ParseAddr(ip.String())
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	for _, prefix := range excludedICEOverlayPrefixes {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

func (rt *helperRuntime) createPeerConnection(stunURLs []string, allowLoopback bool) (*webrtc.PeerConnection, error) {
	var se webrtc.SettingEngine
	se.SetNetworkTypes([]webrtc.NetworkType{
		webrtc.NetworkTypeUDP4,
		webrtc.NetworkTypeUDP6,
	})
	se.SetICETimeouts(6*time.Second, 15*time.Second, 2*time.Second)

	enableLoopback := allowLoopback && rt.allowLoopbackEnv
	se.SetIncludeLoopbackCandidate(enableLoopback)
	ipFilter := func(ip net.IP) bool {
		return candidateIPAllowed(ip, enableLoopback)
	}
	se.SetIPFilter(ipFilter)
	se.SetRemoteIPFilter(ipFilter)

	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	config := webrtc.Configuration{}
	filtered := filterStunURLs(stunURLs)
	if len(filtered) > 0 {
		config.ICEServers = []webrtc.ICEServer{{URLs: filtered}}
	}
	return api.NewPeerConnection(config)
}

func (rt *helperRuntime) handleStartAttempt(req requestEnvelope) responseEnvelope {
	if req.AttemptID == "" || len(req.AttemptID) > 128 {
		return responseEnvelope{ID: req.ID, OK: false, Error: "invalid attemptId"}
	}
	if req.Role != "initiator" && req.Role != "responder" {
		return responseEnvelope{ID: req.ID, OK: false, Error: "invalid role"}
	}
	if req.Role == "responder" {
		if req.LoopbackPort <= 0 || req.LoopbackPort > 65535 {
			return responseEnvelope{ID: req.ID, OK: false, Error: "invalid loopbackPort"}
		}
		if strings.TrimSpace(req.OfferSDP) == "" {
			return responseEnvelope{ID: req.ID, OK: false, Error: "missing offerSdp"}
		}
	}

	rt.mu.Lock()
	if _, exists := rt.attempts[req.AttemptID]; exists {
		rt.mu.Unlock()
		return responseEnvelope{ID: req.ID, OK: false, Error: "attempt already exists"}
	}
	if len(rt.attempts) >= maxAttempts {
		rt.mu.Unlock()
		return responseEnvelope{ID: req.ID, OK: false, Error: "max attempts reached"}
	}
	rt.mu.Unlock()

	pc, err := rt.createPeerConnection(req.StunURLs, req.AllowLoopback)
	if err != nil {
		return responseEnvelope{ID: req.ID, OK: false, Error: err.Error()}
	}

	att := &attemptState{
		id:           req.AttemptID,
		role:         req.Role,
		loopbackPort: req.LoopbackPort,
		pc:           pc,
	}

	att.setupTimer = time.AfterFunc(attemptSetupTimeout, func() {
		att.mu.Lock()
		isReady := att.ready
		isClosed := att.closed
		att.mu.Unlock()
		if !isReady && !isClosed {
			rt.closeAttempt(att.id, "setup_timeout")
		}
	})

	rt.mu.Lock()
	if _, exists := rt.attempts[req.AttemptID]; exists {
		rt.mu.Unlock()
		att.setupTimer.Stop()
		_ = pc.Close()
		return responseEnvelope{ID: req.ID, OK: false, Error: "attempt already exists"}
	}
	rt.attempts[req.AttemptID] = att
	rt.mu.Unlock()

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		att.mu.Lock()
		isClosed := att.closed
		att.mu.Unlock()
		if isClosed {
			return
		}
		if c == nil {
			rt.emitEvent(eventEnvelope{Event: "gatheringComplete", AttemptID: att.id})
			return
		}
		if c.Typ == webrtc.ICECandidateTypeRelay {
			return
		}
		rt.emitEvent(eventEnvelope{
			Event:     "candidate",
			AttemptID: att.id,
			Candidate: c.ToJSON().Candidate,
		})
	})

	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		switch state {
		case webrtc.PeerConnectionStateConnected:
			att.mu.Lock()
			if att.disconnectTimer != nil {
				att.disconnectTimer.Stop()
				att.disconnectTimer = nil
			}
			att.mu.Unlock()
			rt.onAttemptConnected(att)
		case webrtc.PeerConnectionStateDisconnected:
			att.mu.Lock()
			if !att.closed && att.disconnectTimer == nil {
				att.disconnectTimer = time.AfterFunc(5*time.Second, func() {
					rt.closeAttempt(att.id, "ice_disconnected")
				})
			}
			att.mu.Unlock()
		case webrtc.PeerConnectionStateFailed:
			rt.closeAttempt(att.id, "ice_failed")
		case webrtc.PeerConnectionStateClosed:
			rt.closeAttempt(att.id, "ice_closed")
		}
	})

	if req.Role == "initiator" {
		ordered := true
		ctrl, err := pc.CreateDataChannel(controlChannelLabel, &webrtc.DataChannelInit{Ordered: &ordered})
		if err != nil {
			rt.closeAttempt(att.id, "control_dc_failed")
			return responseEnvelope{ID: req.ID, OK: false, Error: err.Error()}
		}
		att.controlDC = ctrl

		offer, err := pc.CreateOffer(nil)
		if err != nil {
			rt.closeAttempt(att.id, "create_offer_failed")
			return responseEnvelope{ID: req.ID, OK: false, Error: err.Error()}
		}
		if err := pc.SetLocalDescription(offer); err != nil {
			rt.closeAttempt(att.id, "set_local_desc_failed")
			return responseEnvelope{ID: req.ID, OK: false, Error: err.Error()}
		}
		return responseEnvelope{ID: req.ID, OK: true, SDP: offer.SDP}
	}

	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		if dc.Label() == controlChannelLabel {
			att.mu.Lock()
			att.controlDC = dc
			att.mu.Unlock()
			return
		}
		if dc.Label() != tlsChannelLabel {
			_ = dc.Close()
			return
		}
		rt.handleResponderDataChannel(att, dc)
	})

	if err := pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  req.OfferSDP,
	}); err != nil {
		rt.closeAttempt(att.id, "set_remote_offer_failed")
		return responseEnvelope{ID: req.ID, OK: false, Error: err.Error()}
	}
	att.mu.Lock()
	att.remoteDescSet = true
	att.mu.Unlock()

	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		rt.closeAttempt(att.id, "create_answer_failed")
		return responseEnvelope{ID: req.ID, OK: false, Error: err.Error()}
	}
	if err := pc.SetLocalDescription(answer); err != nil {
		rt.closeAttempt(att.id, "set_local_answer_failed")
		return responseEnvelope{ID: req.ID, OK: false, Error: err.Error()}
	}
	return responseEnvelope{ID: req.ID, OK: true, SDP: answer.SDP}
}

func (rt *helperRuntime) extractPairStats(att *attemptState) (localCand string, remoteCand string, rttMs int, isRelay bool) {
	if sctp := att.pc.SCTP(); sctp != nil && sctp.Transport() != nil && sctp.Transport().ICETransport() != nil {
		if pair, err := sctp.Transport().ICETransport().GetSelectedCandidatePair(); err == nil && pair != nil {
			if pair.Local != nil {
				if pair.Local.Typ == webrtc.ICECandidateTypeRelay {
					isRelay = true
				}
				localCand = fmt.Sprintf("%s:%d (%s)", pair.Local.Address, pair.Local.Port, pair.Local.Typ.String())
			}
			if pair.Remote != nil {
				if pair.Remote.Typ == webrtc.ICECandidateTypeRelay {
					isRelay = true
				}
				remoteCand = fmt.Sprintf("%s:%d (%s)", pair.Remote.Address, pair.Remote.Port, pair.Remote.Typ.String())
			}
		}
	}
	stats := att.pc.GetStats()
	bestRank := 0
	for _, s := range stats {
		if cp, ok := s.(webrtc.ICECandidatePairStats); ok {
			if cp.CurrentRoundTripTime <= 0 {
				continue
			}
			rank := 0
			if cp.Nominated && cp.State == webrtc.StatsICECandidatePairStateSucceeded {
				rank = 3
			} else if cp.Nominated {
				rank = 2
			} else if cp.State == webrtc.StatsICECandidatePairStateSucceeded {
				rank = 1
			}
			if rank > bestRank {
				ms := int(cp.CurrentRoundTripTime * 1000)
				if ms < 1 {
					ms = 1
				}
				rttMs = ms
				bestRank = rank
				if bestRank == 3 {
					break
				}
			}
		}
	}
	return
}

func (rt *helperRuntime) onAttemptConnected(att *attemptState) {
	att.mu.Lock()
	if att.closed || att.ready {
		att.mu.Unlock()
		return
	}
	att.ready = true
	if att.setupTimer != nil {
		att.setupTimer.Stop()
		att.setupTimer = nil
	}
	att.mu.Unlock()

	localCand, remoteCand, rttMs, isRelay := rt.extractPairStats(att)
	if isRelay {
		rt.emitEvent(eventEnvelope{
			Event:     "error",
			AttemptID: att.id,
			Error:     "relay candidate forbidden",
		})
		rt.closeAttempt(att.id, "relay_candidate_forbidden")
		return
	}

	var localPort int
	if att.role == "initiator" {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			rt.emitEvent(eventEnvelope{Event: "error", AttemptID: att.id, Error: err.Error()})
			rt.closeAttempt(att.id, "bridge_listen_failed")
			return
		}
		tcpAddr, ok := ln.Addr().(*net.TCPAddr)
		if !ok {
			_ = ln.Close()
			rt.closeAttempt(att.id, "bridge_addr_failed")
			return
		}
		localPort = tcpAddr.Port
		att.mu.Lock()
		if att.closed {
			att.mu.Unlock()
			_ = ln.Close()
			return
		}
		att.listener = ln
		att.localPort = localPort
		att.localCandidate = localCand
		att.remoteCandidate = remoteCand
		att.rttMs = rttMs
		att.mu.Unlock()
		go rt.acceptInitiatorBridgeLoop(att, ln)
	} else {
		att.mu.Lock()
		att.localCandidate = localCand
		att.remoteCandidate = remoteCand
		att.rttMs = rttMs
		att.mu.Unlock()
	}

	rt.emitEvent(eventEnvelope{
		Event:           "ready",
		AttemptID:       att.id,
		LocalPort:       localPort,
		LocalCandidate:  localCand,
		RemoteCandidate: remoteCand,
		RTTMs:           rttMs,
	})
}

func (att *attemptState) mintStreamToken() (string, int, error) {
	raw := make([]byte, streamTokenBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", 0, err
	}
	now := time.Now()
	att.mu.Lock()
	defer att.mu.Unlock()
	if att.closed || !att.ready || att.localPort == 0 {
		return "", 0, errors.New("attempt not ready")
	}
	kept := att.tokens[:0]
	for _, entry := range att.tokens {
		if entry.expiresAt.After(now) {
			kept = append(kept, entry)
		}
	}
	if len(kept) >= maxStreamTokens {
		kept = kept[len(kept)-maxStreamTokens+1:]
	}
	att.tokens = append(kept, streamTokenEntry{raw: raw, expiresAt: now.Add(streamTokenTTL)})
	return hex.EncodeToString(raw), att.localPort, nil
}

func (att *attemptState) consumeStreamToken(presented []byte) bool {
	if len(presented) != streamTokenBytes {
		return false
	}
	now := time.Now()
	att.mu.Lock()
	defer att.mu.Unlock()
	matchedIdx := -1
	for i, entry := range att.tokens {
		if entry.expiresAt.After(now) && subtle.ConstantTimeCompare(entry.raw, presented) == 1 {
			matchedIdx = i
			break
		}
	}
	if matchedIdx < 0 {
		return false
	}
	att.tokens = append(att.tokens[:matchedIdx], att.tokens[matchedIdx+1:]...)
	return true
}

func (rt *helperRuntime) acceptInitiatorBridgeLoop(att *attemptState, ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		go rt.handleInitiatorBridgeConn(att, conn)
	}
}

func (rt *helperRuntime) handleInitiatorBridgeConn(att *attemptState, conn net.Conn) {
	if tcp, ok := conn.(*net.TCPConn); ok {
		_ = tcp.SetNoDelay(true)
	}
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	preface := make([]byte, streamTokenBytes)
	if _, err := io.ReadFull(conn, preface); err != nil {
		_ = conn.Close()
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	if !att.consumeStreamToken(preface) {
		_ = conn.Close()
		return
	}

	att.mu.Lock()
	isClosed := att.closed
	pc := att.pc
	att.mu.Unlock()
	if isClosed || pc == nil {
		_ = conn.Close()
		return
	}

	ordered := true
	dc, err := pc.CreateDataChannel(tlsChannelLabel, &webrtc.DataChannelInit{Ordered: &ordered})
	if err != nil {
		_ = conn.Close()
		return
	}

	opened := make(chan struct{})
	closed := make(chan struct{})
	var closeOnce sync.Once
	signalClosed := func() { closeOnce.Do(func() { close(closed) }) }

	inCh := make(chan []byte, inboundQueueDepth)
	var inClosed atomic.Bool
	dc.OnOpen(func() {
		close(opened)
	})
	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		if inClosed.Load() {
			return
		}
		buf := make([]byte, len(msg.Data))
		copy(buf, msg.Data)
		att.bytesReceived.Add(int64(len(buf)))
		select {
		case inCh <- buf:
		case <-closed:
		}
	})
	dc.OnClose(func() {
		inClosed.Store(true)
		signalClosed()
	})
	dc.OnError(func(error) {
		inClosed.Store(true)
		signalClosed()
	})

	select {
	case <-opened:
	case <-closed:
		_ = conn.Close()
		return
	case <-time.After(10 * time.Second):
		_ = dc.Close()
		_ = conn.Close()
		return
	}

	bridgeTCPAndDC(att, conn, dc, inCh, closed, signalClosed)
}

func (rt *helperRuntime) handleResponderDataChannel(att *attemptState, dc *webrtc.DataChannel) {
	closed := make(chan struct{})
	var closeOnce sync.Once
	signalClosed := func() { closeOnce.Do(func() { close(closed) }) }

	inCh := make(chan []byte, inboundQueueDepth)
	var inClosed atomic.Bool
	opened := make(chan struct{})
	var openOnce sync.Once

	dc.OnOpen(func() {
		openOnce.Do(func() { close(opened) })
	})
	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		if inClosed.Load() {
			return
		}
		buf := make([]byte, len(msg.Data))
		copy(buf, msg.Data)
		att.bytesReceived.Add(int64(len(buf)))
		select {
		case inCh <- buf:
		case <-closed:
		}
	})
	dc.OnClose(func() {
		inClosed.Store(true)
		signalClosed()
	})
	dc.OnError(func(error) {
		inClosed.Store(true)
		signalClosed()
	})

	if dc.ReadyState() == webrtc.DataChannelStateOpen {
		openOnce.Do(func() { close(opened) })
	}

	go func() {
		select {
		case <-opened:
		case <-closed:
			return
		case <-time.After(10 * time.Second):
			_ = dc.Close()
			return
		}

		targetAddr := fmt.Sprintf("127.0.0.1:%d", att.loopbackPort)
		conn, err := net.DialTimeout("tcp", targetAddr, 5*time.Second)
		if err != nil {
			_ = dc.Close()
			return
		}
		if tcp, ok := conn.(*net.TCPConn); ok {
			_ = tcp.SetNoDelay(true)
		}
		bridgeTCPAndDC(att, conn, dc, inCh, closed, signalClosed)
	}()
}

func bridgeTCPAndDC(
	att *attemptState,
	conn net.Conn,
	dc *webrtc.DataChannel,
	inCh <-chan []byte,
	closed <-chan struct{},
	signalClosed func(),
) {
	dc.SetBufferedAmountLowThreshold(dcBufferedLowThreshold)
	lowCh := make(chan struct{}, 1)
	dc.OnBufferedAmountLow(func() {
		select {
		case lowCh <- struct{}{}:
		default:
		}
	})

	teardown := func() {
		signalClosed()
		_ = conn.Close()
		_ = dc.Close()
	}

	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		defer teardown()
		for {
			select {
			case chunk := <-inCh:
				if _, err := conn.Write(chunk); err != nil {
					return
				}
			case <-closed:
				for {
					select {
					case chunk := <-inCh:
						if _, err := conn.Write(chunk); err != nil {
							return
						}
					default:
						return
					}
				}
			}
		}
	}()

	go func() {
		defer wg.Done()
		defer teardown()
		buf := make([]byte, dcChunkBytes)
		for {
			n, err := conn.Read(buf)
			if n > 0 {
				for dc.BufferedAmount() >= dcBufferedHighThreshold {
					select {
					case <-lowCh:
					case <-closed:
						return
					}
				}
				payload := make([]byte, n)
				copy(payload, buf[:n])
				if sendErr := dc.Send(payload); sendErr != nil {
					return
				}
				att.bytesSent.Add(int64(n))
			}
			if err != nil {
				return
			}
		}
	}()

	wg.Wait()
}

func (rt *helperRuntime) handleApplySignal(req requestEnvelope) responseEnvelope {
	rt.mu.Lock()
	att := rt.attempts[req.AttemptID]
	rt.mu.Unlock()
	if att == nil {
		return responseEnvelope{ID: req.ID, OK: false, Error: "attempt not found"}
	}

	switch req.Kind {
	case "answer":
		if strings.TrimSpace(req.SDP) == "" {
			return responseEnvelope{ID: req.ID, OK: false, Error: "missing answer sdp"}
		}
		if err := att.pc.SetRemoteDescription(webrtc.SessionDescription{
			Type: webrtc.SDPTypeAnswer,
			SDP:  req.SDP,
		}); err != nil {
			return responseEnvelope{ID: req.ID, OK: false, Error: err.Error()}
		}
		att.mu.Lock()
		att.remoteDescSet = true
		queued := append([]string(nil), att.queuedCands...)
		att.queuedCands = nil
		att.mu.Unlock()
		for _, cand := range queued {
			_ = att.pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: cand})
		}
		return responseEnvelope{ID: req.ID, OK: true}
	case "candidates":
		att.mu.Lock()
		readyForCand := att.remoteDescSet
		if !readyForCand {
			for _, cand := range req.Candidates {
				if strings.TrimSpace(cand) != "" {
					att.queuedCands = append(att.queuedCands, cand)
				}
			}
			att.mu.Unlock()
			return responseEnvelope{ID: req.ID, OK: true}
		}
		att.mu.Unlock()
		for _, cand := range req.Candidates {
			if strings.TrimSpace(cand) == "" {
				continue
			}
			if err := att.pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: cand}); err != nil {
				return responseEnvelope{ID: req.ID, OK: false, Error: err.Error()}
			}
		}
		return responseEnvelope{ID: req.ID, OK: true}
	default:
		return responseEnvelope{ID: req.ID, OK: false, Error: "unsupported signal kind"}
	}
}

func (rt *helperRuntime) handleMintStreamToken(req requestEnvelope) responseEnvelope {
	rt.mu.Lock()
	att := rt.attempts[req.AttemptID]
	rt.mu.Unlock()
	if att == nil {
		return responseEnvelope{ID: req.ID, OK: false, Error: "attempt not found"}
	}
	token, port, err := att.mintStreamToken()
	if err != nil {
		return responseEnvelope{ID: req.ID, OK: false, Error: err.Error()}
	}
	return responseEnvelope{ID: req.ID, OK: true, Token: token, Port: port}
}

func (rt *helperRuntime) closeAttempt(attemptID string, reason string) {
	rt.mu.Lock()
	att := rt.attempts[attemptID]
	delete(rt.attempts, attemptID)
	rt.mu.Unlock()
	if att == nil {
		return
	}
	att.mu.Lock()
	if att.closed {
		att.mu.Unlock()
		return
	}
	att.closed = true
	if att.setupTimer != nil {
		att.setupTimer.Stop()
		att.setupTimer = nil
	}
	if att.disconnectTimer != nil {
		att.disconnectTimer.Stop()
		att.disconnectTimer = nil
	}
	ln := att.listener
	att.listener = nil
	att.tokens = nil
	pc := att.pc
	att.mu.Unlock()

	if ln != nil {
		_ = ln.Close()
	}
	if pc != nil {
		_ = pc.Close()
	}
	rt.emitEvent(eventEnvelope{Event: "closed", AttemptID: attemptID, Reason: reason})
}

func (rt *helperRuntime) handleStatus(req requestEnvelope) responseEnvelope {
	rt.mu.Lock()
	list := make([]*attemptState, 0, len(rt.attempts))
	if req.AttemptID != "" {
		if att := rt.attempts[req.AttemptID]; att != nil {
			list = append(list, att)
		}
	} else {
		for _, att := range rt.attempts {
			list = append(list, att)
		}
	}
	rt.mu.Unlock()

	statuses := make([]attemptStatus, 0, len(list))
	for _, att := range list {
		att.mu.Lock()
		isClosed := att.closed
		att.mu.Unlock()

		var liveRtt int
		if !isClosed && att.pc != nil {
			_, _, liveRtt, _ = rt.extractPairStats(att)
		}

		att.mu.Lock()
		state := "connecting"
		if att.closed {
			state = "closed"
		} else if att.ready {
			state = "connected"
		}
		rtt := att.rttMs
		if liveRtt > 0 {
			rtt = liveRtt
			att.rttMs = liveRtt
		}
		st := attemptStatus{
			AttemptID:       att.id,
			Role:            att.role,
			State:           state,
			LocalPort:       att.localPort,
			LocalCandidate:  att.localCandidate,
			RemoteCandidate: att.remoteCandidate,
			RTTMs:           rtt,
			BytesSent:       att.bytesSent.Load(),
			BytesReceived:   att.bytesReceived.Load(),
		}
		att.mu.Unlock()
		statuses = append(statuses, st)
	}
	return responseEnvelope{ID: req.ID, OK: true, Attempts: statuses}
}

func (rt *helperRuntime) closeAll() {
	rt.mu.Lock()
	ids := make([]string, 0, len(rt.attempts))
	for id := range rt.attempts {
		ids = append(ids, id)
	}
	rt.mu.Unlock()
	for _, id := range ids {
		rt.closeAttempt(id, "shutdown")
	}
}

func readLineBounded(r *bufio.Reader, maxBytes int) ([]byte, bool, error) {
	var buf []byte
	oversized := false
	for {
		frag, err := r.ReadSlice('\n')
		if !oversized {
			if len(buf)+len(frag) > maxBytes {
				oversized = true
				buf = nil
			} else if len(frag) > 0 {
				buf = append(buf, frag...)
			}
		}
		if err == nil {
			return buf, oversized, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) {
			if len(buf) > 0 || oversized {
				return buf, oversized, nil
			}
			return nil, false, io.EOF
		}
		return nil, false, err
	}
}

func (rt *helperRuntime) runCommandLoop(r io.Reader) {
	reader := bufio.NewReaderSize(r, 64*1024)
	for {
		raw, oversized, err := readLineBounded(reader, maxStdinLineBytes)
		if err != nil {
			break
		}
		if oversized {
			continue
		}
		line := strings.TrimSpace(string(raw))
		if line == "" {
			continue
		}
		var req requestEnvelope
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			continue
		}
		var resp responseEnvelope
		switch req.Cmd {
		case "startAttempt":
			resp = rt.handleStartAttempt(req)
		case "applySignal":
			resp = rt.handleApplySignal(req)
		case "mintStreamToken":
			resp = rt.handleMintStreamToken(req)
		case "cancelAttempt":
			rt.closeAttempt(req.AttemptID, "cancelled")
			resp = responseEnvelope{ID: req.ID, OK: true}
		case "status":
			resp = rt.handleStatus(req)
		default:
			resp = responseEnvelope{ID: req.ID, OK: false, Error: "unknown cmd"}
		}
		rt.writeJSON(resp)
	}
}

func main() {
	rt := newHelperRuntime()
	rt.runCommandLoop(os.Stdin)
	rt.closeAll()
}
