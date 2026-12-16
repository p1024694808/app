package com.buick.lacrosse3d;

import android.content.Intent;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import io.github.shaonialife.carptocar.SessionController;
import io.github.shaonialife.carptocar.sheet.BuickCarSheetActivity;

/**
 * 别克Car · 安卓互联：只负责打开内置的 CarPToCarL 底部操作面板和查询连接状态。
 */
@CapacitorPlugin(name = "AndroidInterconnect")
public class AndroidInterconnectPlugin extends Plugin {

    @PluginMethod
    public void openBuickCar(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            call.reject("别克Car 需要 Android 12 及以上系统");
            return;
        }
        try {
            Intent intent = new Intent(getActivity(), BuickCarSheetActivity.class);
            intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
            getActivity().startActivity(intent);
            call.resolve();
        } catch (Exception t) {
            call.reject(t.getMessage() == null ? "无法打开别克Car" : t.getMessage(), t);
        }
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        boolean connected = false;
        try {
            SessionController.INSTANCE.ensure(getContext().getApplicationContext());
            connected = SessionController.INSTANCE.isStreaming();
        } catch (Throwable ignored) {
        }
        JSObject result = new JSObject();
        result.put("connected", connected);
        result.put("available", Build.VERSION.SDK_INT >= Build.VERSION_CODES.S);
        call.resolve(result);
    }
}