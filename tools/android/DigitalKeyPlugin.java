package com.buick.lacrosse3d;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.VpnService;
import android.os.Build;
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
 * 蓝牙数字钥匙的原生能力入口：
 *  VPN / 证书 / 唤起 iBuick / 钥匙加密存储 / BLE 连接与报文记录。
 */
@CapacitorPlugin(name = "DigitalKey")
public class DigitalKeyPlugin extends Plugin {
    private static final String[] IBUICK_PACKAGES = {
        "com.shanghaigm.android.ibuick",
        "com.shanghaigm.ibuick",
        "com.saicmotor.ibuick",
        "com.gm.ibuick",
    };
    private static final int BLE_PERMISSION_REQUEST = 0x6B1C;

    /* ------------------------------ VPN ------------------------------ */

    @PluginMethod
    public void vpnStatus(PluginCall call) {
        JSObject result = new JSObject();
        result.put("active", CaptureVpnService.isActive());
        result.put("proxy", CaptureVpnService.getProxyAddress());
        result.put("supported", Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q);
        call.resolve(result);
    }

    @PluginMethod
    public void startVpn(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            JSObject result = new JSObject();
            result.put("supported", false);
            result.put("message", "Android 10 以下请在 Wi-Fi 设置里手动填写 HTTP 代理");
            call.resolve(result);
            return;
        }
        String host = call.getString("host", "");
        Integer port = call.getInt("port", 8899);
        if (host == null || host.trim().isEmpty() || port == null) {
            call.reject("代理地址为空");
            return;
        }
        Intent prepare = VpnService.prepare(getContext());
        if (prepare != null) {
            startActivityForResult(call, prepare, "vpnPermissionResult");
            return;
        }
        launchVpn(host, port, call);
    }

    @ActivityCallback
    private void vpnPermissionResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        if (result.getResultCode() == Activity.RESULT_OK) {
            launchVpn(call.getString("host", ""), call.getInt("port", 8899), call);
        } else {
            call.reject("未授予 VPN 权限");
        }
    }

    private void launchVpn(String host, Integer port, PluginCall call) {
        Intent intent = new Intent(getContext(), CaptureVpnService.class);
        intent.setAction(CaptureVpnService.ACTION_START);
        intent.putExtra(CaptureVpnService.EXTRA_HOST, host);
        intent.putExtra(CaptureVpnService.EXTRA_PORT, port == null ? 8899 : port);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                getContext().startForegroundService(intent);
            } else {
                getContext().startService(intent);
            }
        } catch (Exception err) {
            call.reject("启动 VPN 失败: " + err.getMessage());
            return;
        }
        JSObject result = new JSObject();
        result.put("supported", true);
        result.put("active", true);
        result.put("proxy", host + ":" + port);
        call.resolve(result);
    }

    @PluginMethod
    public void stopVpn(PluginCall call) {
        Intent intent = new Intent(getContext(), CaptureVpnService.class);
        intent.setAction(CaptureVpnService.ACTION_STOP);
        try {
            getContext().startService(intent);
        } catch (Exception ignored) {
            // 服务可能已经停了
        }
        getContext().stopService(new Intent(getContext(), CaptureVpnService.class));
        JSObject result = new JSObject();
        result.put("active", false);
        call.resolve(result);
    }

    /* --------------------------- 证书 / iBuick --------------------------- */

    @PluginMethod
    public void installCa(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || url.isEmpty()) {
            call.reject("证书地址为空");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        } catch (Exception err) {
            call.reject("无法打开下载链接: " + err.getMessage());
            return;
        }
        JSObject result = new JSObject();
        result.put("opened", true);
        result.put("hint", "下载后在 设置 → 安全 → 更多安全设置 → 加密与凭据 → 安装证书 → CA 证书 选择该文件");
        call.resolve(result);
    }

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
            Intent intent = getContext().getPackageManager().getLaunchIntentForPackage(pkg);
            if (intent != null) {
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

    private boolean isPackageInstalled(String pkg) {
        try {
            getContext().getPackageManager().getPackageInfo(pkg, 0);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    /* ------------------------------ 钥匙存储 ------------------------------ */

    @PluginMethod
    public void saveKey(PluginCall call) {
        String payload = call.getString("payload", "");
        if (payload == null || payload.isEmpty()) {
            call.reject("payload 为空");
            return;
        }
        try {
            DigitalKeyStore.save(getContext(), payload);
            call.resolve(new JSObject().put("saved", true));
        } catch (Exception err) {
            call.reject("保存失败: " + err.getMessage());
        }
    }

    @PluginMethod
    public void loadKey(PluginCall call) {
        try {
            String payload = DigitalKeyStore.load(getContext());
            JSObject result = new JSObject();
            result.put("payload", payload == null ? "" : payload);
            result.put("hasKey", payload != null);
            call.resolve(result);
        } catch (Exception err) {
            call.reject("读取失败: " + err.getMessage());
        }
    }

    @PluginMethod
    public void clearKey(PluginCall call) {
        DigitalKeyStore.clear(getContext());
        call.resolve(new JSObject().put("cleared", true));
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
        getBridge().execute(new Runnable() {
            @Override
            public void run() {
                try {
                    List<Map<String, Object>> devices = BleKeyBridge.scan(getContext(), duration);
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
                    result.put("connected", ok);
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
        JSObject result = new JSObject();
        result.put("connected", BleKeyBridge.isConnected());
        result.put("transcript", new JSONArray(BleKeyBridge.transcript()));
        call.resolve(result);
    }

    @PluginMethod
    public void bleWrite(PluginCall call) {
        String service = call.getString("service", "");
        String characteristic = call.getString("characteristic", "");
        String hex = call.getString("hex", "");
        boolean ok = BleKeyBridge.write(service, characteristic, hex);
        JSObject result = new JSObject();
        result.put("ok", ok);
        result.put("transcript", new JSONArray(BleKeyBridge.transcript()));
        call.resolve(result);
    }

    @PluginMethod
    public void bleDisconnect(PluginCall call) {
        BleKeyBridge.disconnect();
        call.resolve(new JSObject().put("connected", false));
    }

    @PluginMethod
    public void bleClearTranscript(PluginCall call) {
        BleKeyBridge.clearTranscript();
        call.resolve(new JSObject().put("cleared", true));
    }
}
