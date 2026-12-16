package com.buick.lacrosse3d;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;
import java.util.Map;

/**
 * 蓝牙数字钥匙的原生能力入口（前端通过 Capacitor 插件 DigitalKey 调用）：
 *  1. 唤起 iBuick / 应用设置
 *  2. 通过 Shizuku 读 iBuick 私有日志里的钥匙（{@link #dkImportIbuickLogShizuku}）
 *  3. 钥匙物料用 Android Keystore 加密后存在本机（{@link #dkSecureSet} / {@link #dkSecureGet}）
 *  4. BLE 扫描 / 连接 / 读写通知（车端 ICCE 协议）
 */
@CapacitorPlugin(name = "DigitalKey")
public class DigitalKeyPlugin extends Plugin {
    /** iBuick 的包名，第一个是实际安装的（小米 13 实测 com.buick），后面是其他渠道的历史包名 */
    private static final String[] IBUICK_PACKAGES = {
        "com.buick",
        "com.shanghaigm.android.ibuick",
        "com.shanghaigm.ibuick",
        "com.saicmotor.ibuick",
        "com.gm.ibuick",
    };
    /** 蓝牙权限请求码 */
    private static final int BLE_PERMISSION_REQUEST = 0x6B1C;

    /** iBuick 是否已安装；没装则引导去应用市场 */
    @PluginMethod
    public void ibuickInstalled(PluginCall call) {
        String found = null;
        for (String pkg : IBUICK_PACKAGES) {
            if (isPackageInstalled(pkg)) {
                found = pkg;
                break;
            }
        }
        JSObject result = new JSObject();
        result.put("installed", found != null);
        result.put("packageName", found == null ? "" : found);
        call.resolve(result);
    }

    @PluginMethod
    public void openIbuick(PluginCall call) {
        for (String pkg : IBUICK_PACKAGES) {
            if (!isPackageInstalled(pkg)) continue; // 没装这个包名就不试
            Intent intent = getContext().getPackageManager().getLaunchIntentForPackage(pkg);
            if (intent == null) {
                // 系统 Launcher 查询为空时，用显式 Launcher Intent 兜底
                intent = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(pkg);
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                getContext().startActivity(intent);
                JSObject result = new JSObject();
                result.put("launched", true);
                result.put("packageName", pkg);
                call.resolve(result);
                return;
            } catch (Exception ignored) {
                // 换下一个包名
            }
        }
        try {
            Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse("https://a.app.qq.com/o/simple.jsp?pkgname=" + IBUICK_PACKAGES[0]));
            view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(view);
            JSObject result = new JSObject();
            result.put("launched", false);
            result.put("market", true);
            call.resolve(result);
        } catch (Exception err) {
            call.reject("未安装 iBuick，也没法打开应用市场");
        }
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        String pkg = call.getString("package", IBUICK_PACKAGES[0]);
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
        intent.setData(Uri.parse("package:" + pkg));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(intent);
            call.resolve(new JSObject().put("opened", true));
        } catch (Exception err) {
            call.reject("无法打开应用设置: " + err.getMessage());
        }
    }

    /* ------------------------- 从 iBuick 日志解析钥匙 ------------------------- */
    // iBuick（安卓版）把云端下发的钥匙明文写进自己的日志：/sdcard/Android/data/com.buick/cache/log/sgm-log-*
    //   E/MyLog deStr = {"vkId":…,"csk":…,"vk":…,"guid":…,"calibration":…,"cardATC":…}
    //   E/MyLog GetProcessDataResolver getCardAuthParameter:<60 hex> duidHex:<hex>
    // 安卓 13 起普通 App 读不到这个目录，所以由 Shizuku（adb 权限）读出来（ShizukuLogReader），这里只负责解析。

    private static final java.util.regex.Pattern P_DESTR =
            java.util.regex.Pattern.compile("deStr\\s*=\\s*(\\{[^\\r\\n]*\\})");
    private static final java.util.regex.Pattern P_CARD =
            java.util.regex.Pattern.compile("getCardAuthParameter:([0-9A-Fa-f]{60})");
    private static final java.util.regex.Pattern P_DUID =
            java.util.regex.Pattern.compile("duidHex:([0-9A-Fa-f]+)");

    // ---- 钥匙加密存储：AES-GCM，密钥放在 Android Keystore，App 私有目录里也只有密文 ----
    private static final String DK_SECURE_PREF = "buick_dk_secure";
    private static final String DK_SECURE_ALIAS = "buick_dk_key_v2";
    private static final String DK_SECURE_OLD_ALIAS = "buick_dk_key";

    private javax.crypto.SecretKey dkSecureKey() throws Exception {
        java.security.KeyStore ks = java.security.KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        // 旧版密钥没开「允许自带 IV」，Keystore 会拒绝加密（Caller-provided IV not permitted）；旧密钥下没有有效数据，作废它
        if (ks.containsAlias(DK_SECURE_OLD_ALIAS)) ks.deleteEntry(DK_SECURE_OLD_ALIAS);
        java.security.KeyStore.Entry entry = ks.getEntry(DK_SECURE_ALIAS, null);
        if (entry != null) return ((java.security.KeyStore.SecretKeyEntry) entry).getSecretKey();
        javax.crypto.KeyGenerator gen = javax.crypto.KeyGenerator.getInstance(
                android.security.keystore.KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        gen.init(new android.security.keystore.KeyGenParameterSpec.Builder(DK_SECURE_ALIAS,
                android.security.keystore.KeyProperties.PURPOSE_ENCRYPT | android.security.keystore.KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(android.security.keystore.KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(android.security.keystore.KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(false) // 加密时由我们传 IV（随机生成后存起来，解密要用同一个）
                .build());
        return gen.generateKey();
    }

    @PluginMethod
    public void dkSecureSet(PluginCall call) {
        String key = call.getString("key");
        String value = call.getString("value");
        if (key == null || value == null) { call.reject("缺少参数"); return; }
        try {
            byte[] iv = new byte[12];
            new java.security.SecureRandom().nextBytes(iv);
            javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(javax.crypto.Cipher.ENCRYPT_MODE, dkSecureKey(), new javax.crypto.spec.GCMParameterSpec(128, iv));
            byte[] enc = cipher.doFinal(value.getBytes("UTF-8"));
            String out = android.util.Base64.encodeToString(iv, android.util.Base64.NO_WRAP)
                    + ":" + android.util.Base64.encodeToString(enc, android.util.Base64.NO_WRAP);
            getContext().getSharedPreferences(DK_SECURE_PREF, android.content.Context.MODE_PRIVATE).edit().putString(key, out).apply();
            call.resolve();
        } catch (Exception err) {
            call.reject("加密存储失败: " + err.getMessage());
        }
    }

    @PluginMethod
    public void dkSecureGet(PluginCall call) {
        String key = call.getString("key");
        if (key == null) { call.reject("缺少参数"); return; }
        String stored = getContext().getSharedPreferences(DK_SECURE_PREF, android.content.Context.MODE_PRIVATE).getString(key, null);
        JSObject out = new JSObject();
        if (stored == null) { out.put("value", null); call.resolve(out); return; }
        try {
            String[] parts = stored.split(":");
            javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(javax.crypto.Cipher.DECRYPT_MODE, dkSecureKey(), new javax.crypto.spec.GCMParameterSpec(128,
                    android.util.Base64.decode(parts[0], android.util.Base64.NO_WRAP)));
            byte[] plain = cipher.doFinal(android.util.Base64.decode(parts[1], android.util.Base64.NO_WRAP));
            out.put("value", new String(plain, "UTF-8"));
            call.resolve(out);
        } catch (Exception err) {
            call.reject("解密失败: " + err.getMessage());
        }
    }

    @PluginMethod
    public void dkSecureRemove(PluginCall call) {
        String key = call.getString("key");
        if (key == null) { call.reject("缺少参数"); return; }
        android.content.SharedPreferences.Editor ed = getContext().getSharedPreferences(DK_SECURE_PREF, android.content.Context.MODE_PRIVATE).edit();
        if (key.isEmpty()) ed.clear(); else ed.remove(key);
        ed.apply();
        call.resolve();
    }

    /** 把扫描到的 deStr / cardAuthParam / duid 组装成前端需要的 material 结构 */
    private JSObject resultFromHolder(int files) {
        try {
            JSObject material = new JSObject();
            for (String k : new String[]{"vkId", "csk", "vk", "guid", "calibration", "cardATC", "vin"}) {
                String v = holder.deStr.optString(k, "");
                if (!v.isEmpty()) {
                    material.put(k, v);
                }
            }
            if (holder.cardAuthParam != null) material.put("cardAuthParam", holder.cardAuthParam);
            if (holder.duid != null) material.put("duid", holder.duid);
            JSObject out = new JSObject();
            out.put("material", material);
            out.put("files", files);
            out.put("hasCardAuthParam", holder.cardAuthParam != null || holder.duid != null);
            return out;
        } catch (Exception err) {
            return null;
        }
    }

    /* --------------------------- Shizuku 静默读取钥匙 --------------------------- */

    /** 通过 Shizuku（adb 权限）读 iBuick 日志里的钥匙，不弹任何窗口 */
    @PluginMethod
    public void dkImportIbuickLogShizuku(PluginCall call) {
        String st = ShizukuLogReader.status(getContext());
        if (!"ok".equals(st)) {
            if ("no-permission".equals(st)) {
                // 弹出 Shizuku 授权窗口，用户点允许后下次调用就能用
                ShizukuLogReader.requestPermission(getContext());
                call.reject("no-permission");
            } else {
                call.reject("no-shizuku");
            }
            return;
        }
        holder.deStr = null;
        holder.cardAuthParam = null;
        holder.duid = null;
        ShizukuLogReader.readKeyLines(getContext(), (lines, error) -> {
            if (error != null) {
                android.util.Log.w("BleKey", "Shizuku 读 iBuick 日志失败: " + error);
                call.reject("NO_DIR".equals(error) ? "iBuick 日志目录不存在（请先打开一次 iBuick 的数字钥匙页面）" : error);
                return;
            }
            scanLines(new java.io.BufferedReader(new java.io.StringReader(
                    android.text.TextUtils.join("\n", lines))), holder);
            if (holder.deStr == null) {
                // 带上读到的日志行数，前端据此提示「日志里没有钥匙」还是「日志为空」
                call.reject("no-key|" + lines.size());
                return;
            }
            JSObject parsed = resultFromHolder(lines.size());
            if (parsed == null) {
                call.reject("no-key|" + lines.size());
                return;
            }
            call.resolve(parsed);
        });
    }

    /** 打开 Shizuku（引导用户启动服务） */
    @PluginMethod
    public void dkOpenShizuku(PluginCall call) {
        try {
            Intent intent = getContext().getPackageManager().getLaunchIntentForPackage("moe.shizuku.privileged.api");
            if (intent == null) {
                // 查询为空时用显式 Launcher Intent 兜底（Shizuku NEXT 等分支同样用这个包名）
                if (!isPackageInstalled("moe.shizuku.privileged.api")) {
                    call.reject("未安装 Shizuku");
                    return;
                }
                intent = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage("moe.shizuku.privileged.api");
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve(new JSObject().put("opened", true));
        } catch (Exception err) {
            call.reject(err.getMessage());
        }
    }

    /** Shizuku 当前状态：state = ok（已启动且已授权）/ no-permission（已启动未授权）/ no-shizuku（未启动或未安装） */
    @PluginMethod
    public void dkShizukuStatus(PluginCall call) {
        JSObject out = new JSObject();
        out.put("state", ShizukuLogReader.status(getContext()));
        out.put("installed", isPackageInstalled("moe.shizuku.privileged.api"));
        call.resolve(out);
    }

    /** 安装内置的 Shizuku：把 assets/shizuku.apk 复制到缓存目录，交给系统安装器 */
    @PluginMethod
    public void dkInstallShizuku(PluginCall call) {
        try {
            java.io.File out = new java.io.File(getContext().getCacheDir(), "shizuku.apk");
            try (java.io.InputStream in = getContext().getAssets().open("shizuku.apk");
                 java.io.OutputStream os = new java.io.FileOutputStream(out)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
            }
            android.net.Uri uri = androidx.core.content.FileProvider.getUriForFile(
                    getContext(), getContext().getPackageName() + ".fileprovider", out);
            Intent view = new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(view);
            call.resolve(new JSObject().put("opened", true));
        } catch (Exception err) {
            call.reject("无法启动安装：" + err.getMessage());
        }
    }

    private static final class ScanHolder {
        JSONObject deStr;
        String cardAuthParam;
        String duid;
    }

    private final ScanHolder holder = new ScanHolder();

    private void scanLines(java.io.BufferedReader reader, ScanHolder h) {
        try {
            String line;
            while ((line = reader.readLine()) != null) {
                java.util.regex.Matcher m = P_DESTR.matcher(line);
                if (m.find()) {
                    try {
                        // 同一文件可能有多把钥匙，取最后一次下发的
                        JSONObject obj = new JSONObject(m.group(1));
                        if (obj.optString("csk").length() > 0) {
                            h.deStr = obj;
                        }
                    } catch (Exception ignored) {
                        // 不是合法 JSON，跳过
                    }
                }
                m = P_CARD.matcher(line);
                if (m.find()) {
                    h.cardAuthParam = m.group(1).toUpperCase();
                }
                m = P_DUID.matcher(line);
                if (m.find() && m.group(1).length() > 0) {
                    StringBuilder sb = new StringBuilder();
                    String hex = m.group(1);
                    for (int i = 0; i + 1 < hex.length(); i += 2) {
                        sb.append((char) Integer.parseInt(hex.substring(i, i + 2), 16));
                    }
                    h.duid = sb.toString();
                }
            }
        } catch (Exception ignored) {
            // 单个文件读失败不影响其他文件
        }
    }

    private boolean isPackageInstalled(String pkg) {
        try {
            getContext().getPackageManager().getPackageInfo(pkg, 0);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    /* -------------------------------- BLE -------------------------------- */

    private boolean ensureBlePermissions(PluginCall call) {
        String[] required = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
            ? new String[] { Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT }
            : new String[] { Manifest.permission.ACCESS_FINE_LOCATION };
        boolean missing = false;
        for (String permission : required) {
            if (ContextCompat.checkSelfPermission(getContext(), permission) != PackageManager.PERMISSION_GRANTED) {
                missing = true;
            }
        }
        if (missing) {
            if (getActivity() != null) {
                getActivity().requestPermissions(required, BLE_PERMISSION_REQUEST);
            }
            call.reject("请在弹出的系统弹窗里授予蓝牙权限后重试", "PERMISSION_DENIED");
            return false;
        }
        return true;
    }

    @PluginMethod
    public void bleScan(PluginCall call) {
        if (!ensureBlePermissions(call)) {
            return;
        }
        final Integer requested = call.getInt("durationMs", 8000);
        final long duration = requested == null ? 8000L : requested.longValue();
        final Integer stopOnRssi = call.getInt("stopOnRssi", Integer.MIN_VALUE);
        final String scanMode = call.getString("scanMode", "balanced");
        final String targetAddress = call.getString("targetAddress", "");
        final String targetName = call.getString("targetName", "");
        getBridge().execute(new Runnable() {
            @Override
            public void run() {
                try {
                    List<Map<String, Object>> devices = BleKeyBridge.scan(
                        getContext(),
                        duration,
                        stopOnRssi == null ? Integer.MIN_VALUE : stopOnRssi,
                        scanMode,
                        targetAddress,
                        targetName
                    );
                    JSONArray array = new JSONArray();
                    for (Map<String, Object> device : devices) {
                        array.put(new JSONObject(device));
                    }
                    JSObject result = new JSObject();
                    result.put("devices", array);
                    result.put("count", array.length());
                    call.resolve(result);
                } catch (Exception err) {
                    call.reject("扫描失败: " + err.getMessage());
                }
            }
        });
    }

    /** 拖动蓝牙连接范围时实时刷新当前正在运行中的扫描阈值，命中缓存车立即唤醒 */
    @PluginMethod
    public void bleUpdateScanThreshold(PluginCall call) {
        final Integer stopOnRssi = call.getInt("stopOnRssi", Integer.MIN_VALUE);
        boolean triggered = BleKeyBridge.updateScanThreshold(stopOnRssi == null ? Integer.MIN_VALUE : stopOnRssi);
        JSObject result = new JSObject();
        result.put("updated", true);
        result.put("triggered", triggered);
        call.resolve(result);
    }

    /** 主动中止当前扫描（如关闭开关、切换频率模式、立即重试） */
    @PluginMethod
    public void bleStopScan(PluginCall call) {
        BleKeyBridge.stopScan();
        call.resolve(new JSObject().put("stopped", true));
    }

    @PluginMethod
    public void bleConnect(PluginCall call) {
        if (!ensureBlePermissions(call)) {
            return;
        }
        final String address = call.getString("address", "");
        if (address == null || address.isEmpty()) {
            call.reject("缺少设备地址");
            return;
        }
        getBridge().execute(new Runnable() {
            @Override
            public void run() {
                try {
                    boolean ok = BleKeyBridge.connect(getContext(), address);
                    JSObject result = new JSObject();
                    result.put("connected", BleKeyBridge.isConnected());
                    result.put("connecting", BleKeyBridge.isConnecting());
                    result.put("started", ok);
                    result.put("startSeq", BleKeyBridge.getConnectStartSeq());
                    result.put("seq", BleKeyBridge.currentSeq());
                    result.put("transcript", new JSONArray(BleKeyBridge.transcript()));
                    call.resolve(result);
                } catch (Exception err) {
                    call.reject("连接失败: " + err.getMessage());
                }
            }
        });
    }

    @PluginMethod
    public void bleTranscript(PluginCall call) {
        long since = 0L;
        if (call.getData() != null && call.getData().has("since")) {
            since = call.getData().optLong("since", 0L);
        }
        JSObject result = new JSObject();
        result.put("connected", BleKeyBridge.isConnected());
        result.put("connecting", BleKeyBridge.isConnecting());
        result.put("btEnabled", BleKeyBridge.isBluetoothEnabled(getContext()));
        result.put("serviceUuid", BleKeyBridge.getActiveServiceUuid());
        result.put("lastRssi", BleKeyBridge.getLastRssi());
        if (since > 0L) {
            BleKeyBridge.TranscriptDelta delta = BleKeyBridge.transcriptSince(since);
            result.put("seq", delta.seq);
            result.put("lines", new JSONArray(delta.lines));
            result.put("transcript", new JSONArray(delta.lines));
        } else {
            BleKeyBridge.TranscriptDelta all = BleKeyBridge.transcriptSince(0L);
            result.put("seq", all.seq);
            result.put("lines", new JSONArray(all.lines));
            result.put("transcript", new JSONArray(all.lines));
        }
        call.resolve(result);
    }

    @PluginMethod
    public void bleRssi(PluginCall call) {
        getBridge().execute(new Runnable() {
            @Override
            public void run() {
                JSObject result = new JSObject();
                result.put("rssi", BleKeyBridge.readRssi());
                result.put("connected", BleKeyBridge.isConnected());
                call.resolve(result);
            }
        });
    }

    @PluginMethod
    public void bleWrite(PluginCall call) {
        final String service = call.getString("service", "");
        final String characteristic = call.getString("characteristic", "");
        final String hex = call.getString("hex", call.getString("data", ""));
        getBridge().execute(new Runnable() {
            @Override
            public void run() {
                boolean ok = BleKeyBridge.write(service, characteristic, hex);
                JSObject result = new JSObject();
                result.put("ok", ok);
                result.put("connected", BleKeyBridge.isConnected());
                call.resolve(result);
            }
        });
    }

    @PluginMethod
    public void bleDisconnect(PluginCall call) {
        getBridge().execute(new Runnable() {
            @Override
            public void run() {
                BleKeyBridge.stopScan();
                BleKeyBridge.disconnect();
                call.resolve(new JSObject().put("connected", false));
            }
        });
    }

    @PluginMethod
    public void bleClearTranscript(PluginCall call) {
        BleKeyBridge.clearTranscript();
        call.resolve(new JSObject().put("cleared", true));
    }

    /** 前端把流程日志同步写到 logcat（tag BleKey），方便真机排查 */
    @PluginMethod
    public void bleLog(PluginCall call) {
        BleKeyBridge.log("[js] " + call.getString("line", ""));
        call.resolve();
    }
}
