// HYPERCAR_INTEGRATION
package com.buick.lacrosse3d;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "AndroidInterconnect")
public class AndroidInterconnectPlugin extends Plugin {
    private Intent projectionIntent() {
        return new Intent().setClassName(getContext().getPackageName(), "io.github.hypercar.ui.MainActivity");
    }

    @PluginMethod
    public void availability(PluginCall call) {
        Intent intent = projectionIntent();
        PackageManager packages = getContext().getPackageManager();
        call.resolve(new JSObject().put("available", intent.resolveActivity(packages) != null));
    }

    @PluginMethod
    public void open(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            try {
                getActivity().startActivity(projectionIntent());
                call.resolve();
            } catch (ActivityNotFoundException | SecurityException error) {
                call.reject("Android projection is unavailable", error);
            }
        });
    }
}
