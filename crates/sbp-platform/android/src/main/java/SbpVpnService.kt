package app.sbp.platform

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import androidx.core.app.NotificationCompat
import hev.htproxy.TProxyService
import java.io.File

class SbpVpnService: VpnService() {
    companion object {
        @Volatile var active = false
        @Volatile var error: String? = null
        var started: ((Boolean) -> Unit)? = null
        private var instance: SbpVpnService? = null
        // A bound VpnService can outlive stopService(); close the descriptor explicitly.
        fun stopActive() { instance?.shutdown() }
    }
    private var tunnel: ParcelFileDescriptor? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel("sbp-vpn", "SBP VPN", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 0, packageManager.getLaunchIntentForPackage(packageName), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = NotificationCompat.Builder(this, "sbp-vpn").setSmallIcon(applicationInfo.icon).setContentTitle("SBP App")
            .setContentText("VPN для устройства").setContentIntent(open).setOngoing(true).setSilent(true).build()
        if (Build.VERSION.SDK_INT >= 34) startForeground(1002, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(1002, notification)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            stopTunnel()
            val port = intent?.getIntExtra("port", 0) ?: 0
            require(port in 1024..65535)
            check(prepare(this) == null)
            val builder = Builder().setSession("SBP App").setMtu(1280)
                .addAddress("172.29.255.1", 30).addAddress("fdfe:5350::1", 126)
                .addRoute("0.0.0.0", 0).addRoute("::", 0)
                .addDnsServer("1.1.1.1").addDnsServer("2606:4700:4700::1111")
            val apps = intent?.getStringArrayListExtra("apps").orEmpty().distinct().filter { it != packageName }
            val mode = intent?.getStringExtra("mode") ?: "all"
            // Android forbids mixing allow and deny lists. Never silently turn
            // an empty selection into an all-device tunnel.
            if (mode == "include") {
                require(apps.isNotEmpty())
                apps.forEach { builder.addAllowedApplication(it) }
            } else {
                require(mode == "exclude" || mode == "all")
                builder.addDisallowedApplication(packageName)
                if (mode == "exclude") apps.forEach { builder.addDisallowedApplication(it) }
            }
            val fd = builder.establish() ?: throw IllegalStateException("VPN establishment failed")
            tunnel = fd
            val configuration = File(filesDir, "vpn-tunnel.yml")
            configuration.writeText("""
                tunnel:
                  mtu: 1280
                  ipv4: 172.29.255.1
                  ipv6: 'fdfe:5350::1'
                socks5:
                  address: 127.0.0.1
                  port: $port
                  udp: 'udp'
                misc:
                  log-level: error
                  max-session-count: 1024
            """.trimIndent())
            check(TProxyService.TProxyStartService(configuration.absolutePath, fd.fd))
            active = true
            error = null
            started?.invoke(true)
            started = null
        } catch (_: Exception) {
            error = "android_vpn_start_failed"
            started?.invoke(false)
            started = null
            stopTunnel()
            stopSelf()
        }
        return START_NOT_STICKY
    }
    private fun stopTunnel() {
        if (tunnel != null) TProxyService.TProxyStopService()
        tunnel?.close()
        tunnel = null
        active = false
    }
    private fun shutdown() {
        stopTunnel()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }
    override fun onRevoke() { shutdown(); super.onRevoke() }
    override fun onDestroy() {
        stopTunnel()
        if (instance === this) instance = null
        super.onDestroy()
    }
}
