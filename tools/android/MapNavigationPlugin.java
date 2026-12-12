package com.buick.lacrosse3d;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.location.Address;
import android.location.Geocoder;
import android.net.Uri;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.util.List;
import java.util.Locale;

@CapacitorPlugin(name = "MapNavigation")
public class MapNavigationPlugin extends Plugin {
    @PluginMethod
    public void reverseGeocode(PluginCall call) {
        Double lat = call.getDouble("lat");
        Double lon = call.getDouble("lon");
        if (lat == null || lon == null || !Double.isFinite(lat) || !Double.isFinite(lon)
            || Math.abs(lat) > 90 || Math.abs(lon) > 180 || !Geocoder.isPresent()) {
            call.resolve(new JSObject().put("address", ""));
            return;
        }
        Geocoder geocoder = new Geocoder(getContext(), Locale.SIMPLIFIED_CHINESE);
        if (Build.VERSION.SDK_INT >= 33) {
            geocoder.getFromLocation(lat, lon, 1, new Geocoder.GeocodeListener() {
                @Override
                public void onGeocode(List<Address> addresses) {
                    resolveAddress(call, addresses);
                }

                @Override
                public void onError(String error) {
                    call.resolve(new JSObject().put("address", ""));
                }
            });
        } else {
            getBridge().execute(() -> {
                try {
                    resolveAddress(call, geocoder.getFromLocation(lat, lon, 1));
                } catch (IOException | IllegalArgumentException ex) {
                    call.resolve(new JSObject().put("address", ""));
                }
            });
        }
    }

    private void resolveAddress(PluginCall call, List<Address> addresses) {
        if (addresses == null || addresses.isEmpty()) {
            call.resolve(new JSObject().put("address", ""));
            return;
        }
        Address place = addresses.get(0);
        String city = place.getLocality() != null ? place.getLocality() : place.getSubAdminArea();
        call.resolve(new JSObject()
            .put("address", place.getAddressLine(0))
            .put("province", place.getAdminArea())
            .put("city", city));
    }

    @PluginMethod
    public void open(PluginCall call) {
        String raw = call.getString("url", "");
        Uri url = Uri.parse(raw);
        boolean amap = "androidamap".equals(url.getScheme()) && "navi".equals(url.getHost());
        boolean web = "https".equals(url.getScheme())
            && ("uri.amap.com".equals(url.getHost()) || "maps.apple.com".equals(url.getHost()));
        if (!amap && !web) {
            call.resolve(new JSObject().put("opened", false));
            return;
        }

        Intent intent = new Intent(Intent.ACTION_VIEW, url);
        if (amap) intent.setPackage("com.autonavi.minimap");
        getActivity().runOnUiThread(() -> {
            try {
                getActivity().startActivity(intent);
                call.resolve(new JSObject().put("opened", true));
            } catch (ActivityNotFoundException | SecurityException ex) {
                call.resolve(new JSObject().put("opened", false));
            }
        });
    }
}

