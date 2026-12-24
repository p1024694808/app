package com.buick.lacrosse3d;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.util.TypedValue;
import android.view.View;
import android.widget.RemoteViews;
import java.io.OutputStream;
import java.net.URL;
import java.text.NumberFormat;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Iterator;
import java.util.Locale;
import java.util.Scanner;
import java.util.UUID;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

public class VehicleWidgetProvider extends AppWidgetProvider {
    static final String[] ACTIONS = {"unlock", "windows", "trunk", "start", "find"};
    static final String[] ALL_ACTIONS = {
        "unlock", "lock", "windows", "openWindows", "closeWindows",
        "trunk", "openTrunk", "closeTrunk", "start", "stop", "find"
    };
    static final String ACTION_TOGGLE_MILEAGE = "com.buick.lacrosse3d.ACTION_TOGGLE_MILEAGE";
    static final String ACTION_REFRESH = "com.buick.lacrosse3d.ACTION_REFRESH";
    private static final int[] SLOTS = {R.id.buick_slot0, R.id.buick_slot1,
        R.id.buick_slot2, R.id.buick_slot3, R.id.buick_slot4};
    private static final int[] BUTTONS = {R.id.buick_action0, R.id.buick_action1,
        R.id.buick_action2, R.id.buick_action3, R.id.buick_action4};

    private static final int[] SPIN = {R.id.buick_progress0, R.id.buick_progress1, R.id.buick_progress2, R.id.buick_progress3, R.id.buick_progress4};
    private static String status, pending;
    private static long expiry;
    static void display(Context context, String key, String text) {
        Context app = context.getApplicationContext();
        pending = key;
        status = text;
        int delay = key == null ? 10000 : 65000;
        long until = android.os.SystemClock.elapsedRealtime() + delay;
        expiry = until;
        refresh(app);
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
            if (expiry == until) { pending = null; status = null; refresh(app); }
        }, delay);
    }

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("buick_widget", Context.MODE_PRIVATE);
    }

    static void refresh(Context c) {
        AppWidgetManager manager = AppWidgetManager.getInstance(c);
        int[] ids = manager.getAppWidgetIds(new ComponentName(c, VehicleWidgetProvider.class));
        if (ids.length > 0) new VehicleWidgetProvider().onUpdate(c, manager, ids);
    }

    @Override public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (intent == null) return;
        String action = intent.getAction();
        if (ACTION_TOGGLE_MILEAGE.equals(action)) {
            SharedPreferences p = prefs(context);
            p.edit().putBoolean("showMileage", !p.getBoolean("showMileage", false)).apply();
            refresh(context);
        } else if (ACTION_REFRESH.equals(action)) {
            triggerActiveRefresh(context);
        }
    }

    private static void triggerActiveRefresh(Context context) {
        Context app = context.getApplicationContext();
        JSONObject s = WidgetConfirmActivity.valid(WidgetConfirmActivity.session) ? WidgetConfirmActivity.session : null;
        if (s == null) {
            try {
                String saved = prefs(app).getString("refreshCreds", null);
                if (saved != null && !saved.isEmpty()) s = new JSONObject(saved);
            } catch (Exception ignored) {}
        }
        if (s == null || s.optString("vin", "").isEmpty() || s.optJSONObject("headers") == null) {
            display(app, null, "正在打开同步…");
            Intent launch = new Intent(app, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            app.startActivity(launch);
            return;
        }
        final JSONObject reqSession = s;
        display(app, null, "同步中…");
        new Thread(() -> {
            try {
                HttpsURLConnection h = (HttpsURLConnection) new URL(
                    "https://api.shanghaionstar.com/sos/vehoa/v1/remote/result/lastDiagnostics"
                ).openConnection();
                try {
                    h.setInstanceFollowRedirects(false);
                    h.setConnectTimeout(5000);
                    h.setReadTimeout(6000);
                    h.setRequestMethod("POST");
                    h.setDoOutput(true);
                    JSONObject headers = reqSession.getJSONObject("headers");
                    for (Iterator<String> it = headers.keys(); it.hasNext();) {
                        String k = it.next();
                        h.setRequestProperty(k, headers.getString(k));
                    }
                    byte[] bytes = new JSONObject().put("vin", reqSession.getString("vin")).toString().getBytes("UTF-8");
                    h.setFixedLengthStreamingMode(bytes.length);
                    try (OutputStream out = h.getOutputStream()) { out.write(bytes); }
                    if (h.getResponseCode() != 200) throw new java.io.IOException("HTTP " + h.getResponseCode());
                    String raw;
                    try (Scanner sc = new Scanner(h.getInputStream(), "UTF-8")) {
                        raw = sc.useDelimiter("\\A").hasNext() ? sc.next() : "";
                    }
                    JSONObject root = new JSONObject(raw);
                    if (!"E0000".equals(root.optString("bizCode"))) throw new java.io.IOException("bizCode");
                    JSONObject data = root.optJSONObject("data");
                    if (data != null) applyDiagnosticsToPrefs(app, data);
                    display(app, null, "已刷新");
                } finally {
                    h.disconnect();
                }
            } catch (Exception ignored) {
                display(app, null, "同步失败");
            }
        }).start();
    }

    private static void applyDiagnosticsToPrefs(Context app, JSONObject data) {
        JSONArray list = data.optJSONArray("diagnosticResponse");
        if (list == null) {
            JSONObject resp = data.optJSONObject("commandResponse");
            if (resp != null) {
                JSONObject body = resp.optJSONObject("body");
                if (body != null) list = body.optJSONArray("diagnosticResponse");
            }
        }
        SharedPreferences saved = prefs(app);
        SharedPreferences.Editor ed = saved.edit();
        Double totalRange = null, fuelRange = null, battRange = null;
        Double fuelLiters = null;
        int fuelPct = parseFuelPercent(saved.getString("fuel", ""));
        boolean foundEvBatt = false;
        if (list != null) {
            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                if (item == null) continue;
                JSONArray elems = item.optJSONArray("diagnosticElement");
                if (elems == null) continue;
                for (int j = 0; j < elems.length(); j++) {
                    JSONObject el = elems.optJSONObject(j);
                    if (el == null) continue;
                    String name = el.optString("name", "").toUpperCase(Locale.US);
                    String val = el.optString("value", "").trim();
                    if (val.isEmpty() || "null".equalsIgnoreCase(val)) continue;
                    try {
                        if (name.contains("TOTAL") && name.contains("RANGE")) totalRange = Double.parseDouble(val);
                        else if (name.contains("FUEL") && name.contains("RANGE")) fuelRange = Double.parseDouble(val);
                        else if (!name.contains("FUEL") && (name.startsWith("EV ") || name.contains(" EV ") || name.contains("EV_") || name.contains("HIGH VOLTAGE") || name.contains("HV ") || name.contains("BATTERY")) && name.contains("RANGE")) battRange = Double.parseDouble(val);
                        else if (name.contains("ODOMETER")) ed.putString("odometer", String.valueOf(Math.round(Double.parseDouble(val))));
                        else if (name.contains("FUEL") && name.contains("LEVEL") && !name.contains("AMOUNT") && !name.contains("VOLUME")) {
                            String unit = el.optString("unit", "").trim().toUpperCase(Locale.US);
                            if (unit.equals("L") || unit.contains("LITER") || unit.contains("LITRE")) {
                                fuelLiters = Double.parseDouble(val);
                            } else if (unit.isEmpty() || unit.contains("%") || unit.contains("PCT") || unit.contains("PERCENT")) {
                                fuelPct = parseFuelPercent(val);
                                if (fuelPct >= 0) ed.putString("fuel", String.valueOf(fuelPct));
                            }
                        }
                        else if (!name.contains("FUEL") && (name.startsWith("EV ") || name.contains(" EV ") || name.contains("EV_") || name.contains("HIGH VOLTAGE") || name.contains("HV ")) && !name.contains("12V") && !name.contains("AUX") && !name.contains("FOB") && !name.contains("KEY") && (name.contains("LEVEL") || name.contains("SOC"))) { ed.putString("battery", String.valueOf(Math.round(Double.parseDouble(val)))); foundEvBatt = true; }
                    } catch (NumberFormatException ignored) {}
                }
            }
        }
        boolean hasFuel = fuelPct >= 5 || (fuelLiters != null && fuelLiters >= 2);
        if (fuelRange != null && (!Double.isFinite(fuelRange) || fuelRange < 0 || (fuelRange == 0 && hasFuel))) {
            fuelRange = null;
        }
        if (battRange != null && (!Double.isFinite(battRange) || battRange < 0)) battRange = null;
        if (fuelRange != null || battRange != null) {
            long sum = (fuelRange != null ? Math.round(fuelRange) : 0)
                    + (battRange != null ? Math.round(battRange) : 0);
            ed.putString("range", String.valueOf(sum));
        } else if (totalRange != null && Double.isFinite(totalRange) && totalRange > 0 && !foundEvBatt) {
            ed.putString("range", String.valueOf(Math.round(totalRange)));
        }
        if (fuelRange != null && fuelRange >= 0) ed.putString("fuelRange", String.valueOf(Math.round(fuelRange)));
        if (battRange != null && battRange >= 0) { ed.putString("batteryRange", String.valueOf(Math.round(battRange))); foundEvBatt = true; }
        if (!foundEvBatt) { ed.remove("battery"); ed.remove("batteryRange"); }
        ed.putLong("updated", System.currentTimeMillis());
        ed.apply();
    }

    private static String formatNumber(String raw) {
        if (raw == null) return "—";
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || "—".equals(trimmed) || "null".equalsIgnoreCase(trimmed)) return "—";
        try {
            long val = Math.round(Double.parseDouble(trimmed));
            return NumberFormat.getIntegerInstance(Locale.US).format(val);
        } catch (NumberFormatException ignored) {
            return trimmed;
        }
    }

    private static int parseFuelPercent(String raw) {
        if (raw == null) return -1;
        try {
            int pct = (int) Math.round(Double.parseDouble(raw.trim()));
            return Math.max(0, Math.min(100, pct));
        } catch (NumberFormatException ignored) {
            return -1;
        }
    }

    private static Bitmap drawEnergyGauge(int percent, boolean isElectric, int cells) {
        final int cellW = cells <= 6 ? 20 : 14;
        final int gap = 7;
        final int cellH = 26;
        final int totalW = cells * cellW + (cells - 1) * gap;
        final int totalH = 30;
        final float top = (totalH - cellH) / 2f;
        final float radius = 4f;

        Bitmap bmp = Bitmap.createBitmap(totalW, totalH, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bmp);
        Paint bgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        bgPaint.setColor(Color.argb(56, 255, 255, 255));
        Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        int normalColor = isElectric ? Color.parseColor("#34D399") : Color.parseColor("#67C3FF");
        fillPaint.setColor(percent <= 15 ? Color.parseColor("#FF9F43") : normalColor);

        float perCell = 100f / cells;
        RectF rect = new RectF();
        for (int i = 0; i < cells; i++) {
            float x = i * (cellW + gap);
            rect.set(x, top, x + cellW, top + cellH);
            canvas.drawRoundRect(rect, radius, radius, bgPaint);

            float fillRatio = Math.max(0f, Math.min(1f, (percent - i * perCell) / perCell));
            if (fillRatio > 0f) {
                float w = cellW * fillRatio;
                canvas.save();
                canvas.clipRect(x, top, x + w, top + cellH);
                canvas.drawRoundRect(rect, radius, radius, fillPaint);
                canvas.restore();
            }
        }
        return bmp;
    }

    @Override public void onUpdate(Context c, AppWidgetManager manager, int[] ids) {
        SharedPreferences p = prefs(c);
        RemoteViews views = new RemoteViews(c.getPackageName(), R.layout.buick_widget);
        long updated = p.getLong("updated", 0);
        boolean isStale = updated <= 0 || (System.currentTimeMillis() - updated) > 30L * 60L * 1000L;
        if (updated > 0) {
            views.setTextViewText(R.id.buick_name, p.getString("name", "别克 Control"));
            String time = new SimpleDateFormat("MM-dd HH:mm", Locale.CHINA).format(new Date(updated));
            views.setTextViewText(R.id.buick_time, time + " ↻");
            views.setTextColor(R.id.buick_time, isStale ? Color.parseColor("#FBBF24") : Color.parseColor("#C8D6E5"));

            String rangeRaw = p.getString("range", "—");
            String odoRaw = p.getString("odometer", "");
            int fuelPct = parseFuelPercent(p.getString("fuel", ""));
            int battPct = parseFuelPercent(p.getString("battery", ""));
            String fuelRangeFmt = formatNumber(p.getString("fuelRange", ""));
            String battRangeFmt = formatNumber(p.getString("batteryRange", ""));
            boolean hasFuel = fuelPct >= 0 || !fuelRangeFmt.equals("—");
            boolean hasEv = battPct >= 0 || !battRangeFmt.equals("—");
            boolean isPhev = hasFuel && hasEv;
            boolean isEvOnly = !hasFuel && hasEv;

            boolean hasOdo = !formatNumber(odoRaw).equals("—");
            boolean hasRange = !formatNumber(rangeRaw).equals("—");
            boolean showMileage = p.getBoolean("showMileage", false) && hasOdo;

            String metricName = isPhev ? "综合续航" : (isEvOnly ? "纯电续航" : "预计续航");
            String label = (showMileage ? "总里程" : metricName) + ((hasOdo && hasRange) ? " ⇄" : "");
            views.setTextViewText(R.id.buick_metric_label, label);
            views.setTextViewText(R.id.buick_range, showMileage ? formatNumber(odoRaw) : formatNumber(rangeRaw));
            views.setTextViewTextSize(R.id.buick_range, TypedValue.COMPLEX_UNIT_SP, showMileage ? 20f : (isPhev ? 22f : 25f));
            views.setViewVisibility(R.id.buick_range_unit, View.VISIBLE);

            String lockText = p.getString("lock", "");
            if ("已上锁".equals(lockText)) lockText = "已锁车";
            else if ("未上锁".equals(lockText)) lockText = "未锁车";

            if (isPhev) {
                views.setTextViewText(R.id.buick_time, (lockText.isEmpty() ? time : (lockText + " · " + time)) + " ↻");
                views.setTextViewText(R.id.buick_fuel_icon, "⛽");
                views.setTextColor(R.id.buick_fuel_icon, Color.parseColor("#67C3FF"));
                views.setViewVisibility(R.id.buick_fuel_icon, View.VISIBLE);
                if (fuelPct >= 0) {
                    views.setImageViewBitmap(R.id.buick_fuel_bars, drawEnergyGauge(fuelPct, false, 6));
                    views.setViewVisibility(R.id.buick_fuel_bars, View.VISIBLE);
                } else {
                    views.setViewVisibility(R.id.buick_fuel_bars, View.GONE);
                }
                String fTxt = (fuelPct >= 0 ? (fuelPct + "%") : "—") + (!fuelRangeFmt.equals("—") ? (" " + fuelRangeFmt + "km") : "");
                views.setTextViewText(R.id.buick_fuel, " " + fTxt);
                views.setTextColor(R.id.buick_fuel, Color.parseColor("#D3E6FF"));

                views.setViewVisibility(R.id.buick_ev_row, View.VISIBLE);
                if (battPct >= 0) {
                    views.setImageViewBitmap(R.id.buick_ev_bars, drawEnergyGauge(battPct, true, 6));
                    views.setViewVisibility(R.id.buick_ev_bars, View.VISIBLE);
                } else {
                    views.setViewVisibility(R.id.buick_ev_bars, View.GONE);
                }
                String eTxt = (battPct >= 0 ? (battPct + "%") : "—") + (!battRangeFmt.equals("—") ? (" " + battRangeFmt + "km") : "");
                views.setTextViewText(R.id.buick_ev_text, " " + eTxt);
                views.setTextColor(R.id.buick_ev_text, Color.parseColor("#A7F3D0"));
            } else if (isEvOnly) {
                views.setViewVisibility(R.id.buick_ev_row, View.GONE);
                views.setTextViewText(R.id.buick_fuel_icon, "⚡");
                views.setTextColor(R.id.buick_fuel_icon, Color.parseColor("#34D399"));
                views.setViewVisibility(R.id.buick_fuel_icon, View.VISIBLE);
                if (battPct >= 0) {
                    views.setImageViewBitmap(R.id.buick_fuel_bars, drawEnergyGauge(battPct, true, 10));
                    views.setViewVisibility(R.id.buick_fuel_bars, View.VISIBLE);
                    String tail = battPct + "%" + (lockText.isEmpty() ? "" : (" · " + lockText));
                    views.setTextViewText(R.id.buick_fuel, " " + tail);
                    views.setTextColor(R.id.buick_fuel, "未锁车".equals(lockText)
                        ? Color.parseColor("#FF9F43") : Color.parseColor("#34D399"));
                } else {
                    views.setViewVisibility(R.id.buick_fuel_bars, View.GONE);
                    views.setTextViewText(R.id.buick_fuel, lockText);
                    views.setTextColor(R.id.buick_fuel, Color.parseColor("#A7F3D0"));
                }
            } else if (fuelPct >= 0) {
                views.setViewVisibility(R.id.buick_ev_row, View.GONE);
                views.setTextViewText(R.id.buick_fuel_icon, "⛽");
                views.setTextColor(R.id.buick_fuel_icon, Color.parseColor("#67C3FF"));
                views.setViewVisibility(R.id.buick_fuel_icon, View.VISIBLE);
                views.setImageViewBitmap(R.id.buick_fuel_bars, drawEnergyGauge(fuelPct, false, 10));
                views.setViewVisibility(R.id.buick_fuel_bars, View.VISIBLE);
                String tail = fuelPct + "%" + (lockText.isEmpty() ? "" : (" · " + lockText));
                views.setTextViewText(R.id.buick_fuel, " " + tail);
                views.setTextColor(R.id.buick_fuel, "未锁车".equals(lockText)
                    ? Color.parseColor("#FF9F43") : Color.parseColor("#67C3FF"));
            } else {
                views.setViewVisibility(R.id.buick_ev_row, View.GONE);
                views.setViewVisibility(R.id.buick_fuel_icon, View.GONE);
                views.setViewVisibility(R.id.buick_fuel_bars, View.GONE);
                views.setTextViewText(R.id.buick_fuel, lockText);
                views.setTextColor(R.id.buick_fuel, Color.parseColor("#C1E5FF"));
            }
        } else {
            views.setTextViewText(R.id.buick_name, "别克 Control");
            views.setTextViewText(R.id.buick_time, "点击刷新 ↻");
            views.setTextColor(R.id.buick_time, Color.parseColor("#FBBF24"));
            views.setTextViewText(R.id.buick_metric_label, "预计续航");
            views.setTextViewText(R.id.buick_range, "—");
            views.setTextViewTextSize(R.id.buick_range, TypedValue.COMPLEX_UNIT_SP, 25f);
            views.setViewVisibility(R.id.buick_range_unit, View.VISIBLE);
            views.setViewVisibility(R.id.buick_fuel_icon, View.GONE);
            views.setViewVisibility(R.id.buick_fuel_bars, View.GONE);
            views.setViewVisibility(R.id.buick_ev_row, View.GONE);
            views.setTextViewText(R.id.buick_fuel, "打开应用同步车况");
            views.setTextColor(R.id.buick_fuel, Color.parseColor("#C1E5FF"));
        }
        // 根据实车最新状态动态切换 5 个控制按钮的动作、文案、图标与激活高亮态
        boolean isUnlocked = "0".equals(p.getString("lockedState", "")) || "未锁车".equals(p.getString("lock", ""));
        boolean isWinOpen = "1".equals(p.getString("windowsOpenState", ""));
        boolean isTrunkOpen = "1".equals(p.getString("trunkOpenState", ""));
        boolean isEngineOn = "1".equals(p.getString("engineOnState", ""));
        String[] dynActions = {
            isUnlocked ? "lock" : "unlock",
            isWinOpen ? "closeWindows" : "windows",
            isTrunkOpen ? "closeTrunk" : "trunk",
            isEngineOn ? "stop" : "start",
            "find"
        };
        String[] dynLabels = {
            isUnlocked ? "锁车" : "解锁",
            isWinOpen ? "关车窗" : "降车窗",
            isTrunkOpen ? "关后备箱" : "开后备箱",
            isEngineOn ? "熄火" : "远程启动",
            "寻车"
        };
        int[] dynIcons = {
            isUnlocked ? R.drawable.buick_action_lock : R.drawable.buick_action0,
            isWinOpen ? R.drawable.buick_action_win_close : R.drawable.buick_action1,
            isTrunkOpen ? R.drawable.buick_action_trunk_close : R.drawable.buick_action2,
            isEngineOn ? R.drawable.buick_action_stop : R.drawable.buick_action3,
            R.drawable.buick_action4
        };
        boolean[] dynActive = { isUnlocked, isWinOpen, isTrunkOpen, isEngineOn, false };
        for (int j = 0; j < BUTTONS.length; j++) {
            views.setTextViewText(BUTTONS[j], dynLabels[j]);
            views.setTextViewCompoundDrawablesRelative(BUTTONS[j], 0, dynIcons[j], 0, 0);
            views.setInt(SLOTS[j], "setBackgroundResource",
                dynActive[j] ? R.drawable.buick_key_active : R.drawable.buick_key);
        }

        if (status != null && android.os.SystemClock.elapsedRealtime() < expiry) {
            if (pending == null) views.setTextViewText(R.id.buick_time, status);
            for (int j = 0; j < dynActions.length; j++) {
                boolean working = dynActions[j].equals(pending) || ACTIONS[j].equals(pending);
                views.setViewVisibility(BUTTONS[j], working ? View.INVISIBLE : View.VISIBLE);
                views.setViewVisibility(SPIN[j], working ? View.VISIBLE : View.GONE);
            }
        } else {
            for (int j = 0; j < dynActions.length; j++) {
                views.setViewVisibility(BUTTONS[j], View.VISIBLE);
                views.setViewVisibility(SPIN[j], View.GONE);
            }
        }
        Bitmap car = BitmapFactory.decodeFile(c.getNoBackupFilesDir() + "/widget-car.png");
        if (car != null) views.setImageViewBitmap(R.id.buick_car, car);
        else views.setImageViewResource(R.id.buick_car, R.drawable.buick_fallback);
        String nonce = p.getString("nonce", null);
        if (nonce == null) {
            nonce = UUID.randomUUID().toString();
            p.edit().putString("nonce", nonce).apply();
        }
        for (int i = -1; i < dynActions.length; i++) {
            Intent intent = i < 0 ? new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP) : new Intent(c, WidgetConfirmActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS);
            if (i >= 0) intent.putExtra("widgetNonce", nonce).putExtra("widgetAction", dynActions[i]);
            views.setOnClickPendingIntent(i < 0 ? R.id.buick_root : BUTTONS[i],
                PendingIntent.getActivity(c, 4100 + i, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        }
        Intent toggleIntent = new Intent(c, VehicleWidgetProvider.class).setAction(ACTION_TOGGLE_MILEAGE);
        views.setOnClickPendingIntent(R.id.buick_metric_box,
            PendingIntent.getBroadcast(c, 4199, toggleIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        Intent refreshIntent = new Intent(c, VehicleWidgetProvider.class).setAction(ACTION_REFRESH);
        views.setOnClickPendingIntent(R.id.buick_time,
            PendingIntent.getBroadcast(c, 4198, refreshIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        manager.updateAppWidget(ids, views);
    }
}
