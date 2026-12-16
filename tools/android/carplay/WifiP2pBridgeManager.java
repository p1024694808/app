package com.buick.lacrosse3d.carplay;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.NetworkInfo;
import android.net.wifi.p2p.WifiP2pConfig;
import android.net.wifi.p2p.WifiP2pGroup;
import android.net.wifi.p2p.WifiP2pInfo;
import android.net.wifi.p2p.WifiP2pManager;
import android.os.Build;
import android.os.Looper;

/**
 * Stage 3: Creates an Autonomous Wi-Fi P2P Group Owner (5GHz preferred on Android 10+)
 * so the head unit can join directly after iAP2 Wi-Fi parameter negotiation.
 */
public final class WifiP2pBridgeManager {
    public interface Listener {
        void onP2pGroupReady(String ssid, String passphrase, String groupOwnerIp, int frequencyMhz);
        void onP2pPeerConnected(int clientCount);
        void onP2pDisconnected();
        void onP2pError(String reason);
    }

    private final Context context;
    private final Listener listener;
    private WifiP2pManager manager;
    private WifiP2pManager.Channel channel;
    private BroadcastReceiver receiver;
    private boolean started;

    public WifiP2pBridgeManager(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.listener = listener;
    }

    public synchronized void start(CarPlayConfig config) {
        stop();
        manager = (WifiP2pManager) context.getSystemService(Context.WIFI_P2P_SERVICE);
        if (manager == null) {
            listener.onP2pError("当前设备不支持 Wi-Fi P2P 直连");
            return;
        }
        channel = manager.initialize(context, Looper.getMainLooper(), () -> {
            if (started) listener.onP2pDisconnected();
        });
        started = true;
        registerReceiver();

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && !config.customWifiSsid.isEmpty() && config.customWifiPassphrase.length() >= 8) {
                String ssid = config.customWifiSsid.startsWith("DIRECT-") ? config.customWifiSsid : ("DIRECT-CP-" + config.customWifiSsid);
                WifiP2pConfig.Builder builder = new WifiP2pConfig.Builder()
                        .setNetworkName(ssid)
                        .setPassphrase(config.customWifiPassphrase);
                if (config.prefer5GhzP2p) {
                    builder.setGroupOperatingBand(WifiP2pConfig.GROUP_OWNER_BAND_5GHZ);
                }
                manager.createGroup(channel, builder.build(), createGroupActionListener());
            } else {
                manager.createGroup(channel, createGroupActionListener());
            }
        } catch (SecurityException se) {
            listener.onP2pError("缺少 NEARBY_WIFI_DEVICES / ACCESS_FINE_LOCATION 权限: " + se.getMessage());
        } catch (Exception e) {
            listener.onP2pError("创建 Wi-Fi P2P 群组异常: " + e.getMessage());
        }
    }

    public synchronized void stop() {
        started = false;
        if (receiver != null) {
            try { context.unregisterReceiver(receiver); } catch (Exception ignored) {}
            receiver = null;
        }
        if (manager != null && channel != null) {
            try {
                manager.removeGroup(channel, new WifiP2pManager.ActionListener() {
                    @Override public void onSuccess() {}
                    @Override public void onFailure(int reason) {}
                });
            } catch (Exception ignored) {}
        }
    }

    private WifiP2pManager.ActionListener createGroupActionListener() {
        return new WifiP2pManager.ActionListener() {
            @Override
            public void onSuccess() {
                queryGroupInfo();
            }

            @Override
            public void onFailure(int reason) {
                listener.onP2pError("Wi-Fi P2P 建组失败 (reason=" + reason + ")，请确认 Wi-Fi 已打开");
            }
        };
    }

    private void queryGroupInfo() {
        if (manager == null || channel == null) return;
        try {
            manager.requestGroupInfo(channel, (WifiP2pGroup group) -> {
                if (group == null) return;
                String ssid = group.getNetworkName() != null ? group.getNetworkName() : "";
                String psk = group.getPassphrase() != null ? group.getPassphrase() : "";
                int freq = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? group.getFrequency() : 5180;
                manager.requestConnectionInfo(channel, (WifiP2pInfo info) -> {
                    String ip = (info != null && info.groupOwnerAddress != null)
                            ? info.groupOwnerAddress.getHostAddress()
                            : "192.168.49.1";
                    listener.onP2pGroupReady(ssid, psk, ip, freq);
                    if (group.getClientList() != null && !group.getClientList().isEmpty()) {
                        listener.onP2pPeerConnected(group.getClientList().size());
                    }
                });
            });
        } catch (SecurityException se) {
            listener.onP2pError("读取 Wi-Fi P2P 群组信息缺少权限");
        }
    }

    private void registerReceiver() {
        IntentFilter filter = new IntentFilter();
        filter.addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION);
        filter.addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION);
        receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context ctx, Intent intent) {
                if (intent == null || !started) return;
                String action = intent.getAction();
                if (WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION.equals(action)) {
                    NetworkInfo netInfo = intent.getParcelableExtra(WifiP2pManager.EXTRA_NETWORK_INFO);
                    if (netInfo != null && netInfo.isConnected()) {
                        queryGroupInfo();
                    } else {
                        listener.onP2pDisconnected();
                    }
                }
            }
        };
        context.registerReceiver(receiver, filter);
    }
}
