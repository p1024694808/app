package com.buick.lacrosse3d.carplay;

import org.json.JSONObject;

/**
 * Configuration model for the Android-to-HeadUnit Wireless CarPlay Bridge.
 * Supports importing parameters captured from iPhone btsnoop + Wireshark sessions.
 */
public final class CarPlayConfig {
    public static final int APPLE_COMPANY_ID = 0x004C;
    public static final String IAP2_SERVICE_UUID = "00000000-deca-fade-deca-deafdecacafe";
    public static final int DEFAULT_RTSP_PORT = 7000;
    public static final int DEFAULT_VIDEO_PORT = 7100;
    public static final int DEFAULT_AUDIO_PORT = 7101;
    public static final int DEFAULT_CARLIFE_HOOK_PORT = 19527;

    // Default iPhone-like Continuity / Wireless CarPlay discovery manufacturer payload (customizable via btsnoop import)
    public static final String DEFAULT_BLE_EIR_HEX = "1005011C6A9B02";

    public enum CaptureSource {
        AUTO_CAR_SOURCE,
        STATIC_TEST_PATTERN,
        MEDIA_PROJECTION,
        CARLIFE_HOOK
    }

    public enum MfiAuthMode {
        MOCK_DEV,
        CAPTURE_REPLAY,
        EXTERNAL_USB_CP
    }

    public String deviceName = "iPhone";
    public String bleEirHex = DEFAULT_BLE_EIR_HEX;
    public int headUnitWidth = 1920;
    public int headUnitHeight = 720;
    public int videoFps = 30;
    public int videoBitrateBps = 5_000_000;
    public int audioSampleRate = 48000;
    public int audioChannels = 2;
    public int rtspPort = DEFAULT_RTSP_PORT;
    public int carLifeHookPort = DEFAULT_CARLIFE_HOOK_PORT;
    public boolean prefer5GhzP2p = true;
    public boolean autoReconnect = true;
    public boolean keepAliveForeground = true;
    public CaptureSource captureSource = CaptureSource.MEDIA_PROJECTION;
    public MfiAuthMode mfiAuthMode = MfiAuthMode.MOCK_DEV;
    public String customWifiSsid = "";
    public String customWifiPassphrase = "";

    public static CarPlayConfig fromJson(JSONObject obj) {
        CarPlayConfig cfg = new CarPlayConfig();
        if (obj == null) return cfg;
        cfg.deviceName = obj.optString("deviceName", cfg.deviceName);
        cfg.bleEirHex = obj.optString("bleEirHex", cfg.bleEirHex).replaceAll("\\s+", "");
        cfg.headUnitWidth = clamp(obj.optInt("headUnitWidth", cfg.headUnitWidth), 640, 3840);
        cfg.headUnitHeight = clamp(obj.optInt("headUnitHeight", cfg.headUnitHeight), 360, 2160);
        cfg.videoFps = clamp(obj.optInt("videoFps", cfg.videoFps), 15, 60);
        cfg.videoBitrateBps = clamp(obj.optInt("videoBitrateBps", cfg.videoBitrateBps), 1_000_000, 16_000_000);
        cfg.rtspPort = clamp(obj.optInt("rtspPort", cfg.rtspPort), 1024, 65535);
        cfg.carLifeHookPort = clamp(obj.optInt("carLifeHookPort", cfg.carLifeHookPort), 1024, 65535);
        cfg.prefer5GhzP2p = obj.optBoolean("prefer5GhzP2p", cfg.prefer5GhzP2p);
        cfg.autoReconnect = obj.optBoolean("autoReconnect", cfg.autoReconnect);
        cfg.keepAliveForeground = obj.optBoolean("keepAliveForeground", cfg.keepAliveForeground);
        cfg.customWifiSsid = obj.optString("customWifiSsid", "");
        cfg.customWifiPassphrase = obj.optString("customWifiPassphrase", "");
        try {
            cfg.captureSource = CaptureSource.valueOf(obj.optString("captureSource", cfg.captureSource.name()));
        } catch (IllegalArgumentException ignored) {}
        try {
            cfg.mfiAuthMode = MfiAuthMode.valueOf(obj.optString("mfiAuthMode", cfg.mfiAuthMode.name()));
        } catch (IllegalArgumentException ignored) {}
        return cfg;
    }

    public JSONObject toJson() {
        JSONObject obj = new JSONObject();
        try {
            obj.put("deviceName", deviceName);
            obj.put("bleEirHex", bleEirHex);
            obj.put("headUnitWidth", headUnitWidth);
            obj.put("headUnitHeight", headUnitHeight);
            obj.put("videoFps", videoFps);
            obj.put("videoBitrateBps", videoBitrateBps);
            obj.put("audioSampleRate", audioSampleRate);
            obj.put("audioChannels", audioChannels);
            obj.put("rtspPort", rtspPort);
            obj.put("carLifeHookPort", carLifeHookPort);
            obj.put("prefer5GhzP2p", prefer5GhzP2p);
            obj.put("autoReconnect", autoReconnect);
            obj.put("keepAliveForeground", keepAliveForeground);
            obj.put("captureSource", captureSource.name());
            obj.put("mfiAuthMode", mfiAuthMode.name());
        } catch (Exception ignored) {}
        return obj;
    }

    private static int clamp(int v, int lo, int hi) {
        return Math.max(lo, Math.min(hi, v));
    }
}
