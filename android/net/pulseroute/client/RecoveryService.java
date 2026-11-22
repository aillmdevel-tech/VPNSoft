package net.pulseroute.client;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Binder;
import android.os.Bundle;
import android.os.IBinder;
import android.os.RemoteException;
import java.util.concurrent.atomic.AtomicBoolean;

/** Bound only while a user-requested connection is active. Runs in a separate app process. */
public final class RecoveryService extends Service {
    private IBinder owner;
    private final AtomicBoolean notified = new AtomicBoolean();
    private final IBinder.DeathRecipient onDeath = this::requestRecovery;

    static Intent watch(Context context, IBinder token) {
        Bundle args = new Bundle();
        args.putBinder("owner", token);
        return new Intent(context, RecoveryService.class).putExtras(args);
    }

    @Override public IBinder onBind(Intent intent) {
        owner = intent.getExtras().getBinder("owner");
        notified.set(false);
        try { owner.linkToDeath(onDeath, 0); }
        catch (RemoteException alreadyDead) { requestRecovery(); }
        return new Binder();
    }

    private void requestRecovery() {
        if (!notified.compareAndSet(false, true)) return;
        try {
            ConnectionRecovery.schedule(this);
        } catch (IllegalStateException | SecurityException restricted) {
            android.util.Log.w("RouteConnection", "System restricted VPN recovery", restricted);
        }
    }

    @Override public boolean onUnbind(Intent intent) {
        if (owner != null) {
            if (!owner.isBinderAlive()) requestRecovery();
            else owner.unlinkToDeath(onDeath, 0);
            owner = null;
        }
        return false;
    }
}
