package com.buick.lacrosse3d;

import android.content.ComponentName;
import android.content.Context;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.os.IBinder;

import java.util.ArrayList;
import java.util.List;

import rikka.shizuku.Shizuku;

/**
 * 通过 Shizuku 借用 adb 权限读取 iBuick 私有日志（/sdcard/Android/data/com.buick/cache/log）。
 * 不需要 root；用户在 Shizuku 里启动服务（无线调试 / USB / root）后，本 App 发起授权一次即可。
 * 读取动作在 LogService（Shizuku UserService）里执行。
 * 本类只能在持有 ShizukuProvider 的进程（:android_interconnect）里调用；
 * 主进程请走 ShizukuLogReader → ShizukuBridgeService 转发。
 */
public final class ShizukuLogCore {

    public interface Callback {
        void onResult(List<String> lines, String error);
    }

    private ShizukuLogCore() {}

    private static ILogService service;
    private static boolean binding = false;
    private static Shizuku.UserServiceArgs args;
    private static ServiceConnection connection;
    private static final List<Callback> pending = new ArrayList<>();

    /** none: 没装 Shizuku；no-permission: 装了但没授权；ok: 可用 */
    public static String status() {
        try {
            if (!Shizuku.pingBinder()) return "none";
            if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) return "no-permission";
            return "ok";
        } catch (Throwable e) {
            return "none";
        }
    }

    public static int uid() {
        try { return Shizuku.getUid(); } catch (Throwable e) { return -1; }
    }

    public static void requestPermission() {
        try {
            Shizuku.addRequestPermissionResultListener((requestCode, grantResult) -> { });
            Shizuku.requestPermission(1001);
        } catch (Throwable ignored) { }
    }

    private static int bindAttempts = 0;

    /** 异步读取：结果通过 callback 返回（error 为 null 表示成功） */
    public static void readKeyLines(final Context ctx, final Callback cb) {
        if (service != null) {
            exec(cb);
            return;
        }
        pending.add(cb);
        if (binding) return;
        binding = true;
        final ComponentName cn = new ComponentName(ctx.getPackageName(), LogService.class.getName());
        args = new Shizuku.UserServiceArgs(cn).daemon(false)
                .processNameSuffix("buicklog" + bindAttempts).tag("buick-log" + bindAttempts).version(1 + bindAttempts);
        connection = new ServiceConnection() {
            @Override
            public void onServiceConnected(ComponentName name, IBinder binder) {
                service = ILogService.Stub.asInterface(binder);
                binding = false;
                bindAttempts = 0;
                List<Callback> list = new ArrayList<>(pending);
                pending.clear();
                for (Callback c : list) exec(c);
            }

            @Override
            public void onServiceDisconnected(ComponentName name) {
                service = null;
            }
        };
        try {
            Shizuku.bindUserService(args, connection);
            // 超时保护：8s 内用户服务没连上（Shizuku 可能缓存了已死实例，或分支版本不支持），换 tag/version 重绑一次；
            // 第二次仍失败直接报错，不让前端一直「正在读取」
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
                if (service != null || pending.isEmpty()) return;
                final ServiceConnection old = connection;
                final Shizuku.UserServiceArgs oldArgs = args;
                try { Shizuku.unbindUserService(oldArgs, old, true); } catch (Throwable ignored) { }
                service = null;
                binding = false;
                if (bindAttempts < 1) {
                    bindAttempts++;
                    List<Callback> list = new ArrayList<>(pending);
                    pending.clear();
                    for (Callback c : list) readKeyLines(ctx, c);
                } else {
                    bindAttempts = 0;
                    List<Callback> list = new ArrayList<>(pending);
                    pending.clear();
                    for (Callback c : list) c.onResult(null, "USER_SERVICE_TIMEOUT: Shizuku 用户服务没有启动，请重启 Shizuku 后重试（分支版本建议换官方 Shizuku）");
                }
            }, 8000);
        } catch (Throwable e) {
            binding = false;
            List<Callback> list = new ArrayList<>(pending);
            pending.clear();
            for (Callback c : list) c.onResult(null, e.getMessage() == null ? "BIND_FAIL" : e.getMessage());
        }
    }

    /** 分片拉取，避免 binder TransactionTooLarge */
    private static String pullChunked() throws android.os.RemoteException {
        StringBuilder sb = new StringBuilder();
        int offset = 0;
        while (true) {
            String part = service.readKeyLinesChunk(offset);
            if (part == null || part.isEmpty()) break;
            sb.append(part);
            offset += part.length();
            if (offset > 8 * 1024 * 1024) break; // 8MB 上限保护
        }
        return sb.toString();
    }

    private static void exec(final Callback cb) {
        new Thread(() -> {
            try {
                String text = pullChunked();
                List<String> lines = new ArrayList<>();
                for (String l : text.split("\n")) if (!l.isEmpty()) lines.add(l);
                cb.onResult(lines, null);
            } catch (Throwable e) {
                cb.onResult(null, e.getMessage() == null ? "READ_FAIL" : e.getMessage());
            }
        }, "shizuku-log-read").start();
    }
}
