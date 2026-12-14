package com.blrmetro.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** "Decline" on the ringing notification: stop ringing; the app tells the caller the next time it runs. */
public class CallDeclineReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        String cid = i.getStringExtra("blr_call_cid");
        CallNotifier.cancel(c, null);
        if (cid != null) {
            c.getSharedPreferences("blr_calls", Context.MODE_PRIVATE).edit().putString("declined", cid).apply();
            ShieldPlugin.pending("decline", cid);
        }
    }
}
