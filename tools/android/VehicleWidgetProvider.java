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
import android.widget.RemoteViews;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.UUID;

public class VehicleWidgetProvider extends AppWidgetProvider {
    static final String[] ACTIONS = {"lock", "windows", "trunk", "start", "find"};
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

    @Override public void onUpdate(Context c, AppWidgetManager manager, int[] ids) {
        SharedPreferences p = prefs(c);
        RemoteViews views = new RemoteViews(c.getPackageName(), R.layout.buick_widget);
        long updated = p.getLong("updated", 0);
        if (updated > 0) {
            views.setTextViewText(R.id.buick_name, p.getString("name", "别克 Control"));
            String time = new SimpleDateFormat("MM-dd HH:mm", Locale.CHINA).format(new Date(updated));
            views.setTextViewText(R.id.buick_time, time);
            views.setTextViewText(R.id.buick_range, p.getString("range", "—") + " km");
            views.setTextViewText(R.id.buick_fuel, "油量 " + p.getString("fuel", "—") + "%  " + p.getString("lock", ""));
        } else {
            views.setTextViewText(R.id.buick_name, "别克 Control");
            views.setTextViewText(R.id.buick_time, "");
            views.setTextViewText(R.id.buick_range, "— km");
            views.setTextViewText(R.id.buick_fuel, "打开应用同步车况");
        }
        if (status != null && android.os.SystemClock.elapsedRealtime() < expiry) {
            if (pending == null) views.setTextViewText(R.id.buick_time, status);
            for (int j = 0; j < ACTIONS.length; j++) {
                boolean working = ACTIONS[j].equals(pending);
                views.setViewVisibility(BUTTONS[j], working ? android.view.View.INVISIBLE : android.view.View.VISIBLE);
                views.setViewVisibility(SPIN[j], working ? android.view.View.VISIBLE : android.view.View.GONE);
            }
        } else {
            for (int j = 0; j < ACTIONS.length; j++) {
                views.setViewVisibility(BUTTONS[j], android.view.View.VISIBLE);
                views.setViewVisibility(SPIN[j], android.view.View.GONE);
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
        for (int i = -1; i < ACTIONS.length; i++) {
            Intent intent = i < 0 ? new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP) : new Intent(c, WidgetConfirmActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS);
            if (i >= 0) intent.putExtra("widgetNonce", nonce).putExtra("widgetAction", ACTIONS[i]);
            views.setOnClickPendingIntent(i < 0 ? R.id.buick_root : BUTTONS[i],
                PendingIntent.getActivity(c, 4100 + i, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        }
        manager.updateAppWidget(ids, views);
    }
}
