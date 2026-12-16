package com.buick.lacrosse3d.carplay;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;

import java.net.InetAddress;

/**
 * Bonjour / mDNS bridge for Wireless CarPlay receivers (WinPlay & OEM head units):
 * - Publishes `_carplay-ctrl._tcp` so WinPlay's mDNS query finds this phone on the LAN/Hotspot
 * - Discovers `_airplay._tcp` so this phone automatically finds WinPlay's IP and port (e.g. 17000)
 */
public final class CarPlayMdnsBridge {
    public interface Listener {
        void onControlServicePublished(String serviceName, int port);
        void onReceiverDiscovered(String name, String hostIp, int port);
        void onMdnsError(String reason);
    }

    private final Context context;
    private final Listener listener;
    private NsdManager nsdManager;
    private NsdManager.RegistrationListener regListener;
    private NsdManager.DiscoveryListener discListener;
    private boolean started;

    public CarPlayMdnsBridge(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.listener = listener;
    }

    public synchronized void start(String deviceName, int localCtrlPort) {
        stop();
        nsdManager = (NsdManager) context.getSystemService(Context.NSD_SERVICE);
        if (nsdManager == null) {
            listener.onMdnsError("当前系统不支持 NsdManager (mDNS)");
            return;
        }
        started = true;

        // 1. Register _carplay-ctrl._tcp
        NsdServiceInfo svc = new NsdServiceInfo();
        svc.setServiceName(deviceName != null && !deviceName.isEmpty() ? deviceName : "iPhone");
        svc.setServiceType("_carplay-ctrl._tcp.");
        svc.setPort(localCtrlPort);

        regListener = new NsdManager.RegistrationListener() {
            @Override public void onServiceRegistered(NsdServiceInfo info) {
                listener.onControlServicePublished(info.getServiceName(), info.getPort());
            }
            @Override public void onRegistrationFailed(NsdServiceInfo info, int err) {
                listener.onMdnsError("发布 _carplay-ctrl._tcp 失败 (code=" + err + ")");
            }
            @Override public void onServiceUnregistered(NsdServiceInfo info) {}
            @Override public void onUnregistrationFailed(NsdServiceInfo info, int err) {}
        };
        try {
            nsdManager.registerService(svc, NsdManager.PROTOCOL_DNS_SD, regListener);
        } catch (Exception e) {
            listener.onMdnsError("注册 mDNS 异常: " + e.getMessage());
        }

        // 2. Discover _airplay._tcp (WinPlay & Wireless CarPlay receivers)
        discListener = new NsdManager.DiscoveryListener() {
            @Override public void onDiscoveryStarted(String regType) {}
            @Override public void onServiceFound(NsdServiceInfo info) {
                if (!started || info == null) return;
                try {
                    nsdManager.resolveService(info, new NsdManager.ResolveListener() {
                        @Override public void onResolveFailed(NsdServiceInfo si, int err) {}
                        @Override public void onServiceResolved(NsdServiceInfo si) {
                            InetAddress host = si.getHost();
                            if (host != null && host.getHostAddress() != null) {
                                listener.onReceiverDiscovered(si.getServiceName(), host.getHostAddress(), si.getPort());
                            }
                        }
                    });
                } catch (Exception ignored) {}
            }
            @Override public void onServiceLost(NsdServiceInfo info) {}
            @Override public void onDiscoveryStopped(String serviceType) {}
            @Override public void onStartDiscoveryFailed(String serviceType, int err) {
                listener.onMdnsError("发现 _airplay._tcp 失败 (code=" + err + ")");
            }
            @Override public void onStopDiscoveryFailed(String serviceType, int err) {}
        };
        try {
            nsdManager.discoverServices("_airplay._tcp.", NsdManager.PROTOCOL_DNS_SD, discListener);
        } catch (Exception e) {
            listener.onMdnsError("启动 mDNS 发现异常: " + e.getMessage());
        }
    }

    public synchronized void stop() {
        started = false;
        if (nsdManager != null) {
            if (regListener != null) {
                try { nsdManager.unregisterService(regListener); } catch (Exception ignored) {}
                regListener = null;
            }
            if (discListener != null) {
                try { nsdManager.stopServiceDiscovery(discListener); } catch (Exception ignored) {}
                discListener = null;
            }
        }
    }
}
