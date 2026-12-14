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

    // Incoming call action from the ringing notification (answer / open / decline)
    static volatile String callCid = null, callAct = null;
    static ShieldPlugin self = null;

    @Override
    public void load() { self = this; }

    static void pending(String act, String cid) {
        callAct = act; callCid = cid;
        ShieldPlugin p = self;
        if (p != null && p.getBridge() != null) p.getBridge().triggerWindowJSEvent("blrCallAction");
    }

    @PluginMethod
    public void pendingCall(PluginCall call) {
        JSObject r = new JSObject();
        if (callCid != null) { r.put("cid", callCid); r.put("act", callAct); }
        String dec = getContext().getSharedPreferences("blr_calls", android.content.Context.MODE_PRIVATE).getString("declined", null);
        if (dec != null) { r.put("declined", dec); getContext().getSharedPreferences("blr_calls", android.content.Context.MODE_PRIVATE).edit().remove("declined").apply(); }
        callCid = null; callAct = null;
        call.resolve(r);
    }

    // Show the app over the lock screen while a call is ringing or live
    @PluginMethod
    public void lockScreen(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        android.app.Activity a = getActivity();
        if (a != null && Build.VERSION.SDK_INT >= 27) a.runOnUiThread(() -> { a.setShowWhenLocked(on); a.setTurnScreenOn(on); });
        if (!on) CallNotifier.cancel(getContext(), null);
        call.resolve();
    }

    @PluginMethod
    public void stopRing(PluginCall call) {
        CallNotifier.cancel(getContext(), null);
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
