package ai.easyagent.kiki;

import android.Manifest;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.WebBackForwardList;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.Certificate;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.Mac;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The shell's native surface.
 *
 * The bundled launcher (at the app origin) pairs or opens a Kiki server; that
 * server's web GUI then runs at its own origin so cookies, WebSocket, and file
 * uploads work as in a phone browser. This plugin requests camera permission
 * only on demand for QR scanning, performs pairing claims and reachability
 * probes natively without cross-origin restrictions, encrypts per-computer bearer
 * tokens with an AndroidKeyStore AES-GCM key, and verifies server identity via
 * the zero-token handshake before delivering credentials to any origin.
 */
@CapacitorPlugin(
    name = "KikiShell",
    permissions = { @Permission(strings = { Manifest.permission.CAMERA }, alias = "camera") }
)
public class KikiShellPlugin extends Plugin {

    private static final String PREFS = "kiki.shell";
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEYSTORE_ALIAS = "ai.easyagent.kiki.peerTokenKey";
    private static final String TRUSTED_ORIGIN = "trustedOrigin";
    private static final String TOKEN_PREFIX = "peerToken.v2.";
    private static final String LEGACY_TOKEN_PREFIX = "peerToken.";
    private static final String HOST_ID_PREFIX = "peerHostId.";
    private static final String GRANT_ID_PREFIX = "peerGrantId.";
    private static final String TLS_FP_PREFIX = "peerTlsFp.";
    private static final String ORIGIN_TLS_FP_PREFIX = "originTlsFp.";
    private static final String VERIFIED_ORIGINS_PREFIX = "verifiedOrigins.";
    private static final String ENDPOINTS_PREFIX = "peerEndpoints.";
    private static final String RELAYS_PREFIX = "peerRelays.";
    static final String ACTION_CHANGE_SERVER = "ai.easyagent.kiki.CHANGE_SERVER";
    private volatile String activeRelayBridgeOrigin;
    private volatile String activeRelayBridgeServerId;
    private volatile String activeRelayBridgeFingerprint;
    private PeerStreamConnector.RelayHttpsLoopbackServer activeRelayHttpBridge;
    private final java.util.concurrent.ConcurrentHashMap<String, List<String>> stagedEndpointsByKey =
        new java.util.concurrent.ConcurrentHashMap<>();
    private final java.util.concurrent.ConcurrentHashMap<String, List<String>> stagedRelaysByKey =
        new java.util.concurrent.ConcurrentHashMap<>();
    private static final SecureRandom NONCE_RANDOM = new SecureRandom();

    private volatile String pendingPairUri;
    private volatile String pendingAuthOrigin;
    private volatile String pendingAuthServerId;
    private volatile String activeAuthOrigin;
    private volatile String activeAuthServerId;
    private volatile long pendingAuthEpoch = 0;
    private volatile long documentNavEpoch = 0;
    private volatile String pendingOpenOpId;
    private volatile boolean pendingOpenCommitted = false;
    private volatile String currentDocumentNavNonce;
    private volatile String deliveredDocumentNavNonce;
    static final String PAIR_DEEPLINK_EVENT_SCRIPT = "window.dispatchEvent(new CustomEvent('kiki:pair-deeplink'));";
    static final String HOST_BACK_DISPATCH_SCRIPT =
        "(function(){try{return window.dispatchEvent(new CustomEvent('kiki:host-back',{cancelable:true}));}catch(_){return true;}})();";
    private WebViewListener shellWebViewListener;

    private static final class HandshakeResult {
        final boolean ok;
        final boolean redirected;
        final int statusCode;
        final String targetHomeId;
        final String targetHostId;
        final String targetLabel;
        final boolean mutualProofVerified;
        final boolean mutualRevokedVerified;
        final boolean mutualDisabledVerified;
        final boolean mutualInvitedVerified;
        final boolean inboundEnabled;

        HandshakeResult(
            boolean ok,
            boolean redirected,
            int statusCode,
            String targetHomeId,
            String targetHostId,
            String targetLabel,
            boolean mutualProofVerified,
            boolean mutualRevokedVerified,
            boolean mutualDisabledVerified,
            boolean mutualInvitedVerified,
            boolean inboundEnabled
        ) {
            this.ok = ok;
            this.redirected = redirected;
            this.statusCode = statusCode;
            this.targetHomeId = targetHomeId;
            this.targetHostId = targetHostId;
            this.targetLabel = targetLabel;
            this.mutualProofVerified = mutualProofVerified;
            this.mutualRevokedVerified = mutualRevokedVerified;
            this.mutualDisabledVerified = mutualDisabledVerified;
            this.mutualInvitedVerified = mutualInvitedVerified;
            this.inboundEnabled = inboundEnabled;
        }

        HandshakeResult(
            boolean ok,
            boolean redirected,
            int statusCode,
            String targetHomeId,
            String targetHostId,
            String targetLabel,
            boolean mutualProofVerified,
            boolean mutualRevokedVerified,
            boolean mutualDisabledVerified,
            boolean inboundEnabled
        ) {
            this(
                ok,
                redirected,
                statusCode,
                targetHomeId,
                targetHostId,
                targetLabel,
                mutualProofVerified,
                mutualRevokedVerified,
                mutualDisabledVerified,
                false,
                inboundEnabled
            );
        }

        HandshakeResult(
            boolean ok,
            boolean redirected,
            int statusCode,
            String targetHomeId,
            String targetHostId,
            String targetLabel,
            boolean mutualProofVerified,
            boolean mutualRevokedVerified,
            boolean mutualDisabledVerified
        ) {
            this(
                ok,
                redirected,
                statusCode,
                targetHomeId,
                targetHostId,
                targetLabel,
                mutualProofVerified,
                mutualRevokedVerified,
                mutualDisabledVerified,
                false,
                true
            );
        }

        HandshakeResult(
            boolean ok,
            boolean redirected,
            int statusCode,
            String targetHomeId,
            String targetHostId,
            String targetLabel,
            boolean mutualProofVerified
        ) {
            this(ok, redirected, statusCode, targetHomeId, targetHostId, targetLabel, mutualProofVerified, false, false, false, true);
        }

        HandshakeResult(
            boolean ok,
            boolean redirected,
            String targetHomeId,
            String targetHostId,
            String targetLabel,
            boolean mutualProofVerified
        ) {
            this(ok, redirected, ok ? 200 : 0, targetHomeId, targetHostId, targetLabel, mutualProofVerified, false, false, false, true);
        }

        HandshakeResult(boolean ok, boolean redirected, String targetHomeId, String targetHostId, String targetLabel) {
            this(ok, redirected, ok ? 200 : 0, targetHomeId, targetHostId, targetLabel, false, false, false, false, true);
        }

        String handshakeStatus() {
            if (mutualProofVerified) return "approved";
            if (mutualRevokedVerified) return "revoked";
            if (mutualDisabledVerified) return "inbound_disabled";
            if (mutualInvitedVerified) return "invited";
            return null;
        }
    }

    @Override
    public void load() {
        capturePairIntent(getActivity().getIntent());
        ensureWebViewListenersRegistered();
        getActivity()
            .getOnBackPressedDispatcher()
            .addCallback(
                getActivity(),
                new OnBackPressedCallback(true) {
                    @Override
                    public void handleOnBackPressed() {
                        WebView webView = getBridge().getWebView();
                        if (webView == null) {
                            getActivity().moveTaskToBack(true);
                            return;
                        }
                        webView.evaluateJavascript(
                            HOST_BACK_DISPATCH_SCRIPT,
                            result -> {
                                if ("false".equals(result)) {
                                    return;
                                }
                                if (webView.canGoBack() && !backLeavesServer(webView)) {
                                    invalidateCurrentDocumentNavigation();
                                    webView.goBack();
                                } else {
                                    getActivity().moveTaskToBack(true);
                                }
                            }
                        );
                    }
                }
            );
    }

    List<WebViewListener> ensureWebViewListenersRegistered() {
        if (shellWebViewListener == null) {
            shellWebViewListener =
                new WebViewListener() {
                    @Override
                    public void onPageStarted(WebView view) {
                        invalidateCurrentDocumentNavigation();
                    }

                    @Override
                    public void onPageCommitVisible(WebView view, String url) {
                        deliverCommittedToken(view, url, false);
                    }

                    @Override
                    public void onPageLoaded(WebView view) {
                        deliverCommittedToken(view, view == null ? null : view.getUrl(), true);
                    }
                };
        }
        getBridge().removeWebViewListener(shellWebViewListener);
        getBridge().addWebViewListener(shellWebViewListener);
        return Collections.singletonList(shellWebViewListener);
    }

    /** The entry just below a server's first page is the launcher: leaving it is not "back". */
    private boolean backLeavesServer(WebView webView) {
        WebBackForwardList list = webView.copyBackForwardList();
        String local = getBridge().getLocalUrl();
        String current = list.getCurrentItem() == null ? null : list.getCurrentItem().getUrl();
        if (current != null && local != null && current.startsWith(local)) {
            return true;
        }
        int previous = list.getCurrentIndex() - 1;
        if (previous < 0) return true;
        String url = list.getItemAtIndex(previous).getUrl();
        return url != null && local != null && url.startsWith(local) && current != null && !current.startsWith(local);
    }

    boolean handleWebPermissionRequest(PermissionRequest request) {
        if (request == null) {
            return false;
        }
        String localUrl = getBridge() == null ? null : getBridge().getLocalUrl();
        if (localUrl == null || localUrl.isEmpty() || request.getOrigin() == null) {
            request.deny();
            return true;
        }
        String localOrigin = originOf(Uri.parse(localUrl));
        String requestOrigin = originOf(request.getOrigin());
        if (localOrigin == null || !localOrigin.equals(requestOrigin)) {
            request.deny();
            return true;
        }
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            request.deny();
            return true;
        }
        String[] resources = request.getResources();
        if (resources == null || resources.length == 0) {
            request.deny();
            return true;
        }
        for (String resource : resources) {
            if (!PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) {
                request.deny();
                return true;
            }
        }
        request.grant(new String[] { PermissionRequest.RESOURCE_VIDEO_CAPTURE });
        return true;
    }

    @PluginMethod
    public void scanQr(PluginCall call) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "onCameraPermissionResult");
            return;
        }
        JSObject result = new JSObject();
        result.put("status", "granted");
        call.resolve(result);
    }

    @PermissionCallback
    private void onCameraPermissionResult(PluginCall call) {
        JSObject result = new JSObject();
        if (getPermissionState("camera") == PermissionState.GRANTED) {
            result.put("status", "granted");
        } else {
            result.put("status", "denied");
        }
        call.resolve(result);
    }

    @PluginMethod
    public void setAppearance(PluginCall call) {
        boolean dark = Boolean.TRUE.equals(call.getBoolean("dark", false));
        android.app.Activity activity = getActivity();
        if (activity == null) {
            call.resolve();
            return;
        }
        activity.runOnUiThread(() -> {
            android.view.Window window = activity.getWindow();
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
            controller.setAppearanceLightStatusBars(!dark);
            controller.setAppearanceLightNavigationBars(!dark);
            call.resolve();
        });
    }

    @PluginMethod
    public void readClipboard(PluginCall call) {
        JSObject result = new JSObject();
        String text = "";
        try {
            ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null && cm.hasPrimaryClip()) {
                ClipData clip = cm.getPrimaryClip();
                if (clip != null && clip.getItemCount() > 0) {
                    CharSequence raw = clip.getItemAt(0).coerceToText(getContext());
                    if (raw != null) text = raw.toString();
                }
            }
        } catch (Exception ignored) {
            /* clipboard unavailable */
        }
        result.put("text", text);
        call.resolve(result);
    }

    @PluginMethod
    public void consumePendingPair(PluginCall call) {
        String uri = pendingPairUri;
        pendingPairUri = null;
        JSObject result = new JSObject();
        if (uri != null) {
            result.put("uri", uri);
        }
        call.resolve(result);
    }

    @PluginMethod
    public void probe(PluginCall call) {
        String origin = call.getString("origin");
        String serverId = call.getString("serverId");
        String grantId = call.getString("grantId");
        String fingerprint = normalizeFingerprint(call.getString("fingerprint"));
        String expectedStatus = call.getString("expectedStatus");
        boolean expectInvited = "invited".equalsIgnoreCase(expectedStatus);
        Uri originUri = origin == null ? null : Uri.parse(origin);
        if (!isWebOrigin(originUri)) {
            JSObject invalid = new JSObject();
            invalid.put("ok", false);
            call.resolve(invalid);
            return;
        }
        String parsedOrigin = originOf(originUri);
        String resolvedFp = fingerprint != null ? fingerprint : resolvePinnedFingerprint(serverId, parsedOrigin);
        String normalizedOrigin = upgradeOriginForTlsPin(parsedOrigin, resolvedFp);
        stageRouteHints(
            serverId,
            normalizedOrigin,
            call.getString("endpointsJson"),
            call.getString("relayEndpointsJson"),
            resolvedFp
        );
        boolean pairedProbe =
            serverId != null &&
            !serverId.isEmpty() &&
            isOriginVerified(serverId, normalizedOrigin) &&
            hasStoredToken(serverId, normalizedOrigin);
        new Thread(() -> {
            JSObject result = new JSObject();
            HandshakeResult hs = (fingerprint != null && !fingerprint.isEmpty())
                ? fetchHandshake(normalizedOrigin, serverId, grantId, fingerprint)
                : fetchHandshake(normalizedOrigin, serverId, grantId);
            if (hs.redirected) {
                result.put("ok", false);
                call.resolve(result);
                return;
            }
            if (hs.ok) {
                boolean identityMatches =
                    !pairedProbe ||
                    (hs.targetHomeId != null &&
                        hs.targetHomeId.equals(serverId) &&
                        matchesStoredHostId(serverId, hs.targetHostId));
                if (pairedProbe && identityMatches && hs.mutualRevokedVerified) {
                    result.put("ok", false);
                    result.put("status", hs.statusCode);
                    result.put("reason", "pairing_revoked");
                    result.put("authRejected", true);
                    result.put("handshakeStatus", "revoked");
                    result.put("mutualProofVerified", false);
                    result.put("mutualRevokedVerified", true);
                    result.put("mutualInvitedVerified", false);
                    if (hs.targetHomeId != null && !hs.targetHomeId.isEmpty()) {
                        result.put("targetHomeId", hs.targetHomeId);
                    }
                    if (hs.targetHostId != null && !hs.targetHostId.isEmpty()) {
                        result.put("targetHostId", hs.targetHostId);
                    }
                    call.resolve(result);
                    return;
                }
                if (pairedProbe && identityMatches && (hs.mutualDisabledVerified || !hs.inboundEnabled)) {
                    result.put("ok", false);
                    result.put("status", hs.statusCode);
                    result.put("reason", "unreachable");
                    result.put("inboundEnabled", hs.inboundEnabled);
                    if (hs.mutualDisabledVerified) {
                        result.put("handshakeStatus", "inbound_disabled");
                    }
                    result.put("mutualProofVerified", false);
                    result.put("mutualDisabledVerified", hs.mutualDisabledVerified);
                    result.put("mutualInvitedVerified", false);
                    if (hs.targetHomeId != null && !hs.targetHomeId.isEmpty()) {
                        result.put("targetHomeId", hs.targetHomeId);
                    }
                    if (hs.targetHostId != null && !hs.targetHostId.isEmpty()) {
                        result.put("targetHostId", hs.targetHostId);
                    }
                    call.resolve(result);
                    return;
                }
                if (pairedProbe && identityMatches && hs.mutualInvitedVerified) {
                    result.put("ok", expectInvited);
                    result.put("status", hs.statusCode);
                    if (!expectInvited) {
                        result.put("reason", "pairing_required");
                    }
                    result.put("inboundEnabled", hs.inboundEnabled);
                    result.put("handshakeStatus", "invited");
                    result.put("mutualProofVerified", false);
                    result.put("mutualRevokedVerified", false);
                    result.put("mutualDisabledVerified", false);
                    result.put("mutualInvitedVerified", true);
                    if (hs.targetLabel != null && !hs.targetLabel.isEmpty()) {
                        result.put("targetLabel", hs.targetLabel);
                    }
                    if (hs.targetHomeId != null && !hs.targetHomeId.isEmpty()) {
                        result.put("targetHomeId", hs.targetHomeId);
                    }
                    if (hs.targetHostId != null && !hs.targetHostId.isEmpty()) {
                        result.put("targetHostId", hs.targetHostId);
                    }
                    call.resolve(result);
                    return;
                }
                if (pairedProbe && expectInvited) {
                    result.put("ok", false);
                    result.put("status", hs.statusCode);
                    result.put("reason", "pairing_required");
                    result.put("inboundEnabled", hs.inboundEnabled);
                    if (hs.handshakeStatus() != null) {
                        result.put("handshakeStatus", hs.handshakeStatus());
                    }
                    result.put("mutualProofVerified", hs.mutualProofVerified);
                    result.put("mutualRevokedVerified", false);
                    result.put("mutualDisabledVerified", false);
                    result.put("mutualInvitedVerified", false);
                    if (hs.targetLabel != null && !hs.targetLabel.isEmpty()) {
                        result.put("targetLabel", hs.targetLabel);
                    }
                    if (hs.targetHomeId != null && !hs.targetHomeId.isEmpty()) {
                        result.put("targetHomeId", hs.targetHomeId);
                    }
                    if (hs.targetHostId != null && !hs.targetHostId.isEmpty()) {
                        result.put("targetHostId", hs.targetHostId);
                    }
                    call.resolve(result);
                    return;
                }
                result.put("ok", true);
                result.put("status", hs.statusCode);
                result.put("inboundEnabled", hs.inboundEnabled);
                if (hs.handshakeStatus() != null) {
                    result.put("handshakeStatus", hs.handshakeStatus());
                }
                result.put("mutualProofVerified", hs.mutualProofVerified);
                result.put("mutualDisabledVerified", hs.mutualDisabledVerified);
                result.put("mutualInvitedVerified", hs.mutualInvitedVerified);
                if (hs.targetLabel != null && !hs.targetLabel.isEmpty()) {
                    result.put("targetLabel", hs.targetLabel);
                }
                if (hs.targetHomeId != null && !hs.targetHomeId.isEmpty()) {
                    result.put("targetHomeId", hs.targetHomeId);
                }
                if (hs.targetHostId != null && !hs.targetHostId.isEmpty()) {
                    result.put("targetHostId", hs.targetHostId);
                }
                call.resolve(result);
                return;
            }
            if (pairedProbe && (hs.statusCode == 401 || hs.statusCode == 403)) {
                if (hs.mutualInvitedVerified && expectInvited) {
                    result.put("ok", true);
                    result.put("status", hs.statusCode);
                    result.put("handshakeStatus", "invited");
                    result.put("mutualProofVerified", false);
                    result.put("mutualRevokedVerified", false);
                    result.put("mutualDisabledVerified", false);
                    result.put("mutualInvitedVerified", true);
                    call.resolve(result);
                    return;
                }
                result.put("ok", false);
                result.put("status", hs.statusCode);
                String reason = hs.mutualRevokedVerified
                    ? "pairing_revoked"
                    : (hs.mutualInvitedVerified
                        ? "pairing_required"
                        : (hs.mutualDisabledVerified ? "unreachable" : "unverified_handshake_proof"));
                result.put("reason", reason);
                result.put("authRejected", hs.mutualRevokedVerified);
                if (hs.handshakeStatus() != null) {
                    result.put("handshakeStatus", hs.handshakeStatus());
                }
                result.put("mutualProofVerified", false);
                result.put("mutualRevokedVerified", hs.mutualRevokedVerified);
                result.put("mutualDisabledVerified", hs.mutualDisabledVerified);
                result.put("mutualInvitedVerified", hs.mutualInvitedVerified);
                if (hs.mutualDisabledVerified) {
                    result.put("inboundEnabled", false);
                }
                call.resolve(result);
                return;
            }

            if (normalizedOrigin != null && (normalizedOrigin.endsWith(".kiki.peer") || "https://kiki.peer".equals(normalizedOrigin))) {
                result.put("ok", false);
                call.resolve(result);
                return;
            }
            HttpURLConnection metaConn = null;
            try {
                URL metaUrl = new URL(normalizedOrigin + "/api/meta");
                metaConn = (HttpURLConnection) metaUrl.openConnection();
                configurePinnedTls(metaConn, normalizedOrigin, serverId, fingerprint);
                metaConn.setInstanceFollowRedirects(false);
                metaConn.setRequestMethod("GET");
                metaConn.setConnectTimeout(3500);
                metaConn.setReadTimeout(3500);
                int status = metaConn.getResponseCode();
                result.put("ok", (status >= 200 && status < 300) || status == 401 || status == 403);
            } catch (Exception e) {
                result.put("ok", false);
            } finally {
                if (metaConn != null) metaConn.disconnect();
            }
            call.resolve(result);
        }).start();
    }

    @PluginMethod
    public void claimPair(PluginCall call) {
        String endpoint = call.getString("endpoint");
        String code = call.getString("code");
        String homeId = call.getString("homeId");
        String hostId = call.getString("hostId");
        String sourceLabel = call.getString("sourceLabel", "Kiki Android");
        String fingerprint = normalizeFingerprint(call.getString("fingerprint"));
        Uri endpointUri = endpoint == null ? null : Uri.parse(endpoint);
        if (!isWebOrigin(endpointUri) || code == null || code.isEmpty() || homeId == null || hostId == null) {
            JSObject invalid = new JSObject();
            invalid.put("ok", false);
            invalid.put("reason", "rejected");
            call.resolve(invalid);
            return;
        }
        String base = upgradeOriginForTlsPin(originOf(endpointUri), fingerprint);
        List<String> callEndpoints = extractEndpointsArg(call.getArray("endpoints"), fingerprint);
        List<String> callRelays = extractRelaysArg(call.getArray("relayEndpoints"));
        List<String> effectiveEndpoints = mergeCandidateEndpoints(base, callEndpoints, Collections.emptyList(), fingerprint);
        if (effectiveEndpoints.isEmpty() && (fingerprint == null || callRelays.isEmpty())) {
            JSObject invalid = new JSObject();
            invalid.put("ok", false);
            invalid.put("reason", "rejected");
            call.resolve(invalid);
            return;
        }
        new Thread(() -> {
            JSObject result = new JSObject();
            HttpURLConnection conn = null;
            PeerStreamConnector.RelayHttpsLoopbackServer tempRelayBridge = null;
            try {
                PeerStreamConnector.SelectedRoute route = PeerStreamConnector.selectRoute(
                    effectiveEndpoints,
                    callRelays,
                    fingerprint,
                    5000
                );
                String requestBase;
                if (route.viaRelay) {
                    tempRelayBridge = PeerStreamConnector.RelayHttpsLoopbackServer.start(route.relayUrl, fingerprint);
                    requestBase = tempRelayBridge.localHttpsOrigin();
                } else {
                    requestBase = route.directOrigin;
                }

                JSONObject source = new JSONObject();
                source.put("homeId", homeId);
                source.put("hostId", hostId);
                source.put("protocol", 1);

                JSONObject payload = new JSONObject();
                payload.put("code", code);
                payload.put("source", source);
                payload.put("sourceLabel", sourceLabel);
                payload.put("requestBridge", false);

                byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
                URL url = new URL(requestBase + "/api/remote-connections/pair/claim");
                conn = (HttpURLConnection) url.openConnection();
                configurePinnedTls(conn, requestBase, null, fingerprint);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(5000);
                conn.setReadTimeout(5000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("Accept", "application/json");
                conn.setRequestProperty("x-kiki-pairing-rotation", "1");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(bytes);
                }

                int status = conn.getResponseCode();
                if (status >= 300 && status < 400) {
                    result.put("ok", false);
                    result.put("reason", "rejected");
                    call.resolve(result);
                    return;
                }
                if (status < 200 || status >= 300) {
                    result.put("ok", false);
                    result.put("reason", (status >= 400 && status < 500) ? "rejected" : "unreachable");
                    call.resolve(result);
                    return;
                }

                JSONObject body = readJson(conn.getInputStream());
                JSONObject data = body == null ? null : body.optJSONObject("data");
                JSONObject target = data == null ? null : data.optJSONObject("target");
                String peerToken = data == null ? null : data.optString("peerToken", "");
                String targetHomeId = target == null ? null : target.optString("homeId", "");
                String targetHostId = target == null ? "" : target.optString("hostId", "");
                if (peerToken == null || peerToken.isEmpty() || targetHomeId == null || targetHomeId.isEmpty()) {
                    result.put("ok", false);
                    result.put("reason", "rejected");
                    call.resolve(result);
                    return;
                }

                String canonicalOrigin = !route.viaRelay && route.directOrigin != null ? route.directOrigin : base;
                String grantId = data == null ? "" : data.optString("grantId", "");

                List<String> responseRelays = extractRelaysJson(data == null ? null : data.optJSONArray("relayEndpoints"));
                List<String> finalRelays = !responseRelays.isEmpty() ? responseRelays : callRelays;
                List<String> responseEndpoints = extractEndpointsJson(data == null ? null : data.optJSONArray("endpoints"), fingerprint);
                List<String> finalEndpoints = mergeCandidateEndpoints(canonicalOrigin, effectiveEndpoints, responseEndpoints, fingerprint);

                storePeerToken(targetHomeId, canonicalOrigin, peerToken);
                recordVerifiedOrigin(targetHomeId, canonicalOrigin, targetHostId, grantId);
                savePinnedFingerprint(targetHomeId, canonicalOrigin, fingerprint);
                for (String candEp : finalEndpoints) {
                    storePeerToken(targetHomeId, candEp, peerToken);
                    recordVerifiedOrigin(targetHomeId, candEp, targetHostId, grantId);
                    savePinnedFingerprint(targetHomeId, candEp, fingerprint);
                }
                saveStoredEndpointsAndRelays(targetHomeId, finalEndpoints, finalRelays);

                result.put("ok", true);
                result.put("origin", canonicalOrigin);
                result.put("serverId", targetHomeId);
                result.put("targetHomeId", targetHomeId);
                result.put("targetHostId", targetHostId);
                result.put("targetLabel", data.optString("targetLabel", ""));
                result.put("grantId", grantId);
                result.put("revision", data.optInt("revision", 0));
                if (!finalEndpoints.isEmpty()) {
                    JSArray epArr = new JSArray();
                    for (String ep : finalEndpoints) epArr.put(ep);
                    result.put("endpoints", epArr);
                }
                if (!finalRelays.isEmpty()) {
                    JSArray relayArr = new JSArray();
                    for (String r : finalRelays) relayArr.put(r);
                    result.put("relayEndpoints", relayArr);
                }
                call.resolve(result);
            } catch (Exception e) {
                result.put("ok", false);
                result.put("reason", "unreachable");
                call.resolve(result);
            } finally {
                if (conn != null) conn.disconnect();
                if (tempRelayBridge != null) tempRelayBridge.close();
            }
        }).start();
    }

    @PluginMethod
    public void open(PluginCall call) {
        String rawOrigin = call.getString("origin");
        String rawEntry = call.getString("entry");
        String serverId = call.getString("serverId");
        String fingerprint = normalizeFingerprint(call.getString("fingerprint"));
        Uri originUri = rawOrigin == null ? null : Uri.parse(rawOrigin);
        Uri entryUri = rawEntry == null ? null : Uri.parse(rawEntry);
        if (!isWebOrigin(originUri) || entryUri == null || !rawOrigin.equals(originOf(entryUri))) {
            call.reject("invalid_origin");
            return;
        }
        String resolvedFp = fingerprint != null ? fingerprint : resolvePinnedFingerprint(serverId, rawOrigin);
        String origin = upgradeOriginForTlsPin(rawOrigin, resolvedFp);
        String entry = upgradeEntryForTlsPin(rawOrigin, rawEntry, resolvedFp);
        if (serverId == null || serverId.isEmpty()) {
            clearPendingAuth();
            clearActiveAuth();
            prefs().edit().putString(TRUSTED_ORIGIN, origin).apply();
            getBridge().getWebView().post(() -> getBridge().getWebView().loadUrl(entry));
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("origin", origin);
            call.resolve(result);
            return;
        }
        if (!isOriginVerified(serverId, origin) || !hasStoredToken(serverId, origin)) {
            clearPendingAuth();
            clearActiveAuth();
            JSObject untrusted = new JSObject();
            untrusted.put("ok", false);
            untrusted.put("reason", "pairing_required");
            call.resolve(untrusted);
            return;
        }
        String grantId = call.getString("grantId");
        String opId = call.getString("opId");
        if (resolvedFp != null && !resolvedFp.isEmpty()) {
            savePinnedFingerprint(serverId, origin, resolvedFp);
        }
        stageRouteHints(
            serverId,
            origin,
            call.getString("endpointsJson"),
            call.getString("relayEndpointsJson"),
            resolvedFp
        );
        String cleanEntry = stripTokenFromEntry(origin, entry);
        final long callEpoch;
        synchronized (this) {
            callEpoch = ++pendingAuthEpoch;
            pendingOpenOpId = (opId != null && !opId.isEmpty()) ? opId : ("open-" + callEpoch);
            pendingOpenCommitted = false;
        }
        new Thread(() -> {
            HandshakeResult hs = (resolvedFp != null && !resolvedFp.isEmpty())
                ? fetchHandshake(origin, serverId, grantId, resolvedFp)
                : fetchHandshake(origin, serverId, grantId);
            String failureReason = classifyPairedHandshakeFailure(
                hs,
                serverId,
                matchesStoredHostId(serverId, hs.targetHostId)
            );
            if (failureReason != null) {
                clearPendingAuthIfCurrent(callEpoch);
                JSObject failed = new JSObject();
                failed.put("ok", false);
                failed.put("reason", failureReason);
                if ("identity_mismatch".equals(failureReason) && hs.targetHomeId != null && !hs.targetHomeId.isEmpty()) {
                    failed.put("targetHomeId", hs.targetHomeId);
                }
                call.resolve(failed);
                return;
            }
            String[] routed = resolveNavigationTarget(origin, cleanEntry, serverId, resolvedFp);
            if (routed == null) {
                clearPendingAuthIfCurrent(callEpoch);
                JSObject failed = new JSObject();
                failed.put("ok", false);
                failed.put("reason", "unreachable");
                call.resolve(failed);
                return;
            }
            if (callEpoch != pendingAuthEpoch) {
                JSObject aborted = new JSObject();
                aborted.put("ok", false);
                aborted.put("reason", "aborted");
                call.resolve(aborted);
                return;
            }
            final String committedNavOrigin = routed[0];
            final String committedNavEntry = routed[1];
            final boolean isRelaySession = "true".equals(routed[2]);
            getBridge().getWebView().post(() -> {
                synchronized (this) {
                    if (callEpoch != pendingAuthEpoch) {
                        JSObject aborted = new JSObject();
                        aborted.put("ok", false);
                        aborted.put("reason", "aborted");
                        call.resolve(aborted);
                        return;
                    }
                    pendingOpenCommitted = true;
                    pendingAuthOrigin = committedNavOrigin;
                    pendingAuthServerId = serverId;
                    activeAuthOrigin = committedNavOrigin;
                    activeAuthServerId = serverId;
                }
                if (!isRelaySession) {
                    recordVerifiedOrigin(serverId, committedNavOrigin, hs.targetHostId, grantId);
                } else {
                    recordVerifiedOrigin(serverId, origin, hs.targetHostId, grantId);
                }
                prefs().edit().putString(TRUSTED_ORIGIN, committedNavOrigin).apply();
                ensureWebViewListenersRegistered();
                getBridge().getWebView().loadUrl(committedNavEntry);
                JSObject result = new JSObject();
                result.put("ok", true);
                result.put("origin", isRelaySession ? origin : committedNavOrigin);
                call.resolve(result);
            });
        }).start();
    }

    @PluginMethod
    public void cancelOpen(PluginCall call) {
        String opId = call.getString("opId");
        boolean cancelled = cancelPendingOpen(opId);
        JSObject result = new JSObject();
        result.put("ok", true);
        result.put("cancelled", cancelled);
        call.resolve(result);
    }

    boolean cancelPendingOpen(String opId) {
        synchronized (this) {
            if (opId == null || opId.isEmpty() || !opId.equals(pendingOpenOpId) || pendingOpenCommitted) {
                return false;
            }
            pendingAuthEpoch++;
            pendingOpenOpId = null;
            return true;
        }
    }

    @PluginMethod
    public void forgetServer(PluginCall call) {
        String serverId = call.getString("serverId");
        String origin = call.getString("origin");
        forgetServerData(serverId, origin);
        JSObject result = new JSObject();
        result.put("ok", true);
        call.resolve(result);
    }

    private void clearPendingAuth() {
        synchronized (this) {
            pendingAuthEpoch++;
            documentNavEpoch++;
            pendingOpenOpId = null;
            pendingOpenCommitted = false;
            currentDocumentNavNonce = null;
            deliveredDocumentNavNonce = null;
            pendingAuthOrigin = null;
            pendingAuthServerId = null;
        }
    }

    private void clearActiveAuth() {
        documentNavEpoch++;
        currentDocumentNavNonce = null;
        deliveredDocumentNavNonce = null;
        activeAuthOrigin = null;
        activeAuthServerId = null;
        closeWsTunnel();
    }

    private void invalidateCurrentDocumentNavigation() {
        documentNavEpoch++;
        currentDocumentNavNonce = null;
        deliveredDocumentNavNonce = null;
    }

    private void clearPendingAuthIfCurrent(long epoch) {
        synchronized (this) {
            if (pendingAuthEpoch == epoch) {
                pendingOpenOpId = null;
                pendingOpenCommitted = false;
                pendingAuthOrigin = null;
                pendingAuthServerId = null;
            }
        }
    }

    private void deliverCommittedToken(WebView view, String candidateUrl, boolean finalize) {
        if (view == null) return;
        String viewUrl = view.getUrl();
        String local = getBridge().getLocalUrl();
        if (local != null && viewUrl != null && viewUrl.startsWith(local)) {
            clearPendingAuth();
            clearActiveAuth();
            return;
        }

        String committedOrigin = viewUrl == null ? null : originOf(Uri.parse(viewUrl));
        String candidateOrigin = candidateUrl == null ? committedOrigin : originOf(Uri.parse(candidateUrl));

        String expectedOrigin = pendingAuthOrigin;
        String serverId = pendingAuthServerId;
        long expectedEpoch = pendingAuthEpoch;
        if (expectedOrigin == null || serverId == null) {
            if (
                activeAuthOrigin != null &&
                activeAuthServerId != null &&
                activeAuthOrigin.equals(committedOrigin) &&
                activeAuthOrigin.equals(candidateOrigin)
            ) {
                expectedOrigin = activeAuthOrigin;
                serverId = activeAuthServerId;
            } else {
                return;
            }
        }

        final String targetOrigin = expectedOrigin;
        final String targetServerId = serverId;
        if (
            committedOrigin == null ||
            !targetOrigin.equals(committedOrigin) ||
            !targetOrigin.equals(candidateOrigin)
        ) {
            clearPendingAuthIfCurrent(expectedEpoch);
            clearActiveAuth();
            if (local != null && (viewUrl == null || !viewUrl.startsWith(local))) {
                view.post(() -> view.loadUrl(local + "/index.html#unreachable"));
            }
            return;
        }
        if (!isOriginVerified(targetServerId, targetOrigin)) {
            clearPendingAuthIfCurrent(expectedEpoch);
            clearActiveAuth();
            return;
        }
        final long expectedDocEpoch;
        final String expectedNavNonce;
        if (!finalize || currentDocumentNavNonce == null) {
            expectedDocEpoch = ++documentNavEpoch;
            expectedNavNonce = "nav-" + expectedEpoch + "-" + expectedDocEpoch;
            currentDocumentNavNonce = expectedNavNonce;
        } else {
            expectedDocEpoch = documentNavEpoch;
            expectedNavNonce = currentDocumentNavNonce;
        }
        view.evaluateJavascript(buildDocumentNavNonceScript(targetOrigin, expectedNavNonce), null);
        new Thread(() -> {
            // Install the socket redirect before the handshake round-trip so a page that already holds
            // credentials never opens a direct wss:// socket that WebView cannot pin.
            final String wsTunnelScript = prepareWsTunnelScript(targetOrigin, targetServerId);
            if (wsTunnelScript != null) {
                view.post(() -> {
                    if (expectedDocEpoch != documentNavEpoch || !expectedNavNonce.equals(currentDocumentNavNonce)) return;
                    view.evaluateJavascript(wsTunnelScript, null);
                });
            }
            HandshakeResult hs = fetchHandshake(targetOrigin, targetServerId);
            if (
                expectedEpoch != pendingAuthEpoch ||
                expectedDocEpoch != documentNavEpoch ||
                !expectedNavNonce.equals(currentDocumentNavNonce)
            ) {
                return;
            }
            String failureReason = classifyPairedHandshakeFailure(
                hs,
                targetServerId,
                matchesStoredHostId(targetServerId, hs.targetHostId)
            );
            if (failureReason != null) {
                view.post(() -> {
                    if (
                        expectedEpoch != pendingAuthEpoch ||
                        expectedDocEpoch != documentNavEpoch ||
                        !expectedNavNonce.equals(currentDocumentNavNonce)
                    ) {
                        return;
                    }
                    // A document that already holds credentials keeps its page through a transient
                    // outage (its own offline handling takes over); an unprovisioned one would stay blank.
                    boolean provisioned = expectedNavNonce.equals(deliveredDocumentNavNonce);
                    if ("unreachable".equals(failureReason) && provisioned) {
                        clearPendingAuthIfCurrent(expectedEpoch);
                        return;
                    }
                    clearPendingAuthIfCurrent(expectedEpoch);
                    clearActiveAuth();
                    if (local != null) {
                        view.loadUrl(local + "/index.html#" + failureReason);
                    }
                });
                return;
            }
            String token = readPeerToken(targetServerId, targetOrigin);
            if (token == null || token.isEmpty()) {
                // No credential left to hand over: a tunnel prepared for it must not outlive it.
                closeWsTunnel();
                if (finalize) {
                    view.post(() -> {
                        if (
                            expectedEpoch != pendingAuthEpoch ||
                            expectedDocEpoch != documentNavEpoch ||
                            !expectedNavNonce.equals(currentDocumentNavNonce)
                        ) {
                            return;
                        }
                        clearPendingAuthIfCurrent(expectedEpoch);
                    });
                }
                return;
            }
            view.post(() -> {
                if (
                    expectedEpoch != pendingAuthEpoch ||
                    expectedDocEpoch != documentNavEpoch ||
                    !expectedNavNonce.equals(currentDocumentNavNonce)
                ) {
                    return;
                }
                if (finalize) {
                    clearPendingAuthIfCurrent(expectedEpoch);
                }
                String currentViewUrl = view.getUrl();
                String currentCommitted = currentViewUrl == null ? null : originOf(Uri.parse(currentViewUrl));
                if (!targetOrigin.equals(currentCommitted)) {
                    clearPendingAuthIfCurrent(expectedEpoch);
                    clearActiveAuth();
                    return;
                }
                if (wsTunnelScript != null) {
                    view.evaluateJavascript(wsTunnelScript, null);
                }
                view.evaluateJavascript(buildCredentialDeliveryScript(targetOrigin, token, expectedNavNonce), result -> {
                    if (!expectedNavNonce.equals(currentDocumentNavNonce)) return;
                    if ("true".equals(result)) {
                        deliveredDocumentNavNonce = expectedNavNonce;
                    } else {
                        android.util.Log.w("KikiShell", "Credential delivery was not accepted");
                    }
                });
            });
        }).start();
    }

    static String stripTokenFromEntry(String origin, String entry) {
        if (entry == null || entry.isEmpty()) return origin + "/";
        Uri parsed = Uri.parse(entry);
        if (!origin.equals(originOf(parsed))) return origin + "/";
        String fragment = parsed.getEncodedFragment();
        String nextFragment = fragment;
        if (fragment != null && (fragment.startsWith("token=") || fragment.contains("&token="))) {
            StringBuilder kept = new StringBuilder();
            for (String part : fragment.split("&")) {
                if (part.isEmpty() || part.startsWith("token=")) continue;
                if (kept.length() > 0) kept.append('&');
                kept.append(part);
            }
            nextFragment = kept.length() > 0 ? kept.toString() : null;
        }
        Uri.Builder builder = parsed.buildUpon().encodedFragment(nextFragment);
        if (parsed.getQueryParameter("token") != null) {
            builder.clearQuery();
            for (String name : parsed.getQueryParameterNames()) {
                if ("token".equals(name)) continue;
                for (String val : parsed.getQueryParameters(name)) {
                    builder.appendQueryParameter(name, val);
                }
            }
        }
        return builder.build().toString();
    }

    static String buildDocumentNavNonceScript(String expectedOrigin, String navNonce) {
        String originJson = JSONObject.quote(expectedOrigin == null ? "" : expectedOrigin);
        String nonceJson = JSONObject.quote(navNonce == null ? "" : navNonce);
        return (
            "(function(){try{if(window.location.origin!==" +
            originJson +
            ")return false;var doc=window.document||window;var n=" +
            nonceJson +
            ";if(!n)return false;try{Object.defineProperty(doc,\"__kikiShellNavNonce\",{configurable:true,enumerable:false,writable:true,value:n});}catch(e){doc.__kikiShellNavNonce=n;}return true;}catch(e){return false;}})();"
        );
    }

    static String buildCredentialDeliveryScript(String expectedOrigin, String token) {
        return buildCredentialDeliveryScript(expectedOrigin, token, "");
    }

    static String buildCredentialDeliveryScript(String expectedOrigin, String token, String expectedNavNonce) {
        String originJson = JSONObject.quote(expectedOrigin == null ? "" : expectedOrigin);
        String tokenJson = JSONObject.quote(token == null ? "" : token);
        String nonceJson = JSONObject.quote(expectedNavNonce == null ? "" : expectedNavNonce);
        return (
            "(function(){try{if(window.location.origin!==" +
            originJson +
            ")return false;var doc=window.document||window;var n=" +
            nonceJson +
            ";if(n&&doc.__kikiShellNavNonce!==n)return false;var t=" +
            tokenJson +
            ";if(!t)return false;try{var raw=window.localStorage.getItem(\"kiki.connection\");var managed=window.localStorage.getItem(\"kiki.shell.managed\")===\"1\";if(raw){var parsed=JSON.parse(raw);var pTok=parsed&&typeof parsed.token===\"string\"?parsed.token.trim():\"\";var pUrl=parsed&&typeof parsed.url===\"string\"?parsed.url.trim():\"\";if(pTok!==\"\"&&(!managed||pUrl!==\"\")){try{window.localStorage.removeItem(\"kiki.shell.managed\");}catch(e){}try{window.sessionStorage.removeItem(\"kiki.peer.token\");}catch(e){}try{delete doc.__kikiShellStagedCredential;}catch(e){}return false;}}}catch(e){return false;}" +
            "try{window.localStorage.removeItem(\"kiki.connection\");window.localStorage.removeItem(\"kiki.shell.managed\");}catch(e){}" +
            "try{window.sessionStorage.removeItem(\"kiki.peer.token\");}catch(e){}" +
            "try{if(doc.__kikiShellDeliveredNonce&&doc.__kikiShellDeliveredNonce===n)return true;}catch(e){}" +
            "try{var used=false;Object.defineProperty(doc,\"__kikiShellStagedCredential\",{configurable:true,enumerable:false,get:function(){if(used)return null;used=true;try{delete doc.__kikiShellStagedCredential;}catch(e){}return{origin:" +
            originJson +
            ",token:t};}});}catch(e){try{doc.__kikiShellStagedCredential={origin:" +
            originJson +
            ",token:t};}catch(e2){return false;}}" +
            "try{if(n){try{Object.defineProperty(doc,\"__kikiShellDeliveredNonce\",{configurable:true,enumerable:false,writable:true,value:n});}catch(e){doc.__kikiShellDeliveredNonce=n;}}}catch(e){}" +
            "try{window.dispatchEvent(new CustomEvent(\"kiki:shell-token\",{detail:{origin:" +
            originJson +
            ",token:t}}));}catch(e){}return true;}catch(e){return false;}})();"
        );
    }

    private HandshakeResult fetchHandshake(String normalizedOrigin) {
        return fetchHandshake(normalizedOrigin, null, null);
    }

    private HandshakeResult fetchHandshake(String normalizedOrigin, String serverId) {
        return fetchHandshake(normalizedOrigin, serverId, null);
    }

    static String sha256Hex(String value) {
        if (value == null || value.isEmpty()) return null;
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(64);
            for (byte b : digest) {
                sb.append(String.format("%02x", b & 0xff));
            }
            return sb.toString();
        } catch (Exception e) {
            return null;
        }
    }

    static String hmacSha256Hex(String keyAscii, String message) {
        if (keyAscii == null || keyAscii.isEmpty() || message == null) return null;
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            SecretKeySpec spec = new SecretKeySpec(keyAscii.getBytes(StandardCharsets.UTF_8), "HmacSHA256");
            mac.init(spec);
            byte[] out = mac.doFinal(message.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(64);
            for (byte b : out) {
                sb.append(String.format("%02x", b & 0xff));
            }
            return sb.toString();
        } catch (Exception e) {
            return null;
        }
    }

    static boolean constantTimeEquals(String a, String b) {
        if (a == null || b == null) return false;
        byte[] left = a.trim().toLowerCase().getBytes(StandardCharsets.UTF_8);
        byte[] right = b.trim().toLowerCase().getBytes(StandardCharsets.UTF_8);
        return left.length > 0 && MessageDigest.isEqual(left, right);
    }

    static String generateHandshakeNonce() {
        byte[] bytes = new byte[16];
        NONCE_RANDOM.nextBytes(bytes);
        StringBuilder sb = new StringBuilder(32);
        for (byte b : bytes) {
            sb.append(String.format("%02x", b & 0xff));
        }
        return sb.toString();
    }

    static String verifyHandshakeDomain(String statusHeader, String resProof, String handshakeKey, String suffix) {
        if (resProof == null || resProof.isEmpty() || handshakeKey == null || handshakeKey.isEmpty() || suffix == null) {
            return null;
        }
        if (statusHeader != null && !statusHeader.trim().isEmpty()) {
            String normalizedStatus = statusHeader.trim().toLowerCase(java.util.Locale.ROOT);
            String prefix;
            if ("approved".equals(normalizedStatus)) {
                prefix = "kiki-handshake-res-v1:";
            } else if ("revoked".equals(normalizedStatus)) {
                prefix = "kiki-handshake-revoked-v1:";
            } else if ("inbound_disabled".equals(normalizedStatus)) {
                prefix = "kiki-handshake-disabled-v1:";
            } else if ("invited".equals(normalizedStatus)) {
                prefix = "kiki-handshake-invited-v1:";
            } else {
                return null;
            }
            return constantTimeEquals(resProof, hmacSha256Hex(handshakeKey, prefix + suffix)) ? normalizedStatus : null;
        }
        if (constantTimeEquals(resProof, hmacSha256Hex(handshakeKey, "kiki-handshake-res-v1:" + suffix))) {
            return "approved";
        }
        if (constantTimeEquals(resProof, hmacSha256Hex(handshakeKey, "kiki-handshake-revoked-v1:" + suffix))) {
            return "revoked";
        }
        if (constantTimeEquals(resProof, hmacSha256Hex(handshakeKey, "kiki-handshake-disabled-v1:" + suffix))) {
            return "inbound_disabled";
        }
        if (constantTimeEquals(resProof, hmacSha256Hex(handshakeKey, "kiki-handshake-invited-v1:" + suffix))) {
            return "invited";
        }
        return null;
    }

    static String classifyPairedHandshakeFailure(HandshakeResult hs, String expectedServerId, boolean hostMatches) {
        if (hs == null || hs.redirected) return "unreachable";
        if (hs.ok) {
            if (hs.targetHomeId == null || hs.targetHomeId.isEmpty()) return "unreachable";
            if (expectedServerId == null || !expectedServerId.equals(hs.targetHomeId) || !hostMatches) {
                return "identity_mismatch";
            }
            if (hs.mutualRevokedVerified) return "pairing_revoked";
            if (hs.mutualInvitedVerified) return "pairing_required";
            if (hs.mutualDisabledVerified || !hs.inboundEnabled) return "unreachable";
            if (!hs.mutualProofVerified) return "unverified_handshake_proof";
            return null;
        }
        if (hs.statusCode == 401 || hs.statusCode == 403) {
            if (hs.mutualRevokedVerified) return "pairing_revoked";
            if (hs.mutualInvitedVerified) return "pairing_required";
            if (hs.mutualDisabledVerified) return "unreachable";
            return "unverified_handshake_proof";
        }
        return "unreachable";
    }

    private String resolveHandshakeKey(String serverId, String normalizedOrigin) {
        if (serverId == null || serverId.isEmpty() || !isOriginVerified(serverId, normalizedOrigin)) {
            return null;
        }
        String token = readPeerToken(serverId, normalizedOrigin);
        return sha256Hex(token);
    }

    private String resolveStoredHostId(String serverId) {
        if (serverId == null || serverId.isEmpty()) return "";
        String stored = prefs().getString(HOST_ID_PREFIX + serverId, null);
        return stored == null ? "" : stored;
    }

    private String resolveStoredGrantId(String serverId, String normalizedOrigin, String explicitGrantId) {
        if (explicitGrantId != null && !explicitGrantId.isEmpty()) return explicitGrantId;
        if (serverId == null || serverId.isEmpty()) return null;
        SharedPreferences sp = prefs();
        if (normalizedOrigin != null && !normalizedOrigin.isEmpty()) {
            String scoped = sp.getString(GRANT_ID_PREFIX + scopedTokenId(serverId, normalizedOrigin), null);
            if (scoped != null && !scoped.isEmpty()) return scoped;
            String legacyHttp = legacyHttpOriginForHttps(normalizedOrigin);
            if (legacyHttp != null && resolvePinnedFingerprint(serverId, normalizedOrigin) != null) {
                String legacyScoped = sp.getString(GRANT_ID_PREFIX + scopedTokenId(serverId, legacyHttp), null);
                if (legacyScoped != null && !legacyScoped.isEmpty()) return legacyScoped;
            }
        }
        return sp.getString(GRANT_ID_PREFIX + serverId, null);
    }

    private HandshakeResult fetchHandshake(String normalizedOrigin, String serverId, String explicitGrantId) {
        return fetchHandshake(normalizedOrigin, serverId, explicitGrantId, null);
    }

    private HandshakeResult fetchHandshake(
        String rawNormalizedOrigin,
        String serverId,
        String explicitGrantId,
        String explicitFingerprint
    ) {
        String effectiveFp = normalizeFingerprint(explicitFingerprint);
        if (effectiveFp == null) {
            effectiveFp = resolvePinnedFingerprint(serverId, rawNormalizedOrigin);
        }
        String normalizedOrigin = upgradeOriginForTlsPin(rawNormalizedOrigin, effectiveFp);
        if (normalizedOrigin != null && normalizedOrigin.equals(activeRelayBridgeOrigin)) {
            return fetchHandshakeOverTarget(normalizedOrigin, normalizedOrigin, serverId, explicitGrantId, effectiveFp);
        }
        List<String> candidateEndpoints = effectiveEndpointsFor(serverId, normalizedOrigin, effectiveFp);
        List<String> candidateRelays = effectiveRelaysFor(serverId, normalizedOrigin);
        if (
            (!candidateRelays.isEmpty() && effectiveFp != null) ||
            candidateEndpoints.size() > 1 ||
            PeerStreamConnector.isSyntheticRelayOrigin(normalizedOrigin)
        ) {
            PeerStreamConnector.RelayHttpsLoopbackServer tempBridge = null;
            try {
                PeerStreamConnector.SelectedRoute route = PeerStreamConnector.selectRoute(
                    candidateEndpoints,
                    candidateRelays,
                    effectiveFp,
                    4500
                );
                String targetBase;
                if (route.viaRelay) {
                    tempBridge = PeerStreamConnector.RelayHttpsLoopbackServer.start(route.relayUrl, effectiveFp);
                    targetBase = tempBridge.localHttpsOrigin();
                } else {
                    targetBase = route.directOrigin;
                }
                return fetchHandshakeOverTarget(targetBase, normalizedOrigin, serverId, explicitGrantId, effectiveFp);
            } catch (Exception ignored) {
                return new HandshakeResult(false, false, 0, "", "", "", false, false, false, false, true);
            } finally {
                if (tempBridge != null) tempBridge.close();
            }
        }
        return fetchHandshakeOverTarget(normalizedOrigin, normalizedOrigin, serverId, explicitGrantId, effectiveFp);
    }

    private void stageRouteHints(
        String serverId,
        String origin,
        String endpointsJson,
        String relaysJson,
        String resolvedFp
    ) {
        String key = (serverId != null && !serverId.isEmpty()) ? serverId : (origin == null ? "" : origin);
        if (key.isEmpty()) return;
        List<String> parsedEndpoints = Collections.emptyList();
        if (endpointsJson != null && !endpointsJson.isEmpty()) {
            try {
                parsedEndpoints = extractEndpointsJson(new JSONArray(endpointsJson), resolvedFp);
            } catch (Exception ignored) {
            }
        }
        List<String> parsedRelays = Collections.emptyList();
        if (relaysJson != null && !relaysJson.isEmpty()) {
            try {
                parsedRelays = extractRelaysJson(new JSONArray(relaysJson));
            } catch (Exception ignored) {
            }
        }
        if (!parsedEndpoints.isEmpty()) {
            stagedEndpointsByKey.put(key, parsedEndpoints);
        }
        if (!parsedRelays.isEmpty()) {
            stagedRelaysByKey.put(key, parsedRelays);
        }
        if (serverId != null && !serverId.isEmpty() && (!parsedEndpoints.isEmpty() || !parsedRelays.isEmpty())) {
            List<String> mergedEp = mergeCandidateEndpoints(origin, parsedEndpoints, loadStoredEndpoints(serverId), resolvedFp);
            List<String> mergedRelays = !parsedRelays.isEmpty() ? parsedRelays : loadStoredRelays(serverId);
            saveStoredEndpointsAndRelays(serverId, mergedEp, mergedRelays);
        }
    }

    private List<String> effectiveEndpointsFor(String serverId, String origin, String resolvedFp) {
        String key = (serverId != null && !serverId.isEmpty()) ? serverId : (origin == null ? "" : origin);
        List<String> staged = key.isEmpty() ? Collections.emptyList() : stagedEndpointsByKey.getOrDefault(key, Collections.emptyList());
        return mergeCandidateEndpoints(origin, staged, loadStoredEndpoints(serverId), resolvedFp);
    }

    private List<String> effectiveRelaysFor(String serverId, String origin) {
        String key = (serverId != null && !serverId.isEmpty()) ? serverId : (origin == null ? "" : origin);
        List<String> staged = key.isEmpty() ? Collections.emptyList() : stagedRelaysByKey.getOrDefault(key, Collections.emptyList());
        return !staged.isEmpty() ? staged : loadStoredRelays(serverId);
    }

    private String[] resolveNavigationTarget(String origin, String cleanEntry, String serverId, String resolvedFp) {
        List<String> effectiveEndpoints = effectiveEndpointsFor(serverId, origin, resolvedFp);
        List<String> effectiveRelays = effectiveRelaysFor(serverId, origin);
        if (effectiveRelays.isEmpty() && effectiveEndpoints.size() <= 1 && !PeerStreamConnector.isSyntheticRelayOrigin(origin)) {
            closeRelayHttpBridge();
            return new String[] { origin, cleanEntry, "false" };
        }
        try {
            PeerStreamConnector.SelectedRoute selectedRoute =
                PeerStreamConnector.selectRoute(effectiveEndpoints, effectiveRelays, resolvedFp, 4500);
            if (selectedRoute.viaRelay) {
                PeerStreamConnector.RelayHttpsLoopbackServer bridge = ensureRelayHttpBridge(
                    serverId,
                    selectedRoute.relayUrl,
                    resolvedFp
                );
                if (bridge == null) return null;
                String navOrigin = bridge.localHttpsOrigin();
                String suffix = cleanEntry.startsWith(origin) ? cleanEntry.substring(origin.length()) : "/";
                String navEntry = navOrigin + (suffix.isEmpty() ? "/" : suffix);
                return new String[] { navOrigin, navEntry, "true" };
            }
            closeRelayHttpBridge();
            if (selectedRoute.directOrigin != null && !selectedRoute.directOrigin.equals(origin)) {
                String navOrigin = selectedRoute.directOrigin;
                String suffix = cleanEntry.startsWith(origin) ? cleanEntry.substring(origin.length()) : "/";
                String navEntry = navOrigin + (suffix.isEmpty() ? "/" : suffix);
                return new String[] { navOrigin, navEntry, "false" };
            }
            return new String[] { origin, cleanEntry, "false" };
        } catch (Exception e) {
            return null;
        }
    }

    private HandshakeResult fetchHandshakeOverTarget(
        String connectionOrigin,
        String logicalOrigin,
        String serverId,
        String explicitGrantId,
        String effectiveFp
    ) {
        HttpURLConnection conn = null;
        try {
            URL handshakeUrl = new URL(connectionOrigin + "/api/remote-connections/handshake");
            conn = (HttpURLConnection) handshakeUrl.openConnection();
            configurePinnedTls(conn, connectionOrigin, serverId, effectiveFp);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(3500);
            conn.setReadTimeout(3500);
            conn.setRequestProperty("Accept", "application/json");
            String handshakeKey = resolveHandshakeKey(serverId, logicalOrigin);
            String nonce = null;
            if (handshakeKey != null && !handshakeKey.isEmpty()) {
                nonce = generateHandshakeNonce();
                String reqProof = hmacSha256Hex(handshakeKey, "kiki-handshake-req-v1:" + nonce);
                if (reqProof != null && !reqProof.isEmpty()) {
                    conn.setRequestProperty("x-kiki-handshake-nonce", nonce);
                    conn.setRequestProperty("x-kiki-handshake-proof", reqProof);
                    String grantId = resolveStoredGrantId(serverId, logicalOrigin, explicitGrantId);
                    if (grantId != null && !grantId.isEmpty()) {
                        conn.setRequestProperty("x-kiki-handshake-grant", grantId);
                    }
                }
            }
            int code = conn.getResponseCode();
            if (code >= 300 && code < 400) {
                return new HandshakeResult(false, true, code, "", "", "", false, false, false, false, true);
            }
            String resProof = conn.getHeaderField("x-kiki-handshake-proof");
            String resStatus = conn.getHeaderField("x-kiki-handshake-status");
            if (code >= 200 && code < 300) {
                JSONObject body = readJson(conn.getInputStream());
                JSONObject data = body == null ? null : body.optJSONObject("data");
                JSONObject target = data == null ? null : data.optJSONObject("identity");
                if (target == null && data != null) target = data.optJSONObject("target");
                String label = data == null ? "" : data.optString("targetLabel", "");
                String homeId = target == null ? "" : target.optString("homeId", "");
                String hostId = target == null ? "" : target.optString("hostId", "");
                boolean inboundEnabled = data == null || data.optBoolean("inboundEnabled", true);
                String verifiedStatus = null;
                if (handshakeKey != null && nonce != null && !homeId.isEmpty()) {
                    String suffix = nonce + ":" + homeId + ":" + hostId;
                    verifiedStatus = verifyHandshakeDomain(resStatus, resProof, handshakeKey, suffix);
                }
                return new HandshakeResult(
                    true,
                    false,
                    code,
                    homeId,
                    hostId,
                    label,
                    "approved".equals(verifiedStatus),
                    "revoked".equals(verifiedStatus),
                    "inbound_disabled".equals(verifiedStatus),
                    "invited".equals(verifiedStatus),
                    inboundEnabled
                );
            }
            String verifiedStatus = null;
            if ((code == 401 || code == 403) && handshakeKey != null && nonce != null && serverId != null && !serverId.isEmpty()) {
                String storedHostId = resolveStoredHostId(serverId);
                String suffix = nonce + ":" + serverId + ":" + storedHostId;
                verifiedStatus = verifyHandshakeDomain(resStatus, resProof, handshakeKey, suffix);
                if (verifiedStatus == null && !storedHostId.isEmpty()) {
                    verifiedStatus = verifyHandshakeDomain(resStatus, resProof, handshakeKey, nonce + ":" + serverId + ":");
                }
            }
            boolean mutualRevoked = "revoked".equals(verifiedStatus);
            boolean mutualDisabled = "inbound_disabled".equals(verifiedStatus);
            boolean mutualInvited = "invited".equals(verifiedStatus);
            return new HandshakeResult(
                false,
                false,
                code,
                "",
                "",
                "",
                false,
                mutualRevoked,
                mutualDisabled,
                mutualInvited,
                !mutualDisabled
            );
        } catch (Exception ignored) {
            /* unreachable or non-JSON */
        } finally {
            if (conn != null) conn.disconnect();
        }
        return new HandshakeResult(false, false, 0, "", "", "", false, false, false, false, true);
    }

    private static String scopedTokenId(String serverId, String origin) {
        return (origin == null || origin.isEmpty()) ? serverId : (serverId + "@" + origin);
    }

    private boolean hasStoredToken(String serverId, String origin) {
        if (serverId == null || serverId.isEmpty()) return false;
        SharedPreferences sp = prefs();
        String scoped = scopedTokenId(serverId, origin);
        if (sp.contains(TOKEN_PREFIX + scoped)) return true;
        String legacyHttp = legacyHttpOriginForHttps(origin);
        if (legacyHttp != null && resolvePinnedFingerprint(serverId, origin) != null) {
            if (sp.contains(TOKEN_PREFIX + scopedTokenId(serverId, legacyHttp))) return true;
        }
        return sp.contains(TOKEN_PREFIX + serverId) || sp.contains(LEGACY_TOKEN_PREFIX + serverId);
    }

    private boolean matchesStoredHostId(String serverId, String candidateHostId) {
        String storedHostId = prefs().getString(HOST_ID_PREFIX + serverId, null);
        if (storedHostId == null || storedHostId.isEmpty()) return true;
        if (candidateHostId == null || candidateHostId.isEmpty()) return true;
        return storedHostId.equals(candidateHostId);
    }

    private boolean isOriginVerified(String serverId, String origin) {
        if (
            serverId != null &&
            origin != null &&
            origin.equals(activeRelayBridgeOrigin) &&
            serverId.equals(activeRelayBridgeServerId)
        ) {
            return true;
        }
        SharedPreferences sp = prefs();
        Set<String> set = sp.getStringSet(VERIFIED_ORIGINS_PREFIX + serverId, null);
        if (set == null) return false;
        if (set.contains(origin)) return true;
        String legacyHttp = legacyHttpOriginForHttps(origin);
        if (legacyHttp != null && set.contains(legacyHttp) && resolvePinnedFingerprint(serverId, origin) != null) {
            Set<String> migrated = new HashSet<>(set);
            migrated.remove(legacyHttp);
            migrated.add(origin);
            sp.edit().putStringSet(VERIFIED_ORIGINS_PREFIX + serverId, migrated).apply();
            return true;
        }
        return false;
    }

    private void recordVerifiedOrigin(String serverId, String origin, String hostId) {
        recordVerifiedOrigin(serverId, origin, hostId, null);
    }

    private void recordVerifiedOrigin(String serverId, String origin, String hostId, String grantId) {
        if (serverId == null || serverId.isEmpty() || origin == null || origin.isEmpty()) return;
        SharedPreferences sp = prefs();
        Set<String> existing = sp.getStringSet(VERIFIED_ORIGINS_PREFIX + serverId, null);
        Set<String> updated = existing == null ? new HashSet<>() : new HashSet<>(existing);
        updated.add(origin);
        SharedPreferences.Editor editor = sp.edit().putStringSet(VERIFIED_ORIGINS_PREFIX + serverId, updated);
        if (hostId != null && !hostId.isEmpty()) {
            editor.putString(HOST_ID_PREFIX + serverId, hostId);
        }
        if (grantId != null && !grantId.isEmpty()) {
            editor.putString(GRANT_ID_PREFIX + serverId, grantId);
            editor.putString(GRANT_ID_PREFIX + scopedTokenId(serverId, origin), grantId);
        }
        editor.apply();
    }

    private void removeVerifiedOrigin(String serverId, String origin) {
        if (serverId == null || serverId.isEmpty() || origin == null || origin.isEmpty()) return;
        SharedPreferences sp = prefs();
        Set<String> existing = sp.getStringSet(VERIFIED_ORIGINS_PREFIX + serverId, null);
        if (existing == null || !existing.contains(origin)) return;
        Set<String> updated = new HashSet<>(existing);
        updated.remove(origin);
        sp.edit().putStringSet(VERIFIED_ORIGINS_PREFIX + serverId, updated).apply();
    }

    private void forgetServerData(String serverId, String origin) {
        clearPendingAuth();
        clearActiveAuth();
        SharedPreferences sp = prefs();
        SharedPreferences.Editor editor = sp.edit();
        String trusted = sp.getString(TRUSTED_ORIGIN, null);
        if (serverId != null && !serverId.isEmpty()) {
            Set<String> verified = sp.getStringSet(VERIFIED_ORIGINS_PREFIX + serverId, null);
            if (verified != null) {
                for (String vOrigin : verified) {
                    editor.remove(TOKEN_PREFIX + scopedTokenId(serverId, vOrigin));
                    editor.remove(GRANT_ID_PREFIX + scopedTokenId(serverId, vOrigin));
                    editor.remove(TLS_FP_PREFIX + scopedTokenId(serverId, vOrigin));
                    editor.remove(ORIGIN_TLS_FP_PREFIX + vOrigin);
                    String legacyV = legacyHttpOriginForHttps(vOrigin);
                    if (legacyV != null) {
                        editor.remove(TOKEN_PREFIX + scopedTokenId(serverId, legacyV));
                        editor.remove(GRANT_ID_PREFIX + scopedTokenId(serverId, legacyV));
                        editor.remove(TLS_FP_PREFIX + scopedTokenId(serverId, legacyV));
                        editor.remove(ORIGIN_TLS_FP_PREFIX + legacyV);
                        if (legacyV.equals(trusted)) {
                            editor.remove(TRUSTED_ORIGIN);
                        }
                    }
                }
                if (trusted != null && verified.contains(trusted)) {
                    editor.remove(TRUSTED_ORIGIN);
                }
            }
            if (origin != null && !origin.isEmpty()) {
                editor.remove(TOKEN_PREFIX + scopedTokenId(serverId, origin));
                editor.remove(GRANT_ID_PREFIX + scopedTokenId(serverId, origin));
                editor.remove(TLS_FP_PREFIX + scopedTokenId(serverId, origin));
                editor.remove(ORIGIN_TLS_FP_PREFIX + origin);
                String legacyO = legacyHttpOriginForHttps(origin);
                if (legacyO != null) {
                    editor.remove(TOKEN_PREFIX + scopedTokenId(serverId, legacyO));
                    editor.remove(GRANT_ID_PREFIX + scopedTokenId(serverId, legacyO));
                    editor.remove(TLS_FP_PREFIX + scopedTokenId(serverId, legacyO));
                    editor.remove(ORIGIN_TLS_FP_PREFIX + legacyO);
                    if (legacyO.equals(trusted)) {
                        editor.remove(TRUSTED_ORIGIN);
                    }
                }
            }
            editor
                .remove(TOKEN_PREFIX + serverId)
                .remove(LEGACY_TOKEN_PREFIX + serverId)
                .remove(HOST_ID_PREFIX + serverId)
                .remove(GRANT_ID_PREFIX + serverId)
                .remove(VERIFIED_ORIGINS_PREFIX + serverId)
                .remove(ENDPOINTS_PREFIX + serverId)
                .remove(RELAYS_PREFIX + serverId);
        }
        if (origin != null && !origin.isEmpty()) {
            String legacyO = legacyHttpOriginForHttps(origin);
            if (origin.equals(trusted) || (legacyO != null && legacyO.equals(trusted))) {
                editor.remove(TRUSTED_ORIGIN);
            }
        }
        if ((serverId == null || serverId.isEmpty()) && origin != null && !origin.isEmpty()) {
            editor.remove(ORIGIN_TLS_FP_PREFIX + origin);
            String legacyO = legacyHttpOriginForHttps(origin);
            if (legacyO != null) {
                editor.remove(ORIGIN_TLS_FP_PREFIX + legacyO);
            }
        }
        editor.apply();
    }

    static String normalizeFingerprint(String raw) {
        if (raw == null) return null;
        String clean = raw.trim().toLowerCase(java.util.Locale.ROOT);
        if (clean.length() != 64) return null;
        for (int i = 0; i < 64; i++) {
            char c = clean.charAt(i);
            boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!hex) return null;
        }
        return clean;
    }

    static String upgradeOriginForTlsPin(String origin, String rawFingerprint) {
        if (origin == null || normalizeFingerprint(rawFingerprint) == null) return origin;
        Uri uri = Uri.parse(origin);
        if (!isWebOrigin(uri) || !"http".equalsIgnoreCase(uri.getScheme())) return origin;
        String host = uri.getHost();
        if (host.contains(":")) host = "[" + host + "]";
        int port = uri.getPort() > 0 ? uri.getPort() : 80;
        String lowerHost = host.toLowerCase(java.util.Locale.ROOT);
        return port == 443 ? ("https://" + lowerHost) : ("https://" + lowerHost + ":" + port);
    }

    static String legacyHttpOriginForHttps(String origin) {
        if (origin == null || origin.isEmpty()) return null;
        Uri uri = Uri.parse(origin);
        if (!isWebOrigin(uri) || !"https".equalsIgnoreCase(uri.getScheme())) return null;
        String host = uri.getHost();
        if (host.contains(":")) host = "[" + host + "]";
        String lowerHost = host.toLowerCase(java.util.Locale.ROOT);
        int port = uri.getPort() > 0 ? uri.getPort() : 443;
        return port == 80 ? ("http://" + lowerHost) : ("http://" + lowerHost + ":" + port);
    }

    static String upgradeEntryForTlsPin(String rawOrigin, String rawEntry, String rawFingerprint) {
        if (rawOrigin == null || normalizeFingerprint(rawFingerprint) == null) return rawEntry;
        String upgradedOrigin = upgradeOriginForTlsPin(rawOrigin, rawFingerprint);
        if (upgradedOrigin.equals(rawOrigin)) return rawEntry;
        if (rawEntry != null && rawEntry.startsWith(rawOrigin)) {
            return upgradedOrigin + rawEntry.substring(rawOrigin.length());
        }
        return upgradedOrigin + "/";
    }

    static String certificateSpkiSha256Hex(Certificate cert) {
        if (cert == null || cert.getPublicKey() == null) return null;
        byte[] encoded = cert.getPublicKey().getEncoded();
        if (encoded == null || encoded.length == 0) return null;
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(encoded);
            StringBuilder sb = new StringBuilder(64);
            for (byte b : digest) {
                sb.append(String.format("%02x", b & 0xff));
            }
            return sb.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private void savePinnedFingerprint(String serverId, String origin, String rawFingerprint) {
        String fp = normalizeFingerprint(rawFingerprint);
        if (fp == null || serverId == null || serverId.isEmpty() || origin == null || origin.isEmpty()) return;
        prefs()
            .edit()
            .putString(TLS_FP_PREFIX + scopedTokenId(serverId, origin), fp)
            .putString(ORIGIN_TLS_FP_PREFIX + origin, fp)
            .apply();
    }

    private String resolvePinnedFingerprint(String serverId, String origin) {
        if (origin == null || origin.isEmpty()) return null;
        if (
            origin.equals(activeRelayBridgeOrigin) &&
            activeRelayBridgeFingerprint != null &&
            (serverId == null || serverId.isEmpty() || serverId.equals(activeRelayBridgeServerId))
        ) {
            return activeRelayBridgeFingerprint;
        }
        SharedPreferences sp = prefs();
        if (serverId != null && !serverId.isEmpty()) {
            String scoped = normalizeFingerprint(sp.getString(TLS_FP_PREFIX + scopedTokenId(serverId, origin), null));
            if (scoped != null) return scoped;
        }
        String direct = normalizeFingerprint(sp.getString(ORIGIN_TLS_FP_PREFIX + origin, null));
        if (direct != null) return direct;
        String legacyHttp = legacyHttpOriginForHttps(origin);
        if (legacyHttp != null) {
            String migrated = null;
            if (serverId != null && !serverId.isEmpty()) {
                migrated = normalizeFingerprint(sp.getString(TLS_FP_PREFIX + scopedTokenId(serverId, legacyHttp), null));
            }
            if (migrated == null) {
                migrated = normalizeFingerprint(sp.getString(ORIGIN_TLS_FP_PREFIX + legacyHttp, null));
            }
            if (migrated != null) {
                if (serverId != null && !serverId.isEmpty()) {
                    savePinnedFingerprint(serverId, origin, migrated);
                } else {
                    sp.edit().putString(ORIGIN_TLS_FP_PREFIX + origin, migrated).apply();
                }
                return migrated;
            }
        }
        return null;
    }

    private void configurePinnedTls(HttpURLConnection conn, String origin, String serverId, String explicitFingerprint) {
        if (!(conn instanceof HttpsURLConnection)) return;
        String expected = normalizeFingerprint(explicitFingerprint);
        if (expected == null) {
            expected = resolvePinnedFingerprint(serverId, origin);
        }
        if (expected == null) return;
        final String pinnedFp = expected;
        try {
            SSLContext ctx = pinnedSslContext(pinnedFp);
            HttpsURLConnection httpsConn = (HttpsURLConnection) conn;
            if (origin != null && origin.startsWith("https://127.0.0.1:")) {
                httpsConn.setSSLSocketFactory(
                    new PeerStreamConnector.PinnedPeerSslSocketFactory(
                        ctx.getSocketFactory(),
                        cert -> constantTimeEquals(certificateSpkiSha256Hex(cert), pinnedFp)
                    )
                );
            } else {
                httpsConn.setSSLSocketFactory(ctx.getSocketFactory());
            }
            httpsConn.setHostnameVerifier((hostname, session) -> {
                try {
                    Certificate[] certs = session.getPeerCertificates();
                    if (certs == null || certs.length == 0) return false;
                    return constantTimeEquals(certificateSpkiSha256Hex(certs[0]), pinnedFp);
                } catch (Exception e) {
                    return false;
                }
            });
        } catch (Exception ignored) {
            /* keep default TLS context on failure */
        }
    }

    /** TLS context that trusts exactly the server whose leaf SPKI SHA-256 equals {@code pinnedFp}. */
    static SSLContext pinnedSslContext(final String pinnedFp) throws Exception {
        X509TrustManager tm = new X509TrustManager() {
            @Override
            public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                throw new CertificateException("Client certificates are not supported");
            }

            @Override
            public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                if (chain == null || chain.length == 0) {
                    throw new CertificateException("Empty server certificate chain");
                }
                String actual = certificateSpkiSha256Hex(chain[0]);
                if (!constantTimeEquals(actual, pinnedFp)) {
                    throw new CertificateException("SPKI fingerprint mismatch");
                }
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return new X509Certificate[0];
            }
        };
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, new TrustManager[] { tm }, null);
        return ctx;
    }

    private synchronized PeerStreamConnector.RelayHttpsLoopbackServer ensureRelayHttpBridge(
        String serverId,
        String relayUrl,
        String rawFp
    ) {
        String cleanFp = normalizeFingerprint(rawFp);
        if (cleanFp == null || relayUrl == null || relayUrl.isEmpty()) {
            closeRelayHttpBridge();
            return null;
        }
        if (activeRelayHttpBridge != null && activeRelayHttpBridge.matches(relayUrl, cleanFp)) {
            activeRelayBridgeServerId = serverId;
            return activeRelayHttpBridge;
        }
        closeRelayHttpBridge();
        try {
            activeRelayHttpBridge = PeerStreamConnector.RelayHttpsLoopbackServer.start(relayUrl, cleanFp);
            activeRelayBridgeOrigin = activeRelayHttpBridge.localHttpsOrigin();
            activeRelayBridgeServerId = serverId;
            activeRelayBridgeFingerprint = cleanFp;
        } catch (Exception e) {
            activeRelayHttpBridge = null;
            activeRelayBridgeOrigin = null;
            activeRelayBridgeServerId = null;
            activeRelayBridgeFingerprint = null;
        }
        return activeRelayHttpBridge;
    }

    private synchronized void closeRelayHttpBridge() {
        if (activeRelayHttpBridge != null) {
            activeRelayHttpBridge.close();
            activeRelayHttpBridge = null;
        }
        activeRelayBridgeOrigin = null;
        activeRelayBridgeServerId = null;
        activeRelayBridgeFingerprint = null;
    }

    private List<String> extractEndpointsArg(JSArray arr, String rawFp) {
        if (arr == null || arr.length() == 0) return Collections.emptyList();
        List<String> out = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            String item = arr.optString(i, null);
            if (item == null || item.isEmpty()) continue;
            Uri u = Uri.parse(item);
            if (!isWebOrigin(u)) continue;
            String upgraded = upgradeOriginForTlsPin(originOf(u), rawFp);
            if (!PeerStreamConnector.isSyntheticRelayOrigin(upgraded) && !out.contains(upgraded)) {
                out.add(upgraded);
            }
        }
        return out;
    }

    private List<String> extractEndpointsJson(JSONArray arr, String rawFp) {
        if (arr == null || arr.length() == 0) return Collections.emptyList();
        List<String> out = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            String item = arr.optString(i, null);
            if (item == null || item.isEmpty()) continue;
            Uri u = Uri.parse(item);
            if (!isWebOrigin(u)) continue;
            String upgraded = upgradeOriginForTlsPin(originOf(u), rawFp);
            if (!PeerStreamConnector.isSyntheticRelayOrigin(upgraded) && !out.contains(upgraded)) {
                out.add(upgraded);
            }
        }
        return out;
    }

    private List<String> extractRelaysArg(JSArray arr) {
        if (arr == null || arr.length() == 0) return Collections.emptyList();
        List<String> out = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            String norm = PeerStreamConnector.normalizeRelayEndpoint(arr.optString(i, null));
            if (norm != null && !out.contains(norm)) out.add(norm);
        }
        return out;
    }

    private List<String> extractRelaysJson(JSONArray arr) {
        if (arr == null || arr.length() == 0) return Collections.emptyList();
        List<String> out = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            String norm = PeerStreamConnector.normalizeRelayEndpoint(arr.optString(i, null));
            if (norm != null && !out.contains(norm)) out.add(norm);
        }
        return out;
    }

    private List<String> mergeCandidateEndpoints(
        String primaryOrigin,
        List<String> first,
        List<String> second,
        String rawFp
    ) {
        List<String> out = new ArrayList<>();
        if (primaryOrigin != null && !primaryOrigin.isEmpty() && !PeerStreamConnector.isSyntheticRelayOrigin(primaryOrigin)) {
            out.add(upgradeOriginForTlsPin(primaryOrigin, rawFp));
        }
        if (first != null) {
            for (String ep : first) {
                String up = upgradeOriginForTlsPin(ep, rawFp);
                if (up != null && !PeerStreamConnector.isSyntheticRelayOrigin(up) && !out.contains(up)) out.add(up);
            }
        }
        if (second != null) {
            for (String ep : second) {
                String up = upgradeOriginForTlsPin(ep, rawFp);
                if (up != null && !PeerStreamConnector.isSyntheticRelayOrigin(up) && !out.contains(up)) out.add(up);
            }
        }
        return out;
    }

    private void saveStoredEndpointsAndRelays(String serverId, List<String> endpoints, List<String> relays) {
        if (serverId == null || serverId.isEmpty()) return;
        SharedPreferences.Editor editor = prefs().edit();
        if (endpoints != null && !endpoints.isEmpty()) {
            JSONArray epJson = new JSONArray();
            for (String ep : endpoints) epJson.put(ep);
            editor.putString(ENDPOINTS_PREFIX + serverId, epJson.toString());
        }
        if (relays != null && !relays.isEmpty()) {
            JSONArray relayJson = new JSONArray();
            for (String r : relays) relayJson.put(r);
            editor.putString(RELAYS_PREFIX + serverId, relayJson.toString());
        }
        editor.apply();
    }

    private List<String> loadStoredEndpoints(String serverId) {
        if (serverId == null || serverId.isEmpty()) return Collections.emptyList();
        String raw = prefs().getString(ENDPOINTS_PREFIX + serverId, null);
        if (raw == null || raw.isEmpty()) return Collections.emptyList();
        try {
            return extractEndpointsJson(new JSONArray(raw), null);
        } catch (Exception e) {
            return Collections.emptyList();
        }
    }

    private List<String> loadStoredRelays(String serverId) {
        if (serverId == null || serverId.isEmpty()) return Collections.emptyList();
        String raw = prefs().getString(RELAYS_PREFIX + serverId, null);
        if (raw == null || raw.isEmpty()) return Collections.emptyList();
        try {
            return extractRelaysJson(new JSONArray(raw));
        } catch (Exception e) {
            return Collections.emptyList();
        }
    }

    private PinnedWsTunnel wsTunnel;

    private synchronized void closeWsTunnel() {
        if (wsTunnel != null) {
            wsTunnel.close();
            wsTunnel = null;
        }
        closeRelayHttpBridge();
    }

    /**
     * WebView never routes {@code wss://} handshakes through {@code onReceivedSslError}, so a self-signed
     * pinned origin gets a loopback {@link PinnedWsTunnel} plus a page script that redirects its sockets.
     */
    private String prepareWsTunnelScript(String origin, String serverId) {
        PinnedWsTunnel tunnel = ensureWsTunnel(origin, serverId);
        return tunnel == null ? null : buildWsTunnelScript(origin, tunnel.localUrl());
    }

    private synchronized PinnedWsTunnel ensureWsTunnel(String origin, String serverId) {
        Uri uri = origin == null ? null : Uri.parse(origin);
        if (uri == null || !"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getHost().isEmpty()) {
            closeWsTunnel();
            return null;
        }
        final String fp = resolvePinnedFingerprint(serverId, origin);
        if (fp == null) {
            closeWsTunnel();
            return null;
        }
        String key = origin + "|" + fp;
        if (wsTunnel != null && wsTunnel.matches(key)) return wsTunnel;
        closeWsTunnel();
        try {
            int port = uri.getPort() > 0 ? uri.getPort() : 443;
            final SSLSocketFactory pinnedFactory = pinnedSslContext(fp).getSocketFactory();
            final java.util.function.Predicate<Certificate> check =
                cert -> constantTimeEquals(certificateSpkiSha256Hex(cert), fp);
            final List<String> storedEndpoints = loadStoredEndpoints(serverId);
            final List<String> storedRelays = loadStoredRelays(serverId);
            final boolean useRelayOrMulti =
                !storedRelays.isEmpty() ||
                storedEndpoints.size() > 1 ||
                origin.equals(activeRelayBridgeOrigin);
            final List<String> dialDirect = origin.equals(activeRelayBridgeOrigin)
                ? storedEndpoints
                : mergeCandidateEndpoints(origin, storedEndpoints, Collections.emptyList(), fp);
            wsTunnel = PinnedWsTunnel.start(
                uri.getHost(),
                port,
                key,
                pinnedFactory,
                check,
                useRelayOrMulti
                    ? () -> PeerStreamConnector.raceConnect(dialDirect, storedRelays, pinnedFactory, check, 5000)
                    : null
            );
        } catch (Exception e) {
            wsTunnel = null;
        }
        return wsTunnel;
    }

    static String buildWsTunnelScript(String expectedOrigin, String localBase) {
        if (expectedOrigin == null || !expectedOrigin.startsWith("https://") || localBase == null) return null;
        String originJson = JSONObject.quote(expectedOrigin);
        String fromJson = JSONObject.quote("wss://" + expectedOrigin.substring("https://".length()));
        String toJson = JSONObject.quote(localBase);
        return (
            "(function(){try{if(window.location.origin!==" +
            originJson +
            ")return false;window.__kikiWsTunnel={from:" +
            fromJson +
            ",to:" +
            toJson +
            "};if(window.__kikiWsTunnelInstalled)return true;var N=window.WebSocket;if(typeof N!==\"function\")return false;" +
            "var W=function(u,p){var s=String(u);try{var m=window.__kikiWsTunnel;var r=new URL(s,window.location.href);if(m&&r.protocol===\"wss:\"&&(\"wss://\"+r.host)===m.from){s=m.to+r.pathname+r.search;}}catch(e){}return arguments.length>1?new N(s,p):new N(s);};" +
            "W.prototype=N.prototype;W.CONNECTING=0;W.OPEN=1;W.CLOSING=2;W.CLOSED=3;" +
            "try{Object.defineProperty(window,\"WebSocket\",{configurable:true,writable:true,value:W});}catch(e){window.WebSocket=W;}" +
            "window.__kikiWsTunnelInstalled=true;return true;}catch(e){return false;}})();"
        );
    }

    private static X509Certificate extractX509Certificate(SslCertificate sslCert) {
        if (sslCert == null) return null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            X509Certificate direct = sslCert.getX509Certificate();
            if (direct != null) return direct;
        }
        try {
            Bundle bundle = SslCertificate.saveState(sslCert);
            byte[] bytes = bundle == null ? null : bundle.getByteArray("x509-certificate");
            if (bytes == null || bytes.length == 0) return null;
            CertificateFactory factory = CertificateFactory.getInstance("X.509");
            Certificate parsed = factory.generateCertificate(new ByteArrayInputStream(bytes));
            return parsed instanceof X509Certificate ? (X509Certificate) parsed : null;
        } catch (Exception e) {
            return null;
        }
    }

    boolean handleSslError(WebView view, SslErrorHandler handler, SslError error) {
        if (handler == null || error == null) return false;
        String url = error.getUrl();
        String origin = url == null ? null : originOf(Uri.parse(url));
        String trusted = prefs().getString(TRUSTED_ORIGIN, null);
        boolean authorizedOrigin =
            origin != null &&
            (origin.equals(pendingAuthOrigin) || origin.equals(activeAuthOrigin) || origin.equals(trusted));
        if (authorizedOrigin) {
            String boundServerId = origin.equals(pendingAuthOrigin)
                ? pendingAuthServerId
                : (origin.equals(activeAuthOrigin) ? activeAuthServerId : null);
            String expected = resolvePinnedFingerprint(boundServerId, origin);
            if (expected != null) {
                X509Certificate leaf = extractX509Certificate(error.getCertificate());
                String actual = certificateSpkiSha256Hex(leaf);
                if (constantTimeEquals(actual, expected)) {
                    handler.proceed();
                    return true;
                }
            }
        }
        handler.cancel();
        return true;
    }

    private SecretKey getOrCreateSecretKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER);
        keyStore.load(null);
        KeyStore.Entry existing = keyStore.getEntry(KEYSTORE_ALIAS, null);
        if (existing instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) existing).getSecretKey();
        }
        KeyGenerator keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
            KEYSTORE_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build();
        keyGenerator.init(spec);
        return keyGenerator.generateKey();
    }

    private String encryptTokenValue(SecretKey key, String aadKey, String token) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        cipher.updateAAD(aadKey.getBytes(StandardCharsets.UTF_8));
        byte[] cipherBytes = cipher.doFinal(token.getBytes(StandardCharsets.UTF_8));
        return (
            Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) +
            ":" +
            Base64.encodeToString(cipherBytes, Base64.NO_WRAP)
        );
    }

    private String decryptTokenValue(SecretKey key, String aadKey, String stored) {
        if (stored == null || stored.isEmpty()) return null;
        try {
            int sep = stored.indexOf(':');
            if (sep <= 0) return null;
            byte[] iv = Base64.decode(stored.substring(0, sep), Base64.NO_WRAP);
            byte[] cipherBytes = Base64.decode(stored.substring(sep + 1), Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
            cipher.updateAAD(aadKey.getBytes(StandardCharsets.UTF_8));
            byte[] plain = cipher.doFinal(cipherBytes);
            return new String(plain, StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null;
        }
    }

    private void storePeerToken(String serverId, String origin, String token) throws Exception {
        SecretKey key = getOrCreateSecretKey();
        String encodedServer = encryptTokenValue(key, serverId, token);
        SharedPreferences.Editor editor = prefs()
            .edit()
            .putString(TOKEN_PREFIX + serverId, encodedServer)
            .remove(LEGACY_TOKEN_PREFIX + serverId);
        if (origin != null && !origin.isEmpty()) {
            String scoped = scopedTokenId(serverId, origin);
            editor.putString(TOKEN_PREFIX + scoped, encryptTokenValue(key, scoped, token));
        }
        editor.apply();
    }

    private String readPeerToken(String serverId, String origin) {
        SharedPreferences sp = prefs();
        try {
            SecretKey key = null;
            if (origin != null && !origin.isEmpty()) {
                String scoped = scopedTokenId(serverId, origin);
                String storedScoped = sp.getString(TOKEN_PREFIX + scoped, null);
                if (storedScoped != null && !storedScoped.isEmpty()) {
                    key = getOrCreateSecretKey();
                    String plain = decryptTokenValue(key, scoped, storedScoped);
                    if (plain != null && !plain.isEmpty()) return plain;
                }
                String legacyHttp = legacyHttpOriginForHttps(origin);
                if (legacyHttp != null && resolvePinnedFingerprint(serverId, origin) != null) {
                    String legacyScoped = scopedTokenId(serverId, legacyHttp);
                    String storedLegacyScoped = sp.getString(TOKEN_PREFIX + legacyScoped, null);
                    if (storedLegacyScoped != null && !storedLegacyScoped.isEmpty()) {
                        if (key == null) key = getOrCreateSecretKey();
                        String plain = decryptTokenValue(key, legacyScoped, storedLegacyScoped);
                        if (plain != null && !plain.isEmpty()) return plain;
                    }
                }
            }
            String stored = sp.getString(TOKEN_PREFIX + serverId, null);
            if (stored != null && !stored.isEmpty()) {
                if (key == null) key = getOrCreateSecretKey();
                String plain = decryptTokenValue(key, serverId, stored);
                if (plain != null && !plain.isEmpty()) return plain;
            }
        } catch (Exception ignored) {
            /* fall back to legacy if present */
        }
        return sp.getString(LEGACY_TOKEN_PREFIX + serverId, null);
    }

    @Override
    public Boolean shouldOverrideLoad(Uri url) {
        if (url == null) return null;
        String local = getBridge().getLocalUrl();
        if (local != null && url.toString().startsWith(local)) {
            clearPendingAuth();
            clearActiveAuth();
            return false;
        }
        String targetOrigin = originOf(url);
        String expectedPending = pendingAuthOrigin;
        if (expectedPending != null) {
            if (targetOrigin != null && expectedPending.equals(targetOrigin)) {
                invalidateCurrentDocumentNavigation();
                return false;
            }
            clearPendingAuth();
            clearActiveAuth();
            if (local != null) {
                WebView webView = getBridge().getWebView();
                webView.post(() -> webView.loadUrl(local + "/index.html#unreachable"));
            }
            return true;
        }
        String trusted = prefs().getString(TRUSTED_ORIGIN, null);
        if (trusted != null && trusted.equals(targetOrigin)) {
            invalidateCurrentDocumentNavigation();
            return false;
        }
        invalidateCurrentDocumentNavigation();
        clearActiveAuth();
        return null;
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent == null) return;
        if (capturePairIntent(intent)) {
            clearPendingAuth();
            clearActiveAuth();
            WebView webView = getBridge().getWebView();
            String local = getBridge().getLocalUrl();
            webView.post(() -> {
                String current = webView.getUrl();
                if (local != null && current != null && current.startsWith(local)) {
                    webView.evaluateJavascript(PAIR_DEEPLINK_EVENT_SCRIPT, null);
                } else {
                    webView.loadUrl(local + "/index.html#pair");
                }
            });
            return;
        }
        if (ACTION_CHANGE_SERVER.equals(intent.getAction())) {
            clearPendingAuth();
            clearActiveAuth();
            WebView webView = getBridge().getWebView();
            webView.post(() -> {
                webView.loadUrl(getBridge().getLocalUrl() + "/index.html#change");
            });
        }
    }

    private boolean capturePairIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return false;
        Uri data = intent.getData();
        if (data == null || !"kiki".equalsIgnoreCase(data.getScheme())) return false;
        String host = data.getHost() == null ? "" : data.getHost().toLowerCase(java.util.Locale.ROOT);
        String path = data.getPath() == null ? "" : data.getPath().toLowerCase(java.util.Locale.ROOT);
        if (!("pair".equals(host) && (path.isEmpty() || "/".equals(path))) && !(host.isEmpty() && "/pair".equals(path))) {
            return false;
        }
        pendingPairUri = data.toString();
        intent.setData(null);
        return true;
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void handleOnDestroy() {
        closeWsTunnel();
        closeRelayHttpBridge();
        super.handleOnDestroy();
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static JSONObject readJson(InputStream stream) throws Exception {
        if (stream == null) return null;
        StringBuilder sb = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line);
            }
        }
        return new JSONObject(sb.toString());
    }

    private static boolean isWebOrigin(Uri uri) {
        if (uri == null || uri.getHost() == null || uri.getHost().isEmpty()) return false;
        String scheme = uri.getScheme();
        return ("http".equals(scheme) || "https".equals(scheme)) && uri.getUserInfo() == null;
    }

    static String originOf(Uri uri) {
        if (!isWebOrigin(uri)) return null;
        String host = uri.getHost();
        if (host.contains(":")) host = "[" + host + "]";
        int port = uri.getPort();
        boolean defaultPort = port == -1 || ("http".equals(uri.getScheme()) && port == 80) || ("https".equals(uri.getScheme()) && port == 443);
        return uri.getScheme() + "://" + host.toLowerCase(java.util.Locale.ROOT) + (defaultPort ? "" : ":" + port);
    }
}
