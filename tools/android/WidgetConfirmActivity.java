package com.buick.lacrosse3d;

import android.app.*;
import android.os.*;
import android.view.WindowManager;
import org.json.JSONObject;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;
import java.io.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;

public final class WidgetConfirmActivity extends Activity {
    static volatile JSONObject session;
    static volatile long expires;
    static final AtomicBoolean busy = new AtomicBoolean();
    static int generation;
    static void clear() { generation++; session = null; }
    static void capture(android.webkit.WebView web) {
        clear();
        int stamp = generation;
        long start = SystemClock.elapsedRealtime();
        web.evaluateJavascript("window.buickDesktopSession?.()", json -> {
            if (stamp != generation) return;
            try {
                JSONObject s = new JSONObject(json);
                expires = start + Math.min(300000L, s.getLong("ttl"));
                session = s;
                try {
                    JSONObject ro = new JSONObject();
                    ro.put("vin", s.optString("vin"));
                    ro.put("headers", s.optJSONObject("headers"));
                    VehicleWidgetProvider.prefs(web.getContext()).edit().putString("refreshCreds", ro.toString()).apply();
                } catch (Exception ignored) {}
                new Handler(Looper.getMainLooper()).postDelayed(() -> {
                    if (stamp == generation) clear();
                }, Math.max(1, expires - SystemClock.elapsedRealtime()));
            } catch (Exception ignored) { clear(); }
        });
    }
    static boolean valid(JSONObject s) {
        return s != null && s == session && SystemClock.elapsedRealtime() < expires;
    }
    private String label(String cmd) {
        switch(cmd) {
            case "unlockDoor": return "解锁";
            case "lockDoor": return "锁车";
            case "openWindows": return "降车窗";
            case "closeWindows": return "关车窗";
            case "openTrunk":
            case "unlockTrunk": return "开后备箱";
            case "closeTrunk":
            case "lockTrunk": return "关后备箱";
            case "start": return "远程启动";
            case "cancelStart": return "远程熄火";
            case "alert": return "闪灯鸣笛";
            default: return null;
        }
    }
    private void applyStateAfterSuccess(String cmd) {
        android.content.SharedPreferences.Editor ed = VehicleWidgetProvider.prefs(this).edit();
        switch (cmd) {
            case "lockDoor": ed.putString("lockedState", "1").putString("lock", "已锁车"); break;
            case "unlockDoor": ed.putString("lockedState", "0").putString("lock", "未锁车"); break;
            case "openWindows": ed.putString("windowsOpenState", "1"); break;
            case "closeWindows": ed.putString("windowsOpenState", "0"); break;
            case "openTrunk":
            case "unlockTrunk": ed.putString("trunkOpenState", "1"); break;
            case "closeTrunk":
            case "lockTrunk": ed.putString("trunkOpenState", "0"); break;
            case "start": ed.putString("engineOnState", "1"); break;
            case "cancelStart": ed.putString("engineOnState", "0"); break;
            default: return;
        }
        ed.apply();
    }
    private boolean submitted;
    private AlertDialog dialog;
    private boolean unlocked() { return !getSystemService(KeyguardManager.class).isKeyguardLocked(); }
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        String nonce = VehicleWidgetProvider.prefs(this).getString("nonce", null);
        String key = getIntent().getStringExtra("widgetAction");
        if (state != null || !unlocked() || nonce == null || !nonce.equals(getIntent().getStringExtra("widgetNonce"))
            || !Arrays.asList(VehicleWidgetProvider.ALL_ACTIONS).contains(key)) { finish(); return; }
        JSONObject s = session;
        if (!valid(s) || s.optJSONObject("commands") == null) { promptOpenApp("请先打开别克刷新车况，再回桌面操作"); return; }
        String cmd = s.optJSONObject("commands").optString(key);
        String name = label(cmd), vin = s.optString("vin");
        if (name == null || vin.length()!=17) { finish(); return; }
        long deadline = SystemClock.elapsedRealtime() + 20000;
        dialog = new AlertDialog.Builder(this).setTitle("确认" + name + "？")
            .setMessage("车辆尾号 " + vin.substring(13) + ("start".equals(cmd) ? " · 仅限室外通风处，确认车辆停稳且周围安全。" : " · 请确认车辆及周围安全。"))
            .setNegativeButton("取消",(d,i)->finish()).setOnCancelListener(d->finish())
            .setPositiveButton("确认" + name,(d,i)->{
                if (submitted || !unlocked() || !valid(s) || SystemClock.elapsedRealtime() >= deadline || !busy.compareAndSet(false,true)) {
                    result("操作过期或忙碌，未发送"); return;
                }
                submitted = true;
                VehicleWidgetProvider.display(this, key, name + " · 执行中");
                new Thread(()->{
                    String msg;
                    try { msg = send(s,cmd); } finally { busy.set(false); }
                    runOnUiThread(()->{
                        if ("执行成功".equals(msg) || "已回执，状态待核实".equals(msg)) {
                            applyStateAfterSuccess(cmd);
                        }
                        String brief = msg.startsWith("回执") ? "回执未知" : msg.startsWith("校验") ? "未发送" : msg;
                        VehicleWidgetProvider.display(this, null, name+" · "+brief);
                        result(name+" · "+msg);
                    });
                }).start();
            }).show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setFilterTouchesWhenObscured(true);
        getWindow().getDecorView().postDelayed(()->{ if (!submitted) finish(); },20000);
    }
    @Override protected void onStop() { super.onStop(); if (!submitted) finish(); }
    @Override protected void onDestroy() { if (dialog != null) dialog.dismiss(); super.onDestroy(); }
    private void result(String msg) {
        if (isFinishing() || isDestroyed()) return;
        dialog = new AlertDialog.Builder(this).setMessage(msg).setPositiveButton("知道了",(d,i)->finish())
            .setOnCancelListener(d->finish()).show();
    }
    private void promptOpenApp(String msg) {
        if (isFinishing() || isDestroyed()) return;
        dialog = new AlertDialog.Builder(this).setMessage(msg)
            .setNegativeButton("取消", (d, i) -> finish())
            .setPositiveButton("去打开", (d, i) -> {
                startActivity(new android.content.Intent(this, MainActivity.class)
                    .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK | android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP));
                finish();
            })
            .setOnCancelListener(d -> finish()).show();
    }
    private JSONObject post(JSONObject s,String path,JSONObject body) throws Exception {
        HttpsURLConnection h=(HttpsURLConnection)new URL("https://api.shanghaionstar.com/sos/"+path).openConnection();
        try {
            h.setInstanceFollowRedirects(false);
            h.setConnectTimeout(4000); h.setReadTimeout(4000); h.setRequestMethod("POST"); h.setDoOutput(true);
            JSONObject headers=s.getJSONObject("headers");
            for (Iterator<String> it=headers.keys();it.hasNext();) {
                String k=it.next(); h.setRequestProperty(k,headers.getString(k));
            }
            byte[] bytes=body.put("vin",s.getString("vin")).toString().getBytes("UTF-8");
            h.setFixedLengthStreamingMode(bytes.length);
            if (!valid(s)) throw new IOException();
            try(OutputStream out=h.getOutputStream()){ out.write(bytes); }
            if(h.getResponseCode()!=200) throw new IOException();
            try(Scanner sc=new Scanner(h.getInputStream(),"UTF-8")) {
                JSONObject obj=new JSONObject(sc.useDelimiter("\\A").next());
                if(!"E0000".equals(obj.optString("bizCode"))) throw new IOException();
                return obj.optJSONObject("data");
            }
        } finally { h.disconnect(); }
    }
    private String send(JSONObject s,String cmd) {
        boolean sent=false;
        try {
            post(s,"personoa/v1/pin/verifyPin",new JSONObject().put("pin",s.getString("pin")));
            if(!valid(s) || !unlocked()) return "已取消";
            sent=true;
            JSONObject ctrl = null;
            String[][] attempts = "openTrunk".equals(cmd)
                ? new String[][]{{cmd,"microService"},{cmd,"legacy"},{"unlockTrunk","legacy"}}
                : "closeTrunk".equals(cmd)
                    ? new String[][]{{cmd,"microService"},{cmd,"legacy"},{"lockTrunk","legacy"}}
                    : new String[][]{{cmd,"microService"},{cmd,"legacy"}};
            for (String[] a : attempts) {
                try {
                    ctrl = post(s,"vehoa/v2/remote/control",new JSONObject().put("type",a[0]).put("requestChannel",a[1]));
                    if (ctrl != null && ctrl.has("requestId")) break;
                } catch (Exception ignoredAttempt) {}
            }
            if (ctrl == null || !ctrl.has("requestId")) return "回执未知，请核实车况";
            JSONObject query=new JSONObject().put("requestChannel",ctrl.optString("requestChannel","microService")).put("requestId",ctrl.get("requestId"));
            for(int i=0;i<6;i++) {
                Thread.sleep(1500);
                JSONObject data=post(s,"vehoa/v2/remote/result",query);
                JSONObject res=data==null?null:data.optJSONObject("commandResponse");
                if(res==null) continue;
                String status=res.optString("status").toLowerCase(Locale.ROOT);
                if (Arrays.asList("success", "succeeded", "complete", "completed").contains(status)) {
                    return "openTrunk".equals(cmd) || "closeTrunk".equals(cmd) || "lockTrunk".equals(cmd) || "unlockTrunk".equals(cmd)
                        ? "已回执，状态待核实" : "执行成功";
                }
                if(Arrays.asList("failed","failure","rejected").contains(status)) return "执行失败";
            }
        } catch(Exception ignored) {}
        return sent?"回执未知，请核实车况":"校验未通过，未发送";
    }
}