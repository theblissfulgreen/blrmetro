package com.blrmetro.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;

/** Shows a ringing, phone-style incoming call notification (works on the lock screen). */
public class CallNotifier {
    static final String CHANNEL = "blr_calls";
    static final int ID = 7701;
    static String current = null;

    static void channel(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(CHANNEL) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Incoming calls", NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("Voice calls from your Metro Buddies");
        Uri tone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
        ch.setSound(tone, new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
        ch.enableVibration(true);
        ch.setVibrationPattern(new long[]{0, 800, 600, 800, 600, 800});
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        ch.setBypassDnd(false);
        nm.createNotificationChannel(ch);
    }

    static PendingIntent open(Context c, String cid, String act, int req) {
        Intent i = new Intent(c, MainActivity.class);
        i.setAction("blr.call." + act);
        i.putExtra("blr_call_cid", cid);
        i.putExtra("blr_call_act", act);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(c, req, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static void ring(Context c, String cid, String name) {
        try {
            channel(c);
            String who = (name == null || name.isEmpty()) ? "Your Metro Buddy" : name;
            current = cid;
            PendingIntent full = open(c, cid, "open", 1);
            PendingIntent answer = open(c, cid, "answer", 2);
            Intent di = new Intent(c, CallDeclineReceiver.class);
            di.putExtra("blr_call_cid", cid);
            PendingIntent decline = PendingIntent.getBroadcast(c, 3, di, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            NotificationCompat.Builder b = new NotificationCompat.Builder(c, CHANNEL)
                    .setSmallIcon(R.drawable.ic_stat_notify)
                    .setColor(0xFF8E2C90)
                    .setContentTitle(who)
                    .setContentText("Incoming BLR Metro voice call")
                    .setCategory(NotificationCompat.CATEGORY_CALL)
                    .setPriority(NotificationCompat.PRIORITY_MAX)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setOngoing(true)
                    .setAutoCancel(true)
                    .setTimeoutAfter(60000)
                    .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE))
                    .setContentIntent(full)
                    .setFullScreenIntent(full, true);
            try {
                Person p = new Person.Builder().setName(who).setImportant(true).build();
                b.setStyle(NotificationCompat.CallStyle.forIncomingCall(p, decline, answer));
            } catch (Throwable t) {
                b.addAction(0, "Decline", decline).addAction(0, "Answer", answer);
            }
            Notification n = b.build();
            n.flags |= Notification.FLAG_INSISTENT; // keep ringing until answered, declined or 60 s pass
            NotificationManagerCompat.from(c).notify(ID, n);
        } catch (SecurityException e) {
            // notifications switched off for the app
        }
    }

    static void cancel(Context c, String cid) {
        if (cid != null && current != null && !cid.equals(current)) return;
        current = null;
        NotificationManagerCompat.from(c).cancel(ID);
    }
}
