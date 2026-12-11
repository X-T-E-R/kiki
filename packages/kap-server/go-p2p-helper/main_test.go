package main

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestFilterStunURLsRejectsTurnAndDuplicates(t *testing.T) {
	got := filterStunURLs([]string{
		"stun:sg.example.com:3478",
		"turn:evil.example.com:3478",
		"turns:evil.example.com:5349",
		"stun:sg.example.com:3478",
		"stun:eu.example.com:3478",
	})
	if len(got) != 2 || got[0] != "stun:sg.example.com:3478" || got[1] != "stun:eu.example.com:3478" {
		t.Fatalf("unexpected stun list: %#v", got)
	}
}

func TestCandidateIPAllowedRejectsOverlayAndKeepsDirectNetworks(t *testing.T) {
	tests := []struct {
		ip            string
		allowLoopback bool
		want          bool
	}{
		{ip: "100.94.23.86", want: false},
		{ip: "fd7a:115c:a1e0::fc01:1756:52610", want: false},
		{ip: "198.18.121.72", want: false},
		{ip: "198.19.255.255", want: false},
		{ip: "192.168.61.139", want: true},
		{ip: "10.66.60.2", want: true},
		{ip: "8.8.8.8", want: true},
		{ip: "127.0.0.1", want: false},
		{ip: "127.0.0.1", allowLoopback: true, want: true},
		{ip: "169.254.1.10", want: false},
		{ip: "0.0.0.0", want: false},
	}
	for _, tt := range tests {
		if got := candidateIPAllowed(net.ParseIP(tt.ip), tt.allowLoopback); got != tt.want {
			t.Errorf("candidateIPAllowed(%s, %v) = %v, want %v", tt.ip, tt.allowLoopback, got, tt.want)
		}
	}
	if candidateIPAllowed(nil, false) {
		t.Fatal("nil IP unexpectedly accepted")
	}
}

func TestStreamTokenIsOneShot(t *testing.T) {
	att := &attemptState{id: "a1", role: "initiator", ready: true, localPort: 12345}
	tokHex, port, err := att.mintStreamToken()
	if err != nil {
		t.Fatalf("mint failed: %v", err)
	}
	if port != 12345 {
		t.Fatalf("expected port 12345, got %d", port)
	}
	raw, err := hex.DecodeString(tokHex)
	if err != nil || len(raw) != streamTokenBytes {
		t.Fatalf("invalid token hex length: %d, err=%v", len(raw), err)
	}
	wrong := make([]byte, streamTokenBytes)
	_, _ = rand.Read(wrong)
	if att.consumeStreamToken(wrong) {
		t.Fatalf("wrong token unexpectedly accepted")
	}
	if !att.consumeStreamToken(raw) {
		t.Fatalf("valid token rejected on first use")
	}
	if att.consumeStreamToken(raw) {
		t.Fatalf("one-shot token accepted on replay")
	}
}

func TestLoopbackIceDataChannelBridgeEndToEnd(t *testing.T) {
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen echo: %v", err)
	}
	defer func() { _ = echoLn.Close() }()
	echoPort := echoLn.Addr().(*net.TCPAddr).Port

	go func() {
		for {
			c, err := echoLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer func() { _ = conn.Close() }()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	t.Setenv("KIKI_P2P_ALLOW_LOOPBACK", "1")
	rtA := newHelperRuntime()
	rtB := newHelperRuntime()
	defer rtA.closeAll()
	defer rtB.closeAll()

	prA, pwA := io.Pipe()
	prB, pwB := io.Pipe()
	defer func() { _ = pwA.Close(); _ = prA.Close(); _ = pwB.Close(); _ = prB.Close() }()
	rtA.writer = bufio.NewWriterSize(pwA, 64*1024)
	rtB.writer = bufio.NewWriterSize(pwB, 64*1024)

	readyCh := make(chan int, 1)
	candFromA := make(chan string, 64)
	candFromB := make(chan string, 64)
	readEvents := func(r io.Reader, out chan<- string, recordReady bool) {
		scanner := bufio.NewScanner(r)
		for scanner.Scan() {
			var ev eventEnvelope
			if err := json.Unmarshal(scanner.Bytes(), &ev); err != nil {
				continue
			}
			if ev.Event == "candidate" && ev.Candidate != "" {
				out <- ev.Candidate
			} else if ev.Event == "ready" && recordReady && ev.LocalPort > 0 {
				select {
				case readyCh <- ev.LocalPort:
				default:
				}
			}
		}
	}
	go readEvents(prA, candFromA, true)
	go readEvents(prB, candFromB, false)

	offerResp := rtA.handleStartAttempt(requestEnvelope{
		ID:            "1",
		Cmd:           "startAttempt",
		AttemptID:     "loop-e2e",
		Role:          "initiator",
		AllowLoopback: true,
	})
	if !offerResp.OK || offerResp.SDP == "" {
		t.Fatalf("offer failed: %#v", offerResp)
	}

	answerResp := rtB.handleStartAttempt(requestEnvelope{
		ID:            "2",
		Cmd:           "startAttempt",
		AttemptID:     "loop-e2e",
		Role:          "responder",
		LoopbackPort:  echoPort,
		OfferSDP:      offerResp.SDP,
		AllowLoopback: true,
	})
	if !answerResp.OK || answerResp.SDP == "" {
		t.Fatalf("answer failed: %#v", answerResp)
	}

	applyResp := rtA.handleApplySignal(requestEnvelope{
		ID:        "3",
		Cmd:       "applySignal",
		AttemptID: "loop-e2e",
		Kind:      "answer",
		SDP:       answerResp.SDP,
	})
	if !applyResp.OK {
		t.Fatalf("apply answer failed: %#v", applyResp)
	}

	go func() {
		for cand := range candFromA {
			resp := rtB.handleApplySignal(requestEnvelope{
				ID:         "candA",
				Cmd:        "applySignal",
				AttemptID:  "loop-e2e",
				Kind:       "candidates",
				Candidates: []string{cand},
			})
			if !resp.OK {
				t.Errorf("apply candA failed: %#v", resp)
			}
		}
	}()
	go func() {
		for cand := range candFromB {
			resp := rtA.handleApplySignal(requestEnvelope{
				ID:         "candB",
				Cmd:        "applySignal",
				AttemptID:  "loop-e2e",
				Kind:       "candidates",
				Candidates: []string{cand},
			})
			if !resp.OK {
				t.Errorf("apply candB failed: %#v", resp)
			}
		}
	}()

	var bridgePort int
	select {
	case bridgePort = <-readyCh:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for loopback ICE ready event")
	}

	tokResp := rtA.handleMintStreamToken(requestEnvelope{ID: "4", Cmd: "mintStreamToken", AttemptID: "loop-e2e"})
	if !tokResp.OK || tokResp.Port != bridgePort {
		t.Fatalf("mint token failed: %#v", tokResp)
	}
	rawTok, err := hex.DecodeString(tokResp.Token)
	if err != nil || len(rawTok) != streamTokenBytes {
		t.Fatalf("bad token: %v", err)
	}

	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(bridgePort)), 3*time.Second)
	if err != nil {
		t.Fatalf("dial local bridge: %v", err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))

	payload := []byte("hello-pion-kiki-p2p-v2")
	if _, err := conn.Write(append(rawTok, payload...)); err != nil {
		t.Fatalf("write payload: %v", err)
	}
	buf := make([]byte, len(payload))
	if _, err := io.ReadFull(conn, buf); err != nil {
		t.Fatalf("read echoed payload: %v", err)
	}
	if string(buf) != string(payload) {
		t.Fatalf("echo mismatch: got %q want %q", string(buf), string(payload))
	}
}

func TestCommandLoopSurvivesOversizedLine(t *testing.T) {
	rt := newHelperRuntime()
	defer rt.closeAll()

	pr, pw := io.Pipe()
	defer func() { _ = pw.Close(); _ = pr.Close() }()
	rt.writer = bufio.NewWriterSize(pw, 64*1024)

	oversized := make([]byte, maxStdinLineBytes+128*1024)
	for i := range oversized {
		oversized[i] = 'a'
	}
	input := string(oversized) + "\n" + `{"id":"ok-after-oversized","cmd":"status"}` + "\n"

	done := make(chan struct{})
	go func() {
		defer close(done)
		rt.runCommandLoop(strings.NewReader(input))
	}()

	scanner := bufio.NewScanner(pr)
	if !scanner.Scan() {
		t.Fatalf("expected status response after oversized line")
	}
	var resp responseEnvelope
	if err := json.Unmarshal(scanner.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.ID != "ok-after-oversized" || !resp.OK {
		t.Fatalf("unexpected response: %#v", resp)
	}
	<-done
}
