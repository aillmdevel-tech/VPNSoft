package net.pulseroute.client;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;

final class ConnectionRecovery {
    private static volatile boolean armed;
    private static boolean installed;

    static synchronized void monitor(Context context, boolean active) {
        armed = active;
        if (!active || installed) return;
        Context app = context.getApplicationContext();
        Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        if (previous == null) return;
        Thread.setDefaultUncaughtExceptionHandler((thread, error) -> {
            try {
                if (armed) schedule(app);
            } finally {
                previous.uncaughtException(thread, error);
            }
        });
        installed = true;
    }

    static void schedule(Context context) {
        Intent recovery = new Intent(context, TunnelService.class).setAction(TunnelService.RECOVER);
        PendingIntent request = PendingIntent.getForegroundService(context, 1, recovery,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        // Let Android finish cleaning up the crashed service before delivering the request.
        context.getSystemService(AlarmManager.class).setAndAllowWhileIdle(
            AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + 4000, request);
    }
}
