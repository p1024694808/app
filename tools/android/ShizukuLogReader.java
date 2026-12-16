package com.buick.lacrosse3d;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Message;
import android.os.Messenger;
import android.os.RemoteException;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 主进程侧入口：Shizuku 的 binder 只在 :android_interconnect 进程（ShizukuProvider 所在进程）里，
 * 主进程通过 ShizukuBridgeService（Messenger）转发 status / requestPermission / readKeyLines。
 * 对外接口保持不变。
 */
public final class ShizukuLogReader {

    public interface Callback {
        void onResult(List<String> lines, String error);
    }

    private ShizukuLogReader() {}

    private static volatile Messenger remote;
    private static boolean binding = false;
    private static String lastStatus = "none";
    private static int lastUid = -1;

    /** none: Shizuku 不可用（未装 / 未启动 / 主进程未拿到 binder）；no-permission: 装了但没授权；ok: 可用 */
    public static String status() {
        return status(getContextOrNull());
    }

    static String status(Context ctx) {
        Context c = ctx != null ? ctx : appContext;
        if (c == null) return "none";
        if (!ensureBound(c, 3000)) return "none";
        final CountDownLatch latch = new CountDownLatch(1);
        try {
            Message m = Message.obtain(null, ShizukuBridgeService.MSG_STATUS);
            m.replyTo = new Messenger(new android.os.Handler(android.os.Looper.getMainLooper(), msg -> {
                if (msg.what == ShizukuBridgeService.MSG_STATUS_REPLY) {
                    Bundle b = msg.getData();
                    lastStatus = b.getString("status", "none");
                    lastUid = b.getInt("uid", -1);
                    latch.countDown();
                }
                return true;
            }));
            remote.send(m);
        } catch (RemoteException e) {
            remote = null;
            return "none";
        }
        try { latch.await(2, TimeUnit.SECONDS); } catch (InterruptedException ignored) { }
        return lastStatus;
    }

    public static int uid() {
        return lastUid;
    }

    public static void requestPermission() {
        requestPermission(getContextOrNull());
    }

    static void requestPermission(Context ctx) {
        Context c = ctx != null ? ctx : appContext;
        if (c == null || !ensureBound(c, 2000)) return;
        try { remote.send(Message.obtain(null, ShizukuBridgeService.MSG_REQUEST_PERMISSION)); }
        catch (RemoteException e) { remote = null; }
    }

    /** 异步读取：结果通过 callback 返回（error 为 null 表示成功） */
    public static void readKeyLines(final Context ctx, final Callback cb) {
        if (ctx != null) appContext = ctx.getApplicationContext();
        final Context c = ctx != null ? ctx : appContext;
        if (c == null) { cb.onResult(null, "no-shizuku"); return; }
        new Thread(() -> {
            if (!ensureBound(c, 3000)) { cb.onResult(null, "no-shizuku"); return; }
            final CountDownLatch latch = new CountDownLatch(1);
            try {
                Message m = Message.obtain(null, ShizukuBridgeService.MSG_READ);
                final List<String> collected = new ArrayList<>();
                m.replyTo = new Messenger(new android.os.Handler(android.os.Looper.getMainLooper(), msg -> {
                    if (msg.what == ShizukuBridgeService.MSG_READ_REPLY) {
                        Bundle b = msg.getData();
                        String err = b.getString("error");
                        if (err != null) { cb.onResult(null, err); latch.countDown(); return true; }
                        List<String> part = b.getStringArrayList("lines");
                        if (part != null) collected.addAll(part);
                        if (b.getBoolean("done")) { cb.onResult(collected, null); latch.countDown(); }
                    }
                    return true;
                }));
                remote.send(m);
                // 最多等 25s：正常几秒内返回；超过说明 Shizuku 用户服务没起来，直接报超时让界面显示原因
                latch.await(25, TimeUnit.SECONDS);
                if (latch.getCount() > 0) cb.onResult(null, "TIMEOUT");
            } catch (Exception e) {
                cb.onResult(null, e.getMessage() == null ? "BRIDGE_FAIL" : e.getMessage());
            }
        }, "shizuku-bridge-read").start();
    }

    private static volatile Context appContext;

    private static Context getContextOrNull() {
        return appContext;
    }

    /** 确保已连接到桥接服务；返回当前是否可用 */
    private static boolean ensureBound(Context c, long waitMs) {
        if (remote != null) return true;
        final CountDownLatch latch = new CountDownLatch(1);
        synchronized (ShizukuLogReader.class) {
            if (remote != null) return true;
            if (!binding) {
                binding = true;
                appContext = c.getApplicationContext();
                Intent intent = new Intent(c, ShizukuBridgeService.class);
                try {
                    c.bindService(intent, new ServiceConnection() {
                        @Override
                        public void onServiceConnected(ComponentName name, IBinder binder) {
                            remote = new Messenger(binder);
                            binding = false;
                            latch.countDown();
                        }

                        @Override
                        public void onServiceDisconnected(ComponentName name) {
                            remote = null;
                            binding = false;
                        }

                        @Override
                        public void onBindingDied(ComponentName name) {
                            remote = null;
                            binding = false;
                            latch.countDown();
                        }

                        @Override
                        public void onNullBinding(ComponentName name) {
                            binding = false;
                            latch.countDown();
                        }
                    }, Context.BIND_AUTO_CREATE);
                } catch (Throwable e) {
                    binding = false;
                    return false;
                }
            }
        }
        try { latch.await(waitMs, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) { }
        return remote != null;
    }
}
