package com.buick.lacrosse3d;

import android.Manifest;
import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.VpnService;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;

import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;
import java.util.Map;

/**
 * 蓝牙数字钥匙的原生能力入口（前端通过 Capacitor 插件 DigitalKey 调用）：
 *  1. 唤起 iBuick / 应用设置
 *  2. 内置抓包 VPN 截获 iBuick 日志上传并提取钥匙（{@link #startVpn} / {@link #installCaptureCa} / {@link #captureImportKey}）
 *  3. 钥匙物料用 Android Keystore 加密后存在本机（{@link #dkSecureSet} / {@link #dkSecureGet}）
 *  4. BLE 扫描 / 连接 / 读写通知（车端 ICCE 协议）
 */
@CapacitorPlugin(name = "DigitalKey")
public class DigitalKeyPlugin extends Plugin {
    // Capacitor 的插件队列还要响应停扫和范围调整，不能在其中等待扫描结束。
    private final java.util.concurrent.ExecutorService scanWorker =
        java.util.concurrent.Executors.newSingleThreadExecutor();

    @Override
    protected void handleOnDestroy() {
        BleKeyBridge.stopScan();
        scanWorker.shutdown();
        BleKeyBridge.disconnect();
        super.handleOnDestroy();
    }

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
    private static final java.util.regex.Pattern P_BLE_NAME =
            java.util.regex.Pattern.compile("(SGM[0-9A-Fa-f]{6})");
    private static final java.util.regex.Pattern P_VKID =
            java.util.regex.Pattern.compile("(?i)vkid[:：]\\s*([0-9a-f]{16})");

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
    private JSObject resultFromHolder(ScanHolder h, int files) {
        try {
            JSObject material = new JSObject();
            for (String k : new String[]{"vkId", "csk", "vk", "guid", "calibration", "cardATC", "vin"}) {
                String v = h.deStr.optString(k, "");
                if (!v.isEmpty()) {
                    material.put(k, v);
                }
            }
            if (h.cardAuthParam != null) material.put("cardAuthParam", h.cardAuthParam);
            if (h.duid != null) material.put("duid", h.duid);
            if (h.bleName != null) material.put("bleName", h.bleName);
            JSObject out = new JSObject();
            out.put("material", material);
            out.put("files", files);
            out.put("hasCardAuthParam", h.cardAuthParam != null || h.duid != null);
            return out;
        } catch (Exception err) {
            return null;
        }
    }

    /* --------------------------- 内置抓包 VPN 取钥匙（免 Root） --------------------------- */

    private boolean isCaptureCaTrusted() {
        try {
            byte[] expectedDer;
            try (java.io.InputStream is = getContext().getAssets().open("capture/ca.crt")) {
                java.security.cert.CertificateFactory cf = java.security.cert.CertificateFactory.getInstance("X.509");
                java.security.cert.X509Certificate expected = (java.security.cert.X509Certificate) cf.generateCertificate(is);
                expectedDer = expected.getEncoded();
            }
            java.security.KeyStore ks = java.security.KeyStore.getInstance("AndroidCAStore");
            ks.load(null);
            java.util.Enumeration<String> aliases = ks.aliases();
            while (aliases.hasMoreElements()) {
                String alias = aliases.nextElement();
                java.security.cert.Certificate cert = ks.getCertificate(alias);
                if (cert != null && java.util.Arrays.equals(expectedDer, cert.getEncoded())) {
                    return true;
                }
            }
        } catch (Exception ignored) {}
        return false;
    }

    @PluginMethod
    public void checkCaptureCaTrusted(PluginCall call) {
        call.resolve(new JSObject().put("trusted", isCaptureCaTrusted()));
    }

    @PluginMethod
    public void vpnStatus(PluginCall call) {
        JSObject out = new JSObject();
        out.put("active", CaptureVpnService.isRunning());
        out.put("caTrusted", isCaptureCaTrusted());
        call.resolve(out);
    }

    @PluginMethod
    public void startVpn(PluginCall call) {
        if (CaptureVpnService.isRunning()) {
            call.resolve(new JSObject().put("active", true).put("message", "抓包 VPN 已开启"));
            return;
        }
        Intent prep = VpnService.prepare(getContext());
        if (prep != null) {
            try {
                startActivityForResult(call, prep, "onVpnPermissionResult");
            } catch (Exception err) {
                call.reject("无法请求 VPN 权限: " + err.getMessage());
            }
            return;
        }
        launchCaptureVpn(call);
    }

    @ActivityCallback
    private void onVpnPermissionResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result == null || result.getResultCode() != Activity.RESULT_OK) {
            call.reject("未授予 VPN 权限，请在系统弹窗中点允许");
            return;
        }
        launchCaptureVpn(call);
    }

    private void launchCaptureVpn(PluginCall call) {
        try {
            Intent intent = new Intent(getContext(), CaptureVpnService.class);
            intent.setAction(CaptureVpnService.ACTION_START);
            getContext().startService(intent);
            getBridge().execute(() -> {
                for (int i = 0; i < 20 && !CaptureVpnService.isRunning(); i++) {
                    try { Thread.sleep(100); } catch (InterruptedException ignored) {}
                }
                JSObject out = new JSObject();
                out.put("active", CaptureVpnService.isRunning());
                out.put("message", CaptureVpnService.isRunning() ? "抓包 VPN 已开启" : "VPN 启动失败，请重试");
                call.resolve(out);
            });
        } catch (Exception err) {
            call.reject("启动抓包 VPN 失败: " + err.getMessage());
        }
    }

    @PluginMethod
    public void stopVpn(PluginCall call) {
        try {
            Intent intent = new Intent(getContext(), CaptureVpnService.class);
            intent.setAction(CaptureVpnService.ACTION_STOP);
            getContext().startService(intent);
            call.resolve(new JSObject().put("active", false));
        } catch (Exception err) {
            call.reject("关闭抓包 VPN 失败: " + err.getMessage());
        }
    }

    /** 导出 Buick Capture CA 证书到 Download 目录并拉起系统证书安装器 */
    @PluginMethod
    public void installCaptureCa(PluginCall call) {
        try {
            String savedPath = "Download/buick-capture-ca.crt";
            byte[] certBytes;
            try (java.io.InputStream is = getContext().getAssets().open("capture/ca.crt")) {
                java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
                certBytes = bos.toByteArray();
            }
            // 写入公共 Download 目录（Android 10+ 用 MediaStore.Downloads，兼容所有免 Root 机型）
            boolean written = false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                try {
                    android.content.ContentValues cv = new android.content.ContentValues();
                    cv.put(android.provider.MediaStore.Downloads.DISPLAY_NAME, "buick-capture-ca.crt");
                    cv.put(android.provider.MediaStore.Downloads.MIME_TYPE, "application/x-x509-ca-cert");
                    cv.put(android.provider.MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri uri = getContext().getContentResolver().insert(
                            android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                    if (uri != null) {
                        try (java.io.OutputStream os = getContext().getContentResolver().openOutputStream(uri)) {
                            if (os != null) {
                                os.write(certBytes);
                                written = true;
                            }
                        }
                    }
                } catch (Throwable ignored) {}
            }
            if (!written) {
                java.io.File dlDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                if (dlDir != null && (dlDir.exists() || dlDir.mkdirs())) {
                    try (java.io.FileOutputStream fos = new java.io.FileOutputStream(
                            new java.io.File(dlDir, "buick-capture-ca.crt"))) {
                        fos.write(certBytes);
                        written = true;
                    } catch (Throwable ignored) {}
                }
            }
            if (!written) {
                java.io.File extDir = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (extDir != null) {
                    java.io.File f = new java.io.File(extDir, "buick-capture-ca.crt");
                    try (java.io.FileOutputStream fos = new java.io.FileOutputStream(f)) {
                        fos.write(certBytes);
                        savedPath = f.getAbsolutePath();
                    }
                }
            }

            // 拉起系统证书安装器，失败则回退到安全设置页
            try {
                Intent install = new Intent("android.credentials.INSTALL");
                install.setComponent(new ComponentName("com.android.certinstaller", "com.android.certinstaller.CertInstallerMain"));
                install.setType("application/x-x509-ca-cert");
                install.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(install);
            } catch (Exception e1) {
                Intent sec = new Intent(Settings.ACTION_SECURITY_SETTINGS);
                sec.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(sec);
            }
            call.resolve(new JSObject().put("opened", true).put("path", savedPath));
        } catch (Exception err) {
            call.reject("导出或打开证书安装器失败: " + err.getMessage());
        }
    }

    /** 从内置抓包 VPN 捕获的上传包中提取钥匙物料（与 iOS 对齐：仅解析最新批次 + 校验当前 vkId，拒绝旧钥匙） */
    @PluginMethod
    public void captureImportKey(PluginCall call) {
        getBridge().execute(() -> {
            java.io.File dir = CaptureVpnService.getCaptureDir(getContext());
            java.io.File[] files = dir.listFiles((d, name) -> name.endsWith(".bin"));
            if (files == null || files.length == 0) {
                call.reject("还没抓到 iBuick 上传包：请保持抓包 VPN 开启，去 iBuick「意见反馈 → 提交日志」后再回来点导入");
                return;
            }
            // 按修改时间新 → 旧排序，仅检查距最新上传 120 秒内的同一批次，绝不回退到旧抓包
            java.util.Arrays.sort(files, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
            long newestMs = files[0].lastModified();
            String firstErr = null;
            int checked = 0;
            for (java.io.File f : files) {
                if (checked >= 4) break;
                if (newestMs > 0 && f.lastModified() > 0 && (newestMs - f.lastModified()) > 120_000L) break;
                checked++;
                ScanHolder local = new ScanHolder();
                scanCapturedBinFile(f, local);
                if (local.deStr != null) {
                    String matVkId = local.deStr.optString("vkId", "").replaceAll("[^0-9a-fA-F]", "").toUpperCase();
                    if (local.latestVkId != null && !local.latestVkId.isEmpty() && !matVkId.isEmpty()
                            && !local.latestVkId.equalsIgnoreCase(matVkId)) {
                        call.reject("日志当前钥匙 ID 是 " + local.latestVkId + "，但抓到的添加物料是旧钥匙 " + matVkId + "；已拒绝旧钥匙");
                        return;
                    }
                    JSObject parsed = resultFromHolder(local, checked);
                    if (parsed != null) {
                        call.resolve(parsed);
                        return;
                    }
                } else if (firstErr == null && local.latestVkId != null && !local.latestVkId.isEmpty()) {
                    firstErr = "当前日志里没有「添加钥匙」记录（当前钥匙 " + local.latestVkId + "）";
                }
            }
            call.reject(firstErr != null ? firstErr : ("已抓到 " + files.length + " 个上传包，但里面未找到钥匙信息：请确认在 iBuick 中已激活蓝牙钥匙后再提交一次日志"));
        });
    }

    private void scanCapturedBinFile(java.io.File file, ScanHolder h) {
        // 1. 先按明文扫一遍（兼容非压缩文本上传）
        try (java.io.BufferedReader br = new java.io.BufferedReader(
                new java.io.InputStreamReader(new java.io.FileInputStream(file), java.nio.charset.StandardCharsets.UTF_8))) {
            scanLines(br, h);
        } catch (Throwable ignored) {}

        // 2. 扫描二进制体中的内嵌 ZIP (50 4B 03 04) 与 GZIP (1F 8B 08) 偏移并流式解压扫描
        java.util.List<Long> zipOffsets = new java.util.ArrayList<>();
        java.util.List<Long> gzipOffsets = new java.util.ArrayList<>();
        try (java.io.InputStream is = new java.io.BufferedInputStream(new java.io.FileInputStream(file))) {
            byte[] buf = new byte[64 * 1024];
            int prev0 = -1, prev1 = -1, prev2 = -1;
            long pos = 0;
            int n;
            while ((n = is.read(buf)) > 0) {
                for (int i = 0; i < n; i++) {
                    int b = buf[i] & 0xFF;
                    if (prev2 == 0x50 && prev1 == 0x4B && prev0 == 0x03 && b == 0x04) {
                        zipOffsets.add(pos + i - 3);
                    } else if (prev1 == 0x1F && prev0 == 0x8B && b == 0x08) {
                        gzipOffsets.add(pos + i - 2);
                    }
                    prev2 = prev1;
                    prev1 = prev0;
                    prev0 = b;
                }
                pos += n;
            }
        } catch (Throwable ignored) {}

        // ZIP 内嵌流（同一 multipart 通常包含完整 zip，从首个 PK\x03\x04 起 ZipInputStream 会顺着读完所有条目）
        if (!zipOffsets.isEmpty()) {
            long firstZip = zipOffsets.get(0);
            try (java.io.FileInputStream fis = new java.io.FileInputStream(file)) {
                skipFully(fis, firstZip);
                try (java.util.zip.ZipInputStream zis = new java.util.zip.ZipInputStream(new java.io.BufferedInputStream(fis))) {
                    java.util.zip.ZipEntry entry;
                    while ((entry = zis.getNextEntry()) != null) {
                        if (!entry.isDirectory()) {
                            scanLines(new java.io.BufferedReader(
                                    new java.io.InputStreamReader(zis, java.nio.charset.StandardCharsets.UTF_8)), h);
                        }
                        zis.closeEntry();
                    }
                }
            } catch (Throwable ignored) {}
        }

        // GZIP 内嵌流（最多尝试前 16 处 1F 8B 08 偏移）
        int tried = 0;
        for (long off : gzipOffsets) {
            if (tried++ >= 16) break;
            try (java.io.FileInputStream fis = new java.io.FileInputStream(file)) {
                skipFully(fis, off);
                try (java.util.zip.GZIPInputStream gis = new java.util.zip.GZIPInputStream(new java.io.BufferedInputStream(fis))) {
                    scanLines(new java.io.BufferedReader(
                            new java.io.InputStreamReader(gis, java.nio.charset.StandardCharsets.UTF_8)), h);
                }
            } catch (Throwable ignored) {}
        }
    }

    private static void skipFully(java.io.InputStream is, long n) throws java.io.IOException {
        long rem = n;
        while (rem > 0) {
            long skipped = is.skip(rem);
            if (skipped <= 0) {
                if (is.read() == -1) break;
                rem--;
            } else {
                rem -= skipped;
            }
        }
    }

    private static final class ScanHolder {
        JSONObject deStr;
        String cardAuthParam;
        String duid;
        String bleName;
        String latestVkId;
    }

    private void scanLines(java.io.BufferedReader reader, ScanHolder h) {
        try {
            String line;
            while ((line = reader.readLine()) != null) {
                java.util.regex.Matcher mv = P_VKID.matcher(line);
                while (mv.find()) {
                    h.latestVkId = mv.group(1).toUpperCase();
                }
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
                m = P_BLE_NAME.matcher(line);
                if (m.find()) {
                    h.bleName = m.group(1).toUpperCase();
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
        final BleKeyBridge.ScanRun run = BleKeyBridge.beginScan(
            stopOnRssi == null ? Integer.MIN_VALUE : stopOnRssi, targetAddress, targetName);
        scanWorker.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    List<Map<String, Object>> devices = BleKeyBridge.scan(getContext(), duration, scanMode, run);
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
        boolean denied = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
            && ContextCompat.checkSelfPermission(getContext(), Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED;
        result.put("disconnectReason", denied ? "permission" : BleKeyBridge.disconnectReason);
        result.put("disconnectCode", BleKeyBridge.disconnectCode);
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

    /** 原生行车/车内上下文检测：车载模式 + 车机蓝牙音频（排除普通耳机）+ 安卓互联投屏 */
    @PluginMethod
    public void getDrivingContext(PluginCall call) {
        boolean carMode = false;
        boolean carAudio = false;
        boolean interconnectActive = false;
        try {
            android.app.UiModeManager uiMode = (android.app.UiModeManager) getContext().getSystemService(android.content.Context.UI_MODE_SERVICE);
            if (uiMode != null && uiMode.getCurrentModeType() == android.content.res.Configuration.UI_MODE_TYPE_CAR) {
                carMode = true;
            }
        } catch (Throwable ignored) {}
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                io.github.shaonialife.buicklinkplus.session.SessionController.INSTANCE.ensure(getContext().getApplicationContext());
                interconnectActive = io.github.shaonialife.buicklinkplus.session.SessionController.INSTANCE.snapshot().getStreaming();
            } catch (Throwable ignored) {}
        }
        try {
            boolean hasBtPerm = Build.VERSION.SDK_INT < Build.VERSION_CODES.S
                || ContextCompat.checkSelfPermission(getContext(), Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
            if (hasBtPerm) {
                android.bluetooth.BluetoothManager bm = (android.bluetooth.BluetoothManager) getContext().getSystemService(android.content.Context.BLUETOOTH_SERVICE);
                android.bluetooth.BluetoothAdapter adapter = bm != null ? bm.getAdapter() : null;
                if (adapter != null && adapter.isEnabled()) {
                    int hfpState = adapter.getProfileConnectionState(android.bluetooth.BluetoothProfile.HEADSET);
                    int a2dpState = adapter.getProfileConnectionState(android.bluetooth.BluetoothProfile.A2DP);
                    if (hfpState == android.bluetooth.BluetoothProfile.STATE_CONNECTED
                            || a2dpState == android.bluetooth.BluetoothProfile.STATE_CONNECTED) {
                        java.util.Set<android.bluetooth.BluetoothDevice> bonded = adapter.getBondedDevices();
                        if (bonded != null) {
                            for (android.bluetooth.BluetoothDevice dev : bonded) {
                                android.bluetooth.BluetoothClass bc = dev.getBluetoothClass();
                                int devCls = bc != null ? bc.getDeviceClass() : 0;
                                boolean isCarClass = devCls == android.bluetooth.BluetoothClass.Device.AUDIO_VIDEO_CAR_AUDIO;
                                String name = dev.getName() != null ? dev.getName().toLowerCase(java.util.Locale.ROOT) : "";
                                boolean isCarName = name.contains("buick") || name.contains("cadillac") || name.contains("sgm")
                                    || name.contains("chevrolet") || name.contains("mybuick") || name.contains("carplay")
                                    || name.contains("别克") || name.contains("凯迪拉克") || name.contains("车载");
                                if (isCarClass || isCarName) {
                                    // 通过隐藏方法 isConnected 或音频输出路由确认该车载设备确实处于活动连接
                                    try {
                                        java.lang.reflect.Method isConn = dev.getClass().getMethod("isConnected");
                                        if (Boolean.TRUE.equals(isConn.invoke(dev))) {
                                            carAudio = true;
                                            break;
                                        }
                                    } catch (Throwable ignored) {
                                        if (isCarClass) {
                                            carAudio = true;
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        } catch (Throwable ignored) {}
        JSObject out = new JSObject();
        out.put("carMode", carMode);
        out.put("carAudio", carAudio);
        out.put("automotive", false);
        out.put("interconnectActive", interconnectActive);
        call.resolve(out);
    }

    // 兼容旧版页面，忽略历史调试日志。
    @PluginMethod
    public void bleLog(PluginCall call) {
        call.resolve();
    }
}
