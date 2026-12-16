package com.buick.lacrosse3d;

import android.app.Service;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.RemoteException;

import java.util.ArrayList;
import java.util.List;

/**
 * 跑在 :android_interconnect 进程（ShizukuProvider 所在进程）里的桥接服务。
 * 主进程拿不到 Shizuku 的 binder（provider 是单例、multiprocess 必须为 false），
 * 所以主进程通过 Messenger 把 status / requestPermission / readKeyLines 转发到这里执行。
 *
 * 协议：
 *  MSG_STATUS(1)  -> MSG_STATUS_REPLY(2)   {status, uid}
 *  MSG_REQUEST_PERMISSION(3)（无回复）
 *  MSG_READ(4)    -> MSG_READ_REPLY(5)     {lines: ArrayList<String>} 或 {error: String}
 */
public class ShizukuBridgeService extends Service {

    static final int MSG_STATUS = 1;
    static final int MSG_STATUS_REPLY = 2;
    static final int MSG_REQUEST_PERMISSION = 3;
    static final int MSG_READ = 4;
    static final int MSG_READ_REPLY = 5;

    private final Handler handler = new Handler(Looper.getMainLooper(), msg -> {
        switch (msg.what) {
            case MSG_STATUS: {
                Bundle b = new Bundle();
                b.putString("status", ShizukuLogCore.status());
                b.putInt("uid", ShizukuLogCore.uid());
                Message reply = Message.obtain(null, MSG_STATUS_REPLY);
                reply.setData(b);
                try { msg.replyTo.send(reply); } catch (RemoteException ignored) { }
                return true;
            }
            case MSG_REQUEST_PERMISSION:
                ShizukuLogCore.requestPermission();
                return true;
            case MSG_READ:
                // Message 在 handler 返回后会被 Looper 回收，异步回调里不能再碰 msg
                final Messenger replyTo = msg.replyTo;
                ShizukuLogCore.readKeyLines(getApplicationContext(), (lines, error) -> {
                    if (error != null) {
                        Bundle b = new Bundle();
                        b.putString("error", error);
                        sendReply(replyTo, b);
                        return;
                    }
                    List<String> all = lines == null ? new ArrayList<>() : new ArrayList<>(lines);
                    if (all.isEmpty()) {
                        Bundle b = new Bundle();
                        b.putStringArrayList("lines", new ArrayList<>(all));
                        b.putBoolean("done", true);
                        sendReply(replyTo, b);
                        return;
                    }
                    // Messenger 底层也是 binder，单次有 ~1MB 限制：按每批 16 行（每行 ≤4KB）分片回传
                    for (int i = 0; i < all.size(); i += 16) {
                        int end = Math.min(all.size(), i + 16);
                        Bundle b = new Bundle();
                        b.putStringArrayList("lines", new ArrayList<>(all.subList(i, end)));
                        b.putBoolean("done", end >= all.size());
                        sendReply(replyTo, b);
                    }
                });
                return true;
            default:
                return false;
        }
    });

    private static void sendReply(Messenger to, Bundle data) {
        Message reply = Message.obtain(null, MSG_READ_REPLY);
        reply.setData(data);
        try { to.send(reply); } catch (Throwable ignored) { }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return new Messenger(handler).getBinder();
    }
}
