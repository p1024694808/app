package com.buick.lacrosse3d;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;
import com.buick.lacrosse3d.carplay.CarPlayConfig;
import com.buick.lacrosse3d.carplay.CarPlayForegroundService;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Brand-new Android Interconnect Capacitor Plugin:
 * Wireless CarPlay Bridge (BLE EIR -> L2CAP/iAP2 -> Wi-Fi P2P -> CarPlay RTSP/H.264/Audio -> MediaProjection/CarLife Hook -> Reverse Touch).
 */
@CapacitorPlugin(
        name = "AndroidInterconnect",
        permissions = {
                @Permission(alias = "bluetooth", strings = {
                        Manifest.permission.BLUETOOTH_ADVERTISE,
                        Manifest.permission.BLUETOOTH_CONNECT,
                        Manifest.permission.BLUETOOTH_SCAN
                }),
                @Permission(alias = "wifi", strings = {
                        Manifest.permission.ACCESS_FINE_LOCATION,
                        Manifest.permission.NEARBY_WIFI_DEVICES
                }),
                @Permission(alias = "audio", strings = {
                        Manifest.permission.RECORD_AUDIO
                })
        }
)
public class AndroidInterconnectPlugin extends Plugin {
    @Override
    public void load() {
        CarPlayForegroundService.setEventSink(new CarPlayForegroundService.EventSink() {
            @Override
            public void onStateChanged(JSONObject snapshot) {
                try {
                    notifyListeners("bridgeState", JSObject.fromJSONObject(snapshot));
                } catch (JSONException ignored) {}
            }

            @Override
            public void onLogAppended(JSONObject logEntry) {
                try {
                    notifyListeners("bridgeLog", JSObject.fromJSONObject(logEntry));
                } catch (JSONException ignored) {}
            }
        });
    }

    @PluginMethod
    public void availability(PluginCall call) {
        JSObject res = new JSObject();
        res.put("available", true);
        res.put("sdkInt", Build.VERSION.SDK_INT);
        res.put("bluetoothReady", hasBtPermissions());
        res.put("wifiReady", hasWifiPermissions());
        res.put("audioReady", hasPerm(Manifest.permission.RECORD_AUDIO));
        call.resolve(res);
    }

    @PluginMethod
    public void requestBridgePermissions(PluginCall call) {
        requestAllPermissions(call, "bridgePermissionsCallback");
    }

    @PluginMethod
    public void detectCarSources(PluginCall call) {
        call.resolve(new JSObject()
                .put("carWith", isEnabledPackage("com.miui.carlink"))
                .put("carLife", isEnabledPackage("com.baidu.carlife")));
    }

    @PermissionCallback
    private void bridgePermissionsCallback(PluginCall call) {
        availability(call);
    }

    @PluginMethod
    public void getState(PluginCall call) {
        CarPlayForegroundService svc = CarPlayForegroundService.getInstance();
        if (svc == null) {
            JSObject idle = new JSObject();
            idle.put("running", false);
            idle.put("stage", "IDLE");
            idle.put("bleActive", false);
            idle.put("iap2Active", false);
            idle.put("wifiP2pActive", false);
            idle.put("carPlayServerActive", false);
            idle.put("mediaActive", false);
            idle.put("hasProjectionConsent", false);
            call.resolve(idle);
            return;
        }
        try {
            call.resolve(JSObject.fromJSONObject(svc.buildStateSnapshot()));
        } catch (JSONException e) {
            call.reject("读取桥接状态失败", e);
        }
    }

    @PluginMethod
    public void startBridge(PluginCall call) {
        JSObject cfgObj = call.getObject("config", new JSObject());
        Intent intent = new Intent(getContext(), CarPlayForegroundService.class);
        intent.setAction(CarPlayForegroundService.ACTION_START);
        intent.putExtra(CarPlayForegroundService.EXTRA_CONFIG_JSON, cfgObj.toString());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getContext().startForegroundService(intent);
        } else {
            getContext().startService(intent);
        }
        call.resolve(new JSObject().put("started", true));
    }

    @PluginMethod
    public void stopBridge(PluginCall call) {
        Intent intent = new Intent(getContext(), CarPlayForegroundService.class);
        intent.setAction(CarPlayForegroundService.ACTION_STOP);
        getContext().startService(intent);
        call.resolve(new JSObject().put("stopped", true));
    }

    @PluginMethod
    public void requestMediaProjection(PluginCall call) {
        MediaProjectionManager mpm = (MediaProjectionManager) getContext().getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (mpm == null) {
            call.reject("当前系统不支持 MediaProjection");
            return;
        }
        startActivityForResult(call, mpm.createScreenCaptureIntent(), "mediaProjectionResult");
    }

    @ActivityCallback
    private void mediaProjectionResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("用户取消了 MediaProjection 录屏授权");
            return;
        }
        Intent intent = new Intent(getContext(), CarPlayForegroundService.class);
        intent.setAction(CarPlayForegroundService.ACTION_SET_PROJECTION);
        intent.putExtra(CarPlayForegroundService.EXTRA_RESULT_CODE, result.getResultCode());
        intent.putExtra(CarPlayForegroundService.EXTRA_RESULT_DATA, result.getData());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getContext().startForegroundService(intent);
        } else {
            getContext().startService(intent);
        }
        call.resolve(new JSObject().put("granted", true));
    }

    @PluginMethod
    public void setCaptureSource(PluginCall call) {
        String sourceStr = call.getString("source", "MEDIA_PROJECTION");
        CarPlayForegroundService svc = CarPlayForegroundService.getInstance();
        if (svc == null) {
            call.resolve(new JSObject().put("source", sourceStr).put("applied", false));
            return;
        }
        try {
            CarPlayConfig.CaptureSource source = CarPlayConfig.CaptureSource.valueOf(sourceStr);
            svc.switchCaptureSource(source);
            call.resolve(new JSObject().put("source", source.name()).put("applied", true));
        } catch (IllegalArgumentException e) {
            call.reject("未知采集源: " + sourceStr);
        }
    }

    @PluginMethod
    public void sendTestTouch(PluginCall call) {
        CarPlayForegroundService svc = CarPlayForegroundService.getInstance();
        if (svc == null) {
            call.reject("请先启动无线 CarPlay 桥接服务");
            return;
        }
        String action = call.getString("action", "tap");
        float x = call.getFloat("x", 0.5f);
        float y = call.getFloat("y", 0.5f);
        boolean normalized = call.getBoolean("normalized", true);
        float[] mapped = svc.injectTestTouch(action, x, y, normalized);
        JSObject res = new JSObject();
        res.put("phoneX", mapped[0]);
        res.put("phoneY", mapped[1]);
        call.resolve(res);
    }

    @PluginMethod
    public void clearLogs(PluginCall call) {
        CarPlayForegroundService svc = CarPlayForegroundService.getInstance();
        if (svc != null) svc.clearLogs();
        call.resolve();
    }

    private boolean hasPerm(String perm) {
        return ContextCompat.checkSelfPermission(getContext(), perm) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean isEnabledPackage(String packageName) {
        try {
            return getContext().getPackageManager().getApplicationInfo(packageName, 0).enabled;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    private boolean hasBtPermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return hasPerm(Manifest.permission.BLUETOOTH_ADVERTISE)
                    && hasPerm(Manifest.permission.BLUETOOTH_CONNECT)
                    && hasPerm(Manifest.permission.BLUETOOTH_SCAN);
        }
        return true;
    }

    private boolean hasWifiPermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return hasPerm(Manifest.permission.NEARBY_WIFI_DEVICES)
                    && hasPerm(Manifest.permission.ACCESS_FINE_LOCATION);
        }
        return hasPerm(Manifest.permission.ACCESS_FINE_LOCATION);
    }
}
