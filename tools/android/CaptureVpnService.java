package com.buick.lacrosse3d;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ProxyInfo;
import android.net.VpnService;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.util.Log;

/**
 * 本地拦截用的 VpnService。
 *
 * 只做一件事：把系统 HTTP(S) 代理指向我们的抓包代理（ProxyInfo），不劫持真实流量。
 * 因此不需要读 tun 包、不需要 tun2socks，也不会影响其它 App 的上网速度。
 *
 * 注意：
 *  - VpnService.setHttpProxy 需要 Android 10 (API 29) 及以上；低版本请在 Wi-Fi 里手动填代理。
 *  - 代理地址请填写局域网 IP（不要填域名），因为本 VPN 不提供 DNS。
 *  - 本 App 被 addDisallowedApplication 排除，代理进程本身走真实网络。
 */
public class CaptureVpnService extends VpnService {
    public static final String ACTION_START = "com.buick.lacrosse3d.action.CAPTURE_START";
    public static final String ACTION_STOP = "com.buick.lacrosse3d.action.CAPTURE_STOP";
    public static final String EXTRA_HOST = "host";
    public static final String EXTRA_PORT = "port";

    private static final String TAG = "BuickCapture";
    private static final String CHANNEL_ID = "buick_capture_vpn";
    private static final int NOTIFICATION_ID = 0x6B1;

    private static volatile boolean active = false;
    private static volatile String proxyHost = "";
    private static volatile int proxyPort = 0;

    private ParcelFileDescriptor tunnel;

    public static boolean isActive() {
        return active;
    }

    public static String getProxyAddress() {
        return proxyHost + ":" + proxyPort;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            return START_STICKY;
        }
        String action = intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopTunnel();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_START.equals(action)) {
            startTunnel(intent.getStringExtra(EXTRA_HOST), intent.getIntExtra(EXTRA_PORT, 8899));
        }
        return START_STICKY;
    }

    private void startTunnel(String host, int port) {
        stopTunnel();
        if (host == null || host.trim().isEmpty() || port <= 0 || port > 65535) {
            Log.w(TAG, "代理地址无效，忽略本次启动");
            return;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            Log.w(TAG, "setHttpProxy 需要 Android 10+，请改用 Wi-Fi 手动代理");
            return;
        }
        Builder builder = new Builder()
            .setSession("别克本地拦截")
            .addAddress("10.66.66.1", 32)
            .addRoute("10.66.66.0", 24)
            .setMtu(1500)
            .setBlocking(false);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            builder.setHttpProxy(ProxyInfo.buildDirectProxy(host.trim(), port));
        }
        try {
            builder.addDisallowedApplication(getPackageName());
        } catch (Exception ignored) {
            Log.w(TAG, "无法把自身排除在 VPN 之外");
        }

        try {
            tunnel = builder.establish();
            active = tunnel != null;
            proxyHost = host.trim();
            proxyPort = port;
        } catch (Exception err) {
            active = false;
            Log.e(TAG, "建立 VPN 失败: " + err.getMessage());
        }
        if (active) {
            startForegroundCompat();
            Log.i(TAG, "本地拦截已开启 -> " + getProxyAddress());
        }
    }

    private void startForegroundCompat() {
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "本地拦截", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("蓝牙数字钥匙接入时的本地抓包代理");
            manager.createNotificationChannel(channel);
        }
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent pending = PendingIntent.getActivity(
            this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        builder.setContentTitle("本地拦截运行中")
            .setContentText("App 流量正经过本机抓包代理 " + getProxyAddress())
            .setSmallIcon(android.R.drawable.stat_sys_warning)
            .setOngoing(true)
            .setContentIntent(pending);
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, builder.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(NOTIFICATION_ID, builder.build());
            }
        } catch (Exception err) {
            Log.w(TAG, "前台通知启动失败: " + err.getMessage());
        }
    }

    private void stopTunnel() {
        active = false;
        if (tunnel != null) {
            try {
                tunnel.close();
            } catch (Exception ignored) {
                // ignore
            }
            tunnel = null;
        }
        try {
            stopForeground(true);
        } catch (Exception ignored) {
            // ignore
        }
    }

    @Override
    public void onRevoke() {
        stopTunnel();
        stopSelf();
        super.onRevoke();
    }

    @Override
    public void onDestroy() {
        stopTunnel();
        super.onDestroy();
    }
}
