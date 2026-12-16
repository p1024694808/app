package com.buick.lacrosse3d.carplay;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.LinkedList;
import java.util.Locale;

/**
 * Stage 6: Foreground Keep-Alive Service orchestrating the full Wireless CarPlay Bridge:
 * BLE EIR Advertising -> L2CAP/iAP2 Handshake -> Wi-Fi P2P GO -> Local CarPlay RTSP Server -> MediaProjection/CarLife Hook -> Touch Backchannel & Auto-Reconnect.
 */
public final class CarPlayForegroundService extends Service {
    public static final String CHANNEL_ID = "buick_carplay_bridge";
    public static final int NOTIF_ID = 20491;

    public static final String ACTION_START = "com.buick.lacrosse3d.carplay.START";
    public static final String ACTION_STOP = "com.buick.lacrosse3d.carplay.STOP";
    public static final String ACTION_SET_PROJECTION = "com.buick.lacrosse3d.carplay.SET_PROJECTION";
    public static final String EXTRA_CONFIG_JSON = "config_json";
    public static final String EXTRA_RESULT_CODE = "result_code";
    public static final String EXTRA_RESULT_DATA = "result_data";

    public interface EventSink {
        void onStateChanged(JSONObject snapshot);
        void onLogAppended(JSONObject logEntry);
    }

    private static volatile CarPlayForegroundService instance;
    private static volatile EventSink eventSink;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final LinkedList<JSONObject> ringLogs = new LinkedList<>();

    private CarPlayConfig config = new CarPlayConfig();
    private CarPlayBleAdvertiser bleAdvertiser;
    private Iap2SessionManager iap2Manager;
    private WifiP2pBridgeManager wifiP2pManager;
    private CarPlayMdnsBridge mdnsBridge;
    private CarPlayClientSession clientSession;
    private CarPlaySessionServer sessionServer;
    private MediaCapturePipeline mediaPipeline;
    private MediaProjection mediaProjection;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    private String stage = "IDLE";
    private boolean running = false;
    private boolean bleActive = false;
    private volatile String bleError = "";
    private boolean iap2Active = false;
    private boolean wifiP2pActive = false;
    private boolean carPlayServerActive = false;
    private boolean mediaActive = false;
    private boolean hasProjectionConsent = false;
    private String p2pSsid = "";
    private String p2pPassphrase = "";
    private String p2pIp = "192.168.49.1";
    private int l2capPsm = -1;
    private int currentFps = 0;
    private int currentKbps = 0;
    private long avDriftMs = 0;
    private long touchCount = 0;
    private String lastTouchSummary = "--";
    private int reconnectAttempt = 0;

    public static CarPlayForegroundService getInstance() {
        return instance;
    }

    public static void setEventSink(EventSink sink) {
        eventSink = sink;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        createNotificationChannel();
        initSubsystems();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_STICKY;
        String action = intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopPipeline();
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_SET_PROJECTION.equals(action)) {
            int code = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED);
            Intent data = intent.getParcelableExtra(EXTRA_RESULT_DATA);
            if (code == Activity.RESULT_OK && data != null) {
                ensureForeground(true);
                MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
                if (mpm != null) {
                    if (mediaProjection != null) mediaProjection.stop();
                    mediaProjection = mpm.getMediaProjection(code, data);
                    hasProjectionConsent = (mediaProjection != null);
                    if (mediaProjection != null) {
                        final MediaProjection grantedProjection = mediaProjection;
                        grantedProjection.registerCallback(new MediaProjection.Callback() {
                            @Override public void onStop() {
                                if (mediaProjection != grantedProjection) return;
                                mediaProjection = null;
                                hasProjectionConsent = false;
                                if (config.captureSource == CarPlayConfig.CaptureSource.MEDIA_PROJECTION) {
                                    mediaPipeline.stop();
                                }
                                emitState();
                            }
                        }, mainHandler);
                    }
                    appendLog("MEDIA", "MediaProjection 录屏授权已就绪");
                    if (running && config.captureSource == CarPlayConfig.CaptureSource.MEDIA_PROJECTION) {
                        mediaPipeline.start(config, mediaProjection);
                    }
                    emitState();
                }
            }
            return START_STICKY;
        }
        if (ACTION_START.equals(action)) {
            String cfgJson = intent.getStringExtra(EXTRA_CONFIG_JSON);
            if (cfgJson != null && !cfgJson.isEmpty()) {
                try { config = CarPlayConfig.fromJson(new JSONObject(cfgJson)); } catch (Exception ignored) {}
            }
            ensureForeground(hasProjectionConsent);
            startPipeline();
            return START_STICKY;
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopPipeline();
        if (mediaProjection != null) {
            try { mediaProjection.stop(); } catch (Exception ignored) {}
            mediaProjection = null;
        }
        instance = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void initSubsystems() {
        bleAdvertiser = new CarPlayBleAdvertiser(this, new CarPlayBleAdvertiser.Listener() {
            @Override public void onBleStarted(String payloadHex) {
                bleError = "";
                bleActive = true;
                stage = "BLE_ADVERTISING";
                appendLog("BLE", "iPhone 同款 BLE 广播已启动 (0x004C EIR=" + payloadHex + ")");
                emitState();
            }
            @Override public void onBleError(String reason) {
                bleActive = false;
                bleError = reason;
                appendLog("BLE", "错误: " + reason);
                emitState();
            }
            @Override public void onPeerBonded(String address, String name) {
                appendLog("BT", "车机已完成配对: " + name + " (" + address + ")");
                emitState();
            }
            @Override public void onPeerAclConnected(String address, String name) {
                stage = "BT_CONNECTED";
                appendLog("BT", "车机蓝牙 ACL 已连接: " + name + " (" + address + ")");
                emitState();
            }
            @Override public void onPeerAclDisconnected(String address) {
                appendLog("BT", "车机蓝牙 ACL 断开: " + address);
                if (!"CARPLAY_SESSION".equals(stage) && !"STREAMING".equals(stage)) {
                    scheduleReconnectIfNeeded("BT_ACL_DISCONNECTED");
                }
            }
        });

        iap2Manager = new Iap2SessionManager(this, new Iap2SessionManager.Listener() {
            @Override public void onIap2Listening(int psm, String uuid) {
                l2capPsm = psm;
                iap2Active = true;
                appendLog("IAP2", "L2CAP(PSM=" + psm + ") & RFCOMM(" + uuid + ") 监听就绪");
                emitState();
            }
            @Override public void onIap2Connected(String transport, String remoteAddress) {
                stage = "IAP2_HANDSHAKE";
                appendLog("IAP2", "车机已接入 " + transport + " (" + remoteAddress + ")");
                emitState();
            }
            @Override public void onIap2HandshakeProgress(String step, String detail) {
                appendLog("IAP2", "[" + step + "] " + detail);
                emitState();
            }
            @Override public void onWifiCredentialsNegotiated(String ssid, String passphrase, String hostIp, int rtspPort) {
                stage = "WIFI_P2P_READY";
                p2pSsid = ssid;
                p2pIp = hostIp;
                appendLog("IAP2", "Wi-Fi/CarPlay 参数协商完成: SSID=" + ssid + " 目标=" + hostIp + ":" + rtspPort);
                if (hostIp != null && !hostIp.isEmpty() && rtspPort > 0) {
                    clientSession.connectToReceiver(hostIp, rtspPort);
                }
                emitState();
            }
            @Override public void onIap2Error(String reason) {
                appendLog("IAP2", "错误: " + reason);
                emitState();
            }
            @Override public void onIap2Disconnected(String reason) {
                appendLog("IAP2", reason);
                if (!"CARPLAY_SESSION".equals(stage) && !"STREAMING".equals(stage)) {
                    scheduleReconnectIfNeeded("IAP2_DISCONNECTED");
                }
            }
        });

        wifiP2pManager = new WifiP2pBridgeManager(this, new WifiP2pBridgeManager.Listener() {
            @Override public void onP2pGroupReady(String ssid, String passphrase, String groupOwnerIp, int frequencyMhz) {
                wifiP2pActive = true;
                p2pSsid = ssid;
                p2pPassphrase = passphrase;
                p2pIp = groupOwnerIp;
                iap2Manager.updateWifiP2pInfo(ssid, passphrase, groupOwnerIp, config.rtspPort);
                appendLog("WIFI_P2P", "Wi-Fi P2P 热点就绪: " + ssid + " (" + groupOwnerIp + ", " + frequencyMhz + "MHz)");
                emitState();
            }
            @Override public void onP2pPeerConnected(int clientCount) {
                stage = "CARPLAY_SESSION";
                appendLog("WIFI_P2P", "车机已连入 Wi-Fi P2P 通道 (在线客户端=" + clientCount + ")");
                emitState();
            }
            @Override public void onP2pDisconnected() {
                wifiP2pActive = false;
                appendLog("WIFI_P2P", "Wi-Fi P2P 未连接（局域网 LAN 模式不受影响）");
                emitState();
            }
            @Override public void onP2pError(String reason) {
                appendLog("WIFI_P2P", "错误: " + reason);
                emitState();
            }
        });

        mdnsBridge = new CarPlayMdnsBridge(this, new CarPlayMdnsBridge.Listener() {
            @Override public void onControlServicePublished(String serviceName, int port) {
                appendLog("MDNS", "已发布 _carplay-ctrl._tcp: " + serviceName + " (:" + port + ")");
                emitState();
            }
            @Override public void onReceiverDiscovered(String name, String hostIp, int port) {
                appendLog("MDNS", "发现 CarPlay 接收端: " + name + " -> " + hostIp + ":" + port);
                if (name != null && (name.toLowerCase().contains("winplay") || port == 17000)) {
                    clientSession.connectToReceiver(hostIp, port);
                }
                emitState();
            }
            @Override public void onMdnsError(String reason) {
                appendLog("MDNS", reason);
                emitState();
            }
        });

        clientSession = new CarPlayClientSession(new CarPlayClientSession.Listener() {
            @Override public void onReceiverTcpConnected(String host, int port) {
                stage = "CARPLAY_SESSION";
                appendLog("CARPLAY", "已主动连通接收端控制端口: " + host + ":" + port);
                emitState();
            }
            @Override public void onReceiverRtspResponse(String summary) {
                appendLog("RTSP", summary);
                emitState();
            }
            @Override public void onVideoChannelReady(String host, int videoPort) {
                stage = "STREAMING";
                appendLog("VIDEO", "WinPlay 加密 H.264 视频通道已连通: " + host + ":" + videoPort + "，正在推流！");
                mainHandler.post(() -> {
                    if (!running) return;
                    if (!mediaActive && config.captureSource == CarPlayConfig.CaptureSource.MEDIA_PROJECTION) {
                        appendLog("MEDIA", "等待录屏授权，接收端连接保持打开");
                        emitState();
                    } else {
                        mediaPipeline.requestKeyFrame();
                    }
                });
                emitState();
            }
            @Override public void onReceiverError(String reason) {
                appendLog("CARPLAY", reason);
                scheduleReconnectIfNeeded("RECEIVER_ERROR");
                emitState();
            }
        });

        sessionServer = new CarPlaySessionServer(new CarPlaySessionServer.Listener() {
            @Override public void onServerStarted(int rtspPort, int videoPort, int audioPort) {
                carPlayServerActive = true;
                appendLog("CARPLAY", "本地 CarPlay 服务端就绪: RTSP=" + rtspPort + " Media=" + videoPort);
                emitState();
            }
            @Override public void onHeadUnitSessionConnected(String remoteIp) {
                stage = "CARPLAY_SESSION";
                reconnectAttempt = 0;
                appendLog("CARPLAY", "车机已建立 CarPlay 会话: " + remoteIp);
                emitState();
            }
            @Override public void onRtspStateChanged(String method, String state) {
                if ("RECORD".equals(method)) stage = "STREAMING";
                appendLog("RTSP", method + " -> " + state);
                emitState();
            }
            @Override public void onTouchReceived(String action, float hx, float hy, float px, float py) {
                touchCount++;
                lastTouchSummary = String.format(Locale.US, "%s 车机(%.0f,%.0f) -> 手机(%.0f,%.0f)", action, hx, hy, px, py);
                appendLog("TOUCH", lastTouchSummary);
                emitState();
            }
            @Override public void onKeyEventReceived(String keyName, boolean pressed) {
                appendLog("KEY", "车机实体按键: " + keyName + (pressed ? " [按下]" : " [抬起]"));
                emitState();
            }
            @Override public void onMetricsUpdated(int fps, int kbps, long driftMs, long touches) {
                currentFps = fps;
                currentKbps = kbps;
                avDriftMs = driftMs;
                touchCount = touches;
                emitState();
            }
            @Override public void onServerError(String reason) {
                carPlayServerActive = false;
                appendLog("CARPLAY", "错误: " + reason);
                emitState();
            }
            @Override public void onHeadUnitSessionClosed(String reason) {
                appendLog("CARPLAY", reason);
                scheduleReconnectIfNeeded("RTSP_CLOSED");
            }
        });

        int sw = getResources().getDisplayMetrics().widthPixels;
        int sh = getResources().getDisplayMetrics().heightPixels;
        sessionServer.setPhoneScreenSize(sw, sh);

        mediaPipeline = new MediaCapturePipeline(this, sessionServer, new MediaCapturePipeline.Listener() {
            @Override public void onCaptureStarted(CarPlayConfig.CaptureSource source, String detail) {
                mediaActive = true;
                appendLog("MEDIA", detail);
                emitState();
            }
            @Override public void onCaptureError(String reason) {
                mediaActive = false;
                appendLog("MEDIA", "提示: " + reason);
                emitState();
            }
            @Override public void onCaptureStopped() {
                mediaActive = false;
                emitState();
            }
        });
        mediaPipeline.setClientSession(clientSession);
    }

    public synchronized void startPipeline() {
        running = true;
        reconnectAttempt = 0;
        acquireLocks();
        appendLog("SYS", "启动无线 CarPlay 桥接管线 (模式=" + config.captureSource.name() + ", MFi=" + config.mfiAuthMode.name() + ")");
        sessionServer.start(config);
        mdnsBridge.start(config.deviceName, config.rtspPort);
        wifiP2pManager.start(config);
        iap2Manager.start(config);
        bleAdvertiser.start(config);
        if (config.captureSource != CarPlayConfig.CaptureSource.MEDIA_PROJECTION || mediaProjection != null) {
            mediaPipeline.start(config, mediaProjection);
        } else {
            appendLog("MEDIA", "等待 MediaProjection 录屏授权后自动启动 CarLife 采集");
        }
        emitState();
    }

    public synchronized void stopPipeline() {
        running = false;
        mainHandler.removeCallbacksAndMessages(null);
        if (mediaPipeline != null) mediaPipeline.stop();
        if (clientSession != null) clientSession.close();
        if (mdnsBridge != null) mdnsBridge.stop();
        if (sessionServer != null) sessionServer.stop();
        if (iap2Manager != null) iap2Manager.stop();
        if (wifiP2pManager != null) wifiP2pManager.stop();
        if (bleAdvertiser != null) bleAdvertiser.stop();
        bleActive = false;
        bleError = "";
        iap2Active = false;
        wifiP2pActive = false;
        carPlayServerActive = false;
        mediaActive = false;
        stage = "IDLE";
        releaseLocks();
        appendLog("SYS", "已停止无线 CarPlay 桥接服务");
        emitState();
    }

    public synchronized void switchCaptureSource(CarPlayConfig.CaptureSource source) {
        config.captureSource = source;
        appendLog("MEDIA", "切换采集源为: " + source.name());
        if (running) {
            mediaPipeline.start(config, mediaProjection);
        }
        emitState();
    }

    public float[] injectTestTouch(String action, float hx, float hy, boolean normalized) {
        return sessionServer.dispatchHeadUnitTouch(action, hx, hy, normalized);
    }

    public void clearLogs() {
        synchronized (ringLogs) { ringLogs.clear(); }
        emitState();
    }

    public JSONObject buildStateSnapshot() {
        JSONObject s = new JSONObject();
        try {
            s.put("running", running);
            s.put("stage", stage);
            s.put("bleActive", bleActive);
            s.put("bleError", bleError);
            s.put("iap2Active", iap2Active);
            s.put("wifiP2pActive", wifiP2pActive);
            s.put("carPlayServerActive", carPlayServerActive);
            s.put("mediaActive", mediaActive);
            s.put("hasProjectionConsent", hasProjectionConsent);
            s.put("p2pSsid", p2pSsid);
            s.put("p2pPassphrase", p2pPassphrase);
            s.put("p2pIp", p2pIp);
            s.put("l2capPsm", l2capPsm);
            s.put("fps", currentFps);
            s.put("kbps", currentKbps);
            s.put("avDriftMs", avDriftMs);
            s.put("touchCount", touchCount);
            s.put("lastTouch", lastTouchSummary);
            s.put("reconnectAttempt", reconnectAttempt);
            s.put("config", config.toJson());
            JSONArray logsArr = new JSONArray();
            synchronized (ringLogs) {
                for (JSONObject entry : ringLogs) logsArr.put(entry);
            }
            s.put("logs", logsArr);
        } catch (Exception ignored) {}
        return s;
    }

    private final Runnable reconnectBridge = () -> {
        if (!running || "STREAMING".equals(stage) || "CARPLAY_SESSION".equals(stage)) return;
        stage = "STARTING";
        iap2Manager.start(config);
        bleAdvertiser.start(config);
        if (!wifiP2pActive) wifiP2pManager.start(config);
        if (!sessionServer.isRunning()) sessionServer.start(config);
    };

    private void scheduleReconnectIfNeeded(String reason) {
        mainHandler.post(() -> {
            if (!running || !config.autoReconnect || "RECONNECTING".equals(stage)) return;
            reconnectAttempt++;
            long delayMs = Math.min(15_000L, 1500L * (1L << Math.min(reconnectAttempt - 1, 3)));
            stage = "RECONNECTING";
            appendLog("KEEPALIVE", "检测到断线 (" + reason + ")，" + (delayMs / 1000.0) + "s 后自动重连");
            emitState();
            mainHandler.removeCallbacks(reconnectBridge);
            mainHandler.postDelayed(reconnectBridge, delayMs);
        });
    }

    private void appendLog(String tag, String message) {
        JSONObject entry = new JSONObject();
        try {
            entry.put("ts", new SimpleDateFormat("HH:mm:ss.SSS", Locale.US).format(new Date()));
            entry.put("tag", tag);
            entry.put("msg", message);
        } catch (Exception ignored) {}
        synchronized (ringLogs) {
            ringLogs.addLast(entry);
            while (ringLogs.size() > 80) ringLogs.removeFirst();
        }
        EventSink sink = eventSink;
        if (sink != null) mainHandler.post(() -> sink.onLogAppended(entry));
    }

    private void emitState() {
        EventSink sink = eventSink;
        if (sink != null) {
            JSONObject snap = buildStateSnapshot();
            mainHandler.post(() -> sink.onStateChanged(snap));
        }
    }

    private void acquireLocks() {
        if (!config.keepAliveForeground) return;
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null && wakeLock == null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BuickControl:CarPlayBridge");
                wakeLock.acquire(4 * 60 * 60 * 1000L);
            }
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null && wifiLock == null) {
                int mode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                        ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                wifiLock = wm.createWifiLock(mode, "BuickControl:CarPlayWifi");
                wifiLock.acquire();
            }
        } catch (Exception ignored) {}
    }

    private void releaseLocks() {
        try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); } catch (Exception ignored) {}
        try { if (wifiLock != null && wifiLock.isHeld()) wifiLock.release(); } catch (Exception ignored) {}
        wakeLock = null;
        wifiLock = null;
    }

    private void ensureForeground(boolean withMediaProjection) {
        Notification n = new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("别克control · 安卓互联运行中")
                .setContentText("无线 CarPlay 桥接保活中（BLE / iAP2 / Wi-Fi P2P / 推流）")
                .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
                .setOngoing(true)
                .build();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE;
            if (withMediaProjection) {
                type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
            }
            try {
                startForeground(NOTIF_ID, n, type);
            } catch (SecurityException se) {
                startForeground(NOTIF_ID, n);
            }
        } else {
            startForeground(NOTIF_ID, n);
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "安卓互联 · 无线 CarPlay 桥接", NotificationManager.IMPORTANCE_LOW);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }
}
