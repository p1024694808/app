package com.buick.lacrosse3d;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.ProxyInfo;
import android.net.VpnService;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * 安卓内置抓包 VPN（与 iOS CaptureVPN 架构一致）：
 * - 通过 VpnService.Builder.setHttpProxy 将 iBuick 的 HTTP(S) 代理指向本机 127.0.0.1:8899；
 * - 仅对 fileservice.apps.sgmlink.com 使用内置 leaf.p12 做 TLS 接管并把上传体落盘；
 * - 其余所有域名（含带 SSL Pinning 的 vcvv.apps.sgmlink.com 等）全部盲隧道透传，不影响 iBuick 正常使用。
 */
public class CaptureVpnService extends VpnService {

    private static final String TAG = "BuickCaptureVPN";
    public static final String ACTION_START = "com.buick.lacrosse3d.CAPTURE_VPN_START";
    public static final String ACTION_STOP = "com.buick.lacrosse3d.CAPTURE_VPN_STOP";
    public static final int PROXY_PORT = 8899;
    private static final String TARGET_HOST = "fileservice.apps.sgmlink.com";
    private static final long MAX_CAPTURE_BYTES = 64L * 1024 * 1024;
    private static final String[] IBUICK_PACKAGES = {
            "com.buick",
            "com.shanghaigm.android.ibuick",
            "com.shanghaigm.ibuick",
            "com.saicmotor.ibuick",
            "com.gm.ibuick",
    };

    private static volatile boolean running = false;
    private static final String NOTIF_CHANNEL_ID = "buick_capture_vpn";
    private static final int NOTIF_ID = 0x6B20;
    // [TEMP_VPN_DEBUG] 临时抓包排查日志缓冲，确认通了以后整体删除
    private static final List<String> TRACE = new ArrayList<>();

    private ParcelFileDescriptor vpnInterface;
    private ServerSocket serverSocket;
    private SSLContext mitmSslContext;
    private ExecutorService pool;

    public static boolean isRunning() {
        return running;
    }

    public static void addTrace(String msg) {
        String ts = new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date());
        String line = "[" + ts + "] " + msg;
        Log.i(TAG, msg);
        synchronized (TRACE) {
            TRACE.add(line);
            while (TRACE.size() > 80) TRACE.remove(0);
        }
    }

    public static String getTraceText() {
        synchronized (TRACE) {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < TRACE.size(); i++) {
                if (i > 0) sb.append('\n');
                sb.append(TRACE.get(i));
            }
            return sb.toString();
        }
    }

    public static File getCaptureDir(Context ctx) {
        File dir = new File(ctx.getCacheDir(), "buick_captures");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            stopCapture();
            stopSelf();
            return START_NOT_STICKY;
        }
        startCapture();
        return START_STICKY;
    }

    @Override
    public void onRevoke() {
        stopCapture();
        super.onRevoke();
    }

    @Override
    public void onDestroy() {
        stopCapture();
        super.onDestroy();
    }

    private void startForegroundNotice() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) {
                    NotificationChannel ch = new NotificationChannel(
                            NOTIF_CHANNEL_ID, "别克抓包 VPN", NotificationManager.IMPORTANCE_LOW);
                    nm.createNotificationChannel(ch);
                }
                Notification n = new Notification.Builder(this, NOTIF_CHANNEL_ID)
                        .setContentTitle("别克抓包 VPN 运行中")
                        .setContentText("正在本地监听 iBuick 钥匙日志上传")
                        .setSmallIcon(android.R.drawable.stat_sys_vp_phone_call)
                        .setOngoing(true)
                        .build();
                startForeground(NOTIF_ID, n);
            }
        } catch (Throwable err) {
            addTrace("startForeground warn: " + err.getMessage());
        }
    }

    private synchronized void startCapture() {
        if (running) return;
        try {
            startForegroundNotice();
            mitmSslContext = loadMitmSslContext();
            serverSocket = new ServerSocket(PROXY_PORT, 50, InetAddress.getByName("127.0.0.1"));
            pool = Executors.newCachedThreadPool();

            Builder builder = new Builder()
                    .setSession("Buick Capture VPN")
                    .addAddress("10.254.254.1", 32)
                    .addRoute("10.254.254.2", 32);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                builder.setHttpProxy(ProxyInfo.buildDirectProxy("127.0.0.1", PROXY_PORT));
            }

            boolean addedAny = false;
            StringBuilder allowed = new StringBuilder();
            PackageManager pm = getPackageManager();
            for (String pkg : IBUICK_PACKAGES) {
                try {
                    pm.getPackageInfo(pkg, 0);
                    builder.addAllowedApplication(pkg);
                    if (allowed.length() > 0) allowed.append(',');
                    allowed.append(pkg);
                    addedAny = true;
                } catch (Exception ignored) {
                }
            }
            if (!addedAny) {
                try {
                    builder.addDisallowedApplication(getPackageName());
                    allowed.append("ALL_EXCEPT_SELF");
                } catch (Exception ignored) {
                }
            }

            vpnInterface = builder.establish();
            if (vpnInterface == null) {
                throw new IOException("VpnService.establish() 返回空，请先授予 VPN 权限");
            }
            running = true;
            addTrace("VPN started port=" + PROXY_PORT + " sdk=" + Build.VERSION.SDK_INT + " apps=" + allowed);

            pool.execute(this::acceptLoop);
        } catch (Throwable err) {
            addTrace("VPN start ERR: " + err.getClass().getSimpleName() + ":" + err.getMessage());
            stopCapture();
        }
    }

    private synchronized void stopCapture() {
        running = false;
        try { stopForeground(true); } catch (Throwable ignored) {}
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (Throwable ignored) {}
            serverSocket = null;
        }
        if (vpnInterface != null) {
            try { vpnInterface.close(); } catch (Throwable ignored) {}
            vpnInterface = null;
        }
        if (pool != null) {
            try { pool.shutdownNow(); } catch (Throwable ignored) {}
            pool = null;
        }
        addTrace("VPN stopped");
    }

    private SSLContext loadMitmSslContext() throws Exception {
        KeyStore ks = KeyStore.getInstance("PKCS12");
        try (InputStream is = getAssets().open("capture/leaf.p12")) {
            ks.load(is, "buick".toCharArray());
        }
        KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(ks, "buick".toCharArray());
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(kmf.getKeyManagers(), null, null);
        return ctx;
    }

    private void acceptLoop() {
        while (running && serverSocket != null && !serverSocket.isClosed()) {
            try {
                final Socket client = serverSocket.accept();
                if (pool != null && !pool.isShutdown()) {
                    pool.execute(() -> handleClient(client));
                } else {
                    client.close();
                }
            } catch (IOException e) {
                if (running) Log.w(TAG, "accept error: " + e.getMessage());
            }
        }
    }

    private void handleClient(Socket client) {
        try {
            client.setSoTimeout(30_000);
            BufferedInputStream in = new BufferedInputStream(client.getInputStream());
            OutputStream out = client.getOutputStream();

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) {
                client.close();
                return;
            }
            // 读取并跳过其余请求头
            String h;
            while ((h = readLine(in)) != null && !h.isEmpty()) {
                // ignore
            }

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                client.close();
                return;
            }
            String method = parts[0];
            String target = parts[1];

            if ("GET".equalsIgnoreCase(method) && target.endsWith("/ca.crt")) {
                serveCaCert(out);
                client.close();
                return;
            }

            if ("CONNECT".equalsIgnoreCase(method)) {
                String host = target;
                int port = 443;
                int idx = target.lastIndexOf(':');
                if (idx > 0) {
                    host = target.substring(0, idx);
                    try { port = Integer.parseInt(target.substring(idx + 1)); } catch (Exception ignored) {}
                }
                if (TARGET_HOST.equalsIgnoreCase(host)) {
                    addTrace("MITM CONNECT " + host + ":" + port);
                    handleMitmFileservice(client, out, host, port);
                } else {
                    addTrace("PASS " + host + ":" + port);
                    handleBlindTunnel(client, in, out, host, port);
                }
                return;
            }

            // 普通 HTTP 请求：直接返回 502（iBuick 关键流量均走 HTTPS CONNECT）
            out.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
            out.flush();
            client.close();
        } catch (Throwable err) {
            try { client.close(); } catch (Throwable ignored) {}
        }
    }

    private void serveCaCert(OutputStream out) throws IOException {
        byte[] cert;
        try (InputStream is = getAssets().open("capture/ca.crt")) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
            cert = bos.toByteArray();
        }
        String header = "HTTP/1.1 200 OK\r\n"
                + "Content-Type: application/x-x509-ca-cert\r\n"
                + "Content-Disposition: attachment; filename=\"buick-capture-ca.crt\"\r\n"
                + "Content-Length: " + cert.length + "\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.write(cert);
        out.flush();
    }

    private void handleBlindTunnel(Socket client, InputStream clientIn, OutputStream clientOut, String host, int port) {
        Socket upstream = null;
        try {
            upstream = new Socket(host, port);
            protect(upstream);
            client.setSoTimeout(0);
            upstream.setSoTimeout(0);
            clientOut.write("HTTP/1.1 200 Connection Established\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
            clientOut.flush();

            final Socket up = upstream;
            Thread t = new Thread(() -> pipe(up, client), "vpn-up-down");
            t.start();
            pipeStreams(clientIn, up.getOutputStream());
            try { t.join(5000); } catch (InterruptedException ignored) {}
        } catch (Throwable ignored) {
        } finally {
            try { if (upstream != null) upstream.close(); } catch (Throwable ignored) {}
            try { client.close(); } catch (Throwable ignored) {}
        }
    }

    private void handleMitmFileservice(Socket client, OutputStream rawOut, String host, int port) {
        SSLSocket clientTls = null;
        SSLSocket upstreamTls = null;
        File captureFile = null;
        FileOutputStream capOut = null;
        long captured = 0;
        try {
            rawOut.write("HTTP/1.1 200 Connection Established\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
            rawOut.flush();

            clientTls = (SSLSocket) mitmSslContext.getSocketFactory().createSocket(client, host, port, true);
            clientTls.setUseClientMode(false);
            clientTls.setSoTimeout(30_000);
            clientTls.startHandshake();
            addTrace("TLS_OK " + host);

            Socket rawUp = new Socket(host, port);
            protect(rawUp);
            upstreamTls = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault()).createSocket(rawUp, host, port, true);
            upstreamTls.setUseClientMode(true);
            upstreamTls.startHandshake();

            clientTls.setSoTimeout(0);
            upstreamTls.setSoTimeout(0);

            File dir = getCaptureDir(this);
            pruneOldCaptures(dir, 8);
            captureFile = new File(dir, "upload-" + System.currentTimeMillis() + ".bin");
            capOut = new FileOutputStream(captureFile);

            final SSLSocket up = upstreamTls;
            final SSLSocket down = clientTls;
            Thread respThread = new Thread(() -> pipe(up, down), "vpn-mitm-resp");
            respThread.start();

            InputStream cIn = clientTls.getInputStream();
            OutputStream uOut = upstreamTls.getOutputStream();
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = cIn.read(buf)) > 0) {
                uOut.write(buf, 0, n);
                uOut.flush();
                if (captured < MAX_CAPTURE_BYTES) {
                    capOut.write(buf, 0, n);
                    captured += n;
                }
            }
            try { upstreamTls.shutdownOutput(); } catch (Throwable ignored) {}
            try { respThread.join(10_000); } catch (InterruptedException ignored) {}
            addTrace("CAPTURED " + captured + "B -> " + captureFile.getName());
        } catch (Throwable err) {
            addTrace("MITM ERR " + host + ": " + err.getClass().getSimpleName() + ":" + err.getMessage());
        } finally {
            if (capOut != null) {
                try { capOut.close(); } catch (Throwable ignored) {}
            }
            if (captureFile != null && captured < 256) {
                // 非上传请求（极小包）顺手清理，避免干扰导入
                captureFile.delete();
            }
            try { if (upstreamTls != null) upstreamTls.close(); } catch (Throwable ignored) {}
            try { if (clientTls != null) clientTls.close(); } catch (Throwable ignored) {}
            try { client.close(); } catch (Throwable ignored) {}
        }
    }

    private static void pruneOldCaptures(File dir, int keep) {
        File[] list = dir.listFiles((d, name) -> name.endsWith(".bin"));
        if (list == null || list.length <= keep) return;
        Arrays.sort(list, Comparator.comparingLong(File::lastModified));
        for (int i = 0; i < list.length - keep; i++) {
            list[i].delete();
        }
    }

    private static void pipe(Socket from, Socket to) {
        try {
            pipeStreams(from.getInputStream(), to.getOutputStream());
        } catch (Throwable ignored) {
        }
    }

    private static void pipeStreams(InputStream in, OutputStream out) {
        byte[] buf = new byte[16 * 1024];
        try {
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                out.flush();
            }
        } catch (Throwable ignored) {
        }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') bos.write(b);
            if (bos.size() > 8192) break;
        }
        if (b == -1 && bos.size() == 0) return null;
        return bos.toString("ISO-8859-1");
    }
}
