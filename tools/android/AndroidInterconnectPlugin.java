package com.buick.lacrosse3d;

import android.content.Intent;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import io.github.shaonialife.buicklinkplus.MainActivity;
import io.github.shaonialife.buicklinkplus.session.SessionController;
import io.github.shaonialife.buicklinkplus.session.SessionSnapshot;

/**
 * 安卓互联：打开内置的 Buick Link + 主界面并查询连接状态。
 */
@CapacitorPlugin(name = "AndroidInterconnect")
public class AndroidInterconnectPlugin extends Plugin {

    @PluginMethod
    public void openBuickCar(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            call.reject("安卓互联需要 Android 12 及以上系统");
            return;
        }
        try {
            Intent intent = new Intent(getActivity(), MainActivity.class);
            intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
            getActivity().startActivity(intent);
            call.resolve();
        } catch (Exception t) {
            call.reject(t.getMessage() == null ? "无法打开安卓互联" : t.getMessage(), t);
        }
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        boolean connected = false;
        boolean connecting = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                SessionController.INSTANCE.ensure(getContext().getApplicationContext());
                SessionSnapshot snapshot = SessionController.INSTANCE.snapshot();
                connected = snapshot.getStreaming();
                connecting = !connected && SessionController.INSTANCE.isSessionRunning();
            } catch (Throwable ignored) {
            }
        }
        JSObject result = new JSObject();
        result.put("connected", connected);
        result.put("connecting", connecting);
        result.put("available", Build.VERSION.SDK_INT >= Build.VERSION_CODES.S);
        call.resolve(result);
    }
}