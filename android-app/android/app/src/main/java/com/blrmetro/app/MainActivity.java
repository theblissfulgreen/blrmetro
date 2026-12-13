package com.blrmetro.app;

import android.app.Activity;
import android.os.Build;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private Activity.ScreenCaptureCallback shotCallback;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ShieldPlugin.class);
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= 34) {
            // Android 14+: tell the web app when the user takes a screenshot
            shotCallback = () -> {
                if (getBridge() != null) getBridge().triggerWindowJSEvent("blrScreenshot");
            };
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        if (Build.VERSION.SDK_INT >= 34 && shotCallback != null) {
            registerScreenCaptureCallback(getMainExecutor(), shotCallback);
        }
    }

    @Override
    public void onStop() {
        if (Build.VERSION.SDK_INT >= 34 && shotCallback != null) {
            unregisterScreenCaptureCallback(shotCallback);
        }
        super.onStop();
    }
}
