package net.pulseroute.client;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.VpnService;
import java.io.File;

public final class BootReceiver extends BroadcastReceiver {
    static boolean enabled(Context context) {
        return context.getSharedPreferences("vpn-state", Context.MODE_PRIVATE)
            .getBoolean("startOnBoot", false);
    }

    static boolean ready(Context context) {
        if (!enabled(context) || !new File(context.getFilesDir(), "profiles/profiles.json").isFile()) return false;
        if (TunnelOptions.load(context).proxyOnly && !AppProtection.configured(context)) return true;
        return context.getSharedPreferences(MainActivity.class.getSimpleName(), Context.MODE_PRIVATE)
            .getBoolean("vpnDisclosure1", false) && VpnService.prepare(context) == null;
    }

    @Override public void onReceive(Context context, Intent intent) {
        if (!Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction()) || !ready(context)) return;
        try {
            context.startForegroundService(new Intent(context, TunnelService.class).setAction(Intent.ACTION_BOOT_COMPLETED));
        } catch (IllegalStateException | SecurityException restricted) {
            android.util.Log.w("RouteConnection", "Android restricted VPN startup at boot", restricted);
        }
    }
}
