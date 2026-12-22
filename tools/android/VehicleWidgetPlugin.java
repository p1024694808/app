package com.buick.lacrosse3d;

import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.Arrays;

@CapacitorPlugin(name = "VehicleWidget")
public class VehicleWidgetPlugin extends Plugin {
    @Override protected void handleOnPause() { WidgetConfirmActivity.capture(getBridge().getWebView()); }
    @Override protected void handleOnResume() { WidgetConfirmActivity.clear(); }
    private SharedPreferences prefs() { return VehicleWidgetProvider.prefs(getContext()); }
    private File carFile() { return new File(getContext().getNoBackupFilesDir(), "widget-car.png"); }

    @Override protected void handleOnNewIntent(Intent intent) {
        if (intent == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        String nonce = prefs().getString("nonce", null);
        String action = intent.getStringExtra("widgetAction");
        if (nonce == null || !nonce.equals(intent.getStringExtra("widgetNonce"))
                || !Arrays.asList(VehicleWidgetProvider.ALL_ACTIONS).contains(action)) return;
        intent.removeExtra("widgetAction");
        intent.removeExtra("widgetNonce");
        JSObject event = new JSObject();
        event.put("action", action);
        notifyListeners("widgetAction", event, true);
    }

    @PluginMethod public void widgetMode(PluginCall call) {
        android.appwidget.AppWidgetManager manager = android.appwidget.AppWidgetManager.getInstance(getContext());
        int[] widgets = manager.getAppWidgetIds(new android.content.ComponentName(getContext(), VehicleWidgetProvider.class));
        JSObject status = new JSObject();
        status.put("installed", widgets.length > 0);
        boolean pinSupported = android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O
            && manager.isRequestPinAppWidgetSupported();
        status.put("pinSupported", pinSupported);
        call.resolve(status);
    }

    @PluginMethod public void requestPinWidget(PluginCall call) {
        if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.O) {
            JSObject res = new JSObject();
            res.put("supported", false);
            res.put("requested", false);
            call.resolve(res);
            return;
        }
        getBridge().executeOnMainThread(() -> {
            JSObject res = new JSObject();
            try {
                android.appwidget.AppWidgetManager manager = android.appwidget.AppWidgetManager.getInstance(getContext());
                boolean supported = manager.isRequestPinAppWidgetSupported();
                res.put("supported", supported);
                if (!supported) {
                    res.put("requested", false);
                    call.resolve(res);
                    return;
                }
                android.content.ComponentName provider = new android.content.ComponentName(getContext(), VehicleWidgetProvider.class);
                boolean requested = manager.requestPinAppWidget(provider, null, null);
                res.put("requested", requested);
                call.resolve(res);
            } catch (Exception e) {
                res.put("supported", false);
                res.put("requested", false);
                call.resolve(res);
            }
        });
    }

    @PluginMethod public void setSnapshot(PluginCall call) {
        long time = call.getData().optLong("updatedAt", 0);
        if (time <= 0 || time < prefs().getLong("updated", 0)) { call.resolve(); return; }
        Boolean locked = call.getBoolean("locked");
        Boolean windowsOpen = call.getBoolean("windowsOpen");
        Boolean trunkOpen = call.getBoolean("trunkOpen");
        Boolean engineOn = call.getBoolean("engineOn");
        com.getcapacitor.JSObject d = call.getData();
        String rangeStr = d.isNull("rangeKm") ? "—" : d.optString("rangeKm", "—");
        String odoStr = d.isNull("odometerKm") ? "" : d.optString("odometerKm", "");
        String fuelStr = d.isNull("fuelPercent") ? "" : d.optString("fuelPercent", "");
        String fuelRangeStr = d.isNull("fuelRangeKm") ? "" : d.optString("fuelRangeKm", "");
        String battStr = d.isNull("batteryPercent") ? "" : d.optString("batteryPercent", "");
        String battRangeStr = d.isNull("batteryRangeKm") ? "" : d.optString("batteryRangeKm", "");
        SharedPreferences.Editor ed = prefs().edit()
            .putLong("updated", time)
            .putString("name", call.getString("name", "别克 Control"))
            .putString("range", rangeStr)
            .putString("odometer", odoStr)
            .putString("fuel", fuelStr)
            .putString("fuelRange", fuelRangeStr)
            .putString("battery", battStr)
            .putString("batteryRange", battRangeStr)
            .putString("lock", locked == null ? "" : locked ? "已锁车" : "未锁车");
        if (locked != null) ed.putString("lockedState", locked ? "1" : "0");
        if (windowsOpen != null) ed.putString("windowsOpenState", windowsOpen ? "1" : "0");
        if (trunkOpen != null) ed.putString("trunkOpenState", trunkOpen ? "1" : "0");
        if (engineOn != null) ed.putString("engineOnState", engineOn ? "1" : "0");
        ed.apply();
        VehicleWidgetProvider.refresh(getContext());
        call.resolve();
    }

    @PluginMethod public void clearSnapshot(PluginCall call) {
        prefs().edit().clear().apply();
        carFile().delete();
        VehicleWidgetProvider.refresh(getContext());
        call.resolve();
    }

    @PluginMethod public void setArtwork(PluginCall call) {
        String png = call.getString("png", "");
        if (png.length() > 850000) { call.reject("Artwork too large"); return; }
        try {
            byte[] bytes = Base64.decode(png, Base64.DEFAULT);
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
            if (opts.outWidth != 720 || opts.outHeight != 390) { call.reject("Invalid artwork"); return; }
            opts.inJustDecodeBounds = false;
            opts.inSampleSize = 2;
            Bitmap car = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
            if (car == null) { call.reject("Invalid image"); return; }
            try (FileOutputStream out = new FileOutputStream(carFile())) {
                car.compress(Bitmap.CompressFormat.PNG, 100, out);
            }
            VehicleWidgetProvider.refresh(getContext());
            call.resolve();
        } catch (IOException | IllegalArgumentException e) { call.reject("Cannot save widget car"); }
    }
}
