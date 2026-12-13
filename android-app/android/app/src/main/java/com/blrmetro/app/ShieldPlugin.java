package com.blrmetro.app;

import android.os.Build;
import android.view.WindowManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Screen protection: lets the web app block screenshots/recordings on private screens. */
@CapacitorPlugin(name = "Shield")
public class ShieldPlugin extends Plugin {
    static volatile boolean wantSecure = false;   // web app asked for protection (older Android)
    static volatile boolean recording = false;    // screen is being recorded (Android 15+)

    static void apply(android.app.Activity a) {
        if (a == null) return;
        a.runOnUiThread(() -> {
            if (wantSecure || recording) a.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            else a.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
        });
    }

    @PluginMethod
    public void setSecure(PluginCall call) {
        wantSecure = Boolean.TRUE.equals(call.getBoolean("on", false));
        apply(getActivity());
        call.resolve();
    }

    @PluginMethod
    public void info(PluginCall call) {
        JSObject r = new JSObject();
        r.put("sdk", Build.VERSION.SDK_INT);
        r.put("detects", Build.VERSION.SDK_INT >= 34);
        r.put("recordingGuard", Build.VERSION.SDK_INT >= 35);
        r.put("recording", recording);
        call.resolve(r);
    }
}
