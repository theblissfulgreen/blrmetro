package com.blrmetro.app;

import androidx.annotation.NonNull;
import com.google.firebase.messaging.RemoteMessage;
import io.capawesome.capacitorjs.plugins.firebase.messaging.MessagingService;
import java.util.Map;

/** Receives push messages. Incoming voice calls ring like a phone call when the app is not on screen. */
public class CallMessagingService extends MessagingService {
    @Override
    public void onMessageReceived(@NonNull RemoteMessage msg) {
        super.onMessageReceived(msg); // keeps the normal notification handling of the app
        Map<String, String> d = msg.getData();
        if (d == null) return;
        String type = d.get("type");
        String cid = d.get("cid");
        if (cid == null) return;
        if ("call".equals(type)) {
            if (!MainActivity.inForeground) CallNotifier.ring(this, cid, d.get("name"));
        } else if ("callend".equals(type)) {
            CallNotifier.cancel(this, cid);
        }
    }
}
