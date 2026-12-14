package com.blrmetro.app;

import android.app.Activity;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import com.getcapacitor.BridgeActivity;
import java.util.function.Consumer;

public class MainActivity extends BridgeActivity {
    private Activity.ScreenCaptureCallback shotCallback;
    private Consumer<Integer> recCallback;
    static volatile boolean inForeground = false;

    private void callIntent(Intent i) {
        if (i == null) return;
        String cid = i.getStringExtra("blr_call_cid");
        if (cid == null) return;
        String act = i.getStringExtra("blr_call_act");
        i.removeExtra("blr_call_cid");
        CallNotifier.cancel(this, null);
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true); }
        ShieldPlugin.pending(act == null ? "open" : act, cid);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        callIntent(intent);
    }

    @Override
    public void onResume() { super.onResume(); inForeground = true; }

    @Override
    public void onPause() { inForeground = false; super.onPause(); }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ShieldPlugin.class);
        super.onCreate(savedInstanceState);
        callIntent(getIntent());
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
