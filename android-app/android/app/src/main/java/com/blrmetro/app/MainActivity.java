package com.blrmetro.app;

import android.app.Activity;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import com.getcapacitor.BridgeActivity;
import java.util.function.Consumer;

public class MainActivity extends BridgeActivity {
    private Activity.ScreenCaptureCallback shotCallback;
    private Consumer<Integer> recCallback;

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
        if (Build.VERSION.SDK_INT >= 35) {
            // Android 15+: while the screen is being recorded, the app shows black in the recording
            recCallback = state -> {
                ShieldPlugin.recording = (state == WindowManager.SCREEN_RECORDING_STATE_VISIBLE);
                ShieldPlugin.apply(this);
                if (getBridge() != null) getBridge().triggerWindowJSEvent(ShieldPlugin.recording ? "blrRecordingOn" : "blrRecordingOff");
            };
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        if (Build.VERSION.SDK_INT >= 34 && shotCallback != null) {
            registerScreenCaptureCallback(getMainExecutor(), shotCallback);
        }
        if (Build.VERSION.SDK_INT >= 35 && recCallback != null) {
            int initial = getWindowManager().addScreenRecordingCallback(getMainExecutor(), recCallback);
            recCallback.accept(initial);
        }
    }

    @Override
    public void onStop() {
        if (Build.VERSION.SDK_INT >= 34 && shotCallback != null) {
            unregisterScreenCaptureCallback(shotCallback);
        }
        if (Build.VERSION.SDK_INT >= 35 && recCallback != null) {
            getWindowManager().removeScreenRecordingCallback(recCallback);
        }
        super.onStop();
    }
}
