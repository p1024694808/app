package com.buick.lacrosse3d;

import android.graphics.Bitmap;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // HYPERCAR_INTEGRATION
        registerPlugin(AndroidInterconnectPlugin.class);
        registerPlugin(MapNavigationPlugin.class);
        registerPlugin(VehicleWidgetPlugin.class);
        // DIGITAL_KEY_INTEGRATION
        registerPlugin(DigitalKeyPlugin.class);
        super.onCreate(savedInstanceState);
        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            webView.setBackgroundColor(Color.rgb(8, 10, 15));
            webView.getSettings().setMediaPlaybackRequiresUserGesture(false);
            webView.setWebChromeClient(new BridgeWebChromeClient(getBridge()) {
                @Override
                public Bitmap getDefaultVideoPoster() {
                    Bitmap poster = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
                    poster.eraseColor(Color.rgb(8, 10, 15));
                    return poster;
                }
            });
        }
        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, true);
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS);
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.setStatusBarColor(Color.rgb(11, 13, 18));
        WindowCompat.getInsetsController(window, window.getDecorView()).setAppearanceLightStatusBars(false);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            private boolean awaitingPage;
            @Override
            public void handleOnBackPressed() {
                if (getBridge() == null || getBridge().getWebView() == null) {
                    return;
                }
                if (awaitingPage) return;
                awaitingPage = true;
                getBridge().getWebView().evaluateJavascript(
                    "(() => {const e=new CustomEvent('buick:android-back',{cancelable:true,detail:{root:false}});" +
                    "return window.dispatchEvent(e) && e.detail.root===true && document.documentElement.dataset.activeTab==='home';})()",
                    root -> {
                        awaitingPage = false;
                        if ("true".equals(root) && !isFinishing() && !isDestroyed()) delegateSystemBack();
                    }
                );
            }

            private void delegateSystemBack() {
                setEnabled(false);
                try {
                    getOnBackPressedDispatcher().onBackPressed();
                } finally {
                    setEnabled(true);
                }
            }
        });
    }
}
