package app.sbp.platform

import android.app.Activity
import android.content.Intent
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import app.tauri.plugin.Invoke
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.InvokeArg
import androidx.activity.result.ActivityResult
import android.net.VpnService
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import org.json.JSONArray
import org.json.JSONObject
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.content.pm.PackageManager
import android.util.Base64
import androidx.core.content.FileProvider
import java.io.File

@InvokeArg
class VpnArgs { var port: Int = 10808; var mode: String = "all"; var apps: List<String> = emptyList() }
@InvokeArg class FlagArgs { var enabled: Boolean = false }
@InvokeArg class ProtectArgs { var value: String = ""; var decrypt: Boolean = false }
@InvokeArg class UpdateArgs { var path: String = "" }

@TauriPlugin(permissions=[Permission(alias="wifiName",strings=[
    android.Manifest.permission.ACCESS_COARSE_LOCATION,android.Manifest.permission.ACCESS_FINE_LOCATION])])
class SbpPlatformPlugin(private val activity: Activity): Plugin(activity) {
    companion object {
        private var proxy = false
    }

    @Command fun applications(invoke:Invoke) {
        try {
            val manager=activity.packageManager
            val launcher=Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            val rows=manager.queryIntentActivities(launcher,0)
                .filter { it.activityInfo.packageName!=activity.packageName }
                .distinctBy { it.activityInfo.packageName }
                .map { it.activityInfo.packageName to it.loadLabel(manager).toString().take(128) }
                .sortedBy { it.second.lowercase() }
            val apps=JSONArray()
            for ((id,name) in rows) apps.put(JSONObject().put("id",id).put("name",name))
            invoke.resolve(JSObject().put("apps",apps) as JSObject)
        } catch (_:Exception) {invoke.reject("android_apps_failed")}
    }
    private fun wifiPermission() = activity.checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION)==PackageManager.PERMISSION_GRANTED
    @Command fun requestWifi(invoke: Invoke){
        if(wifiPermission()) wifiResult(invoke) else requestPermissionForAlias("wifiName",invoke,"wifiResult")
    }
    @PermissionCallback
    fun wifiResult(invoke: Invoke){
        invoke.resolve(JSObject().put("ok",wifiPermission()) as JSObject)
    }
    @Suppress("DEPRECATION")
    @Command fun networkInfo(invoke:Invoke) {
        val remember=invoke.parseArgs(FlagArgs::class.java).enabled
        val manager=activity.getSystemService(ConnectivityManager::class.java)
        val active = manager.activeNetwork
        val caps = manager.getNetworkCapabilities(active)
        val kind=when {
            caps==null -> "offline"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            else -> "other"
        }
        val reply=JSObject()
        reply.put("kind",kind)
        reply.put("network", active?.networkHandle?.toString().orEmpty())
        reply.put("direct", caps != null &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN))
        if(remember && kind=="wifi" && wifiPermission()){
            try{
                val info=activity.applicationContext.getSystemService(WifiManager::class.java).connectionInfo
                val name=info?.ssid
                if(!name.isNullOrBlank() && name!=WifiManager.UNKNOWN_SSID){
                    // Private to this installation. No SSID or BSSID in webview output or logs.
                    val prefs=activity.getSharedPreferences("sbp-network-key",0)
                    val salt=prefs.getString("salt",null)?:java.util.UUID.randomUUID().toString().also{
                        prefs.edit().putString("salt",it).apply()
                    }
                    val key=java.security.MessageDigest.getInstance("SHA-256")
                        .digest((salt+name).toByteArray(Charsets.UTF_8))
                    reply.put("key",Base64.encodeToString(key,Base64.NO_WRAP or Base64.URL_SAFE))
                }
            } catch (_:Exception) { /* location services turned off */ }
        }
        invoke.resolve(reply)
    }
    // Invoked only by an explicit paste action. Never resolve a clipboard
    // content URI or open a provider stream on behalf of an import.
    @Command fun readClipboard(invoke: Invoke) {
        try {
            val clipboard = activity.getSystemService(android.content.ClipboardManager::class.java)
            val clip = clipboard.primaryClip
            val text = if (clip != null && clip.itemCount > 0) clip.getItemAt(0).text else null
            if (text.isNullOrBlank() || text.length > 1024 * 1024) {
                invoke.reject("clipboard_unavailable")
                return
            }
            invoke.resolve(JSObject().put("text", text.toString()) as JSObject)
        } catch (_: Exception) { invoke.reject("clipboard_unavailable") }
    }
    @Command fun protectSettings(invoke: Invoke) {
        try {
            val args=invoke.parseArgs(ProtectArgs::class.java)
            val data=SettingsProtection.transform(Base64.decode(args.value,Base64.DEFAULT),args.decrypt)
            invoke.resolve(JSObject().put("value",Base64.encodeToString(data,Base64.NO_WRAP)) as JSObject)
        } catch (_: Exception) { invoke.reject("settings_protection_failed") }
    }
    @Command fun networkState(invoke: Invoke) {
        val manager=activity.getSystemService(ConnectivityManager::class.java)
        invoke.resolve(JSObject().put("metered",manager.isActiveNetworkMetered) as JSObject)
    }
    @Command fun installUpdate(invoke: Invoke) {
        try {
            val file=File(invoke.parseArgs(UpdateArgs::class.java).path).canonicalFile
            val directory=File(activity.filesDir,"updates").canonicalFile
            require(file.parentFile==directory && file.name=="verified.apk" && file.isFile)
            val manager=activity.packageManager
            val flags=if(Build.VERSION.SDK_INT>=28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
            val archive=manager.getPackageArchiveInfo(file.path,flags) ?: throw IllegalArgumentException()
            val current=manager.getPackageInfo(activity.packageName,flags)
            require(archive.packageName==activity.packageName)
            val newer=if(Build.VERSION.SDK_INT>=28) archive.longVersionCode>current.longVersionCode else archive.versionCode>current.versionCode
            require(newer)
            val oldSignatures=if(Build.VERSION.SDK_INT>=28) current.signingInfo?.apkContentsSigners else current.signatures
            val signatures=if(Build.VERSION.SDK_INT>=28) archive.signingInfo?.signingCertificateHistory else archive.signatures
            require(!oldSignatures.isNullOrEmpty() && oldSignatures.all { old -> signatures?.any { it==old }==true })
            if(!manager.canRequestPackageInstalls()) {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,Uri.parse("package:"+activity.packageName)))
                invoke.reject("android_update_install_permission_required"); return
            }
            val uri=FileProvider.getUriForFile(activity,activity.packageName+".updates",file)
            activity.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri,"application/vnd.android.package-archive").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            invoke.resolve()
        } catch (_: Exception) { invoke.reject("android_update_install_failed") }
    }
    @Command
    fun startVpn(invoke: Invoke) {
        val intent = VpnService.prepare(activity)
        if (intent != null) startActivityForResult(invoke, intent, "vpnConsent")
        else launchVpn(invoke)
    }
    @ActivityCallback
    private fun vpnConsent(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode == Activity.RESULT_OK) launchVpn(invoke)
        else invoke.reject("android_vpn_permission_denied")
    }
    private fun launchVpn(invoke: Invoke) {
        val args = invoke.parseArgs(VpnArgs::class.java)
        if (args.port !in 1024..65535) { invoke.reject("invalid_proxy_port"); return }
        SbpVpnService.started = { success -> if (success) invoke.resolve() else invoke.reject("android_vpn_start_failed") }
        try { ContextCompat.startForegroundService(activity, Intent(activity, SbpVpnService::class.java)
            .putExtra("port", args.port).putExtra("mode",args.mode)
            .putStringArrayListExtra("apps",ArrayList(args.apps))) }
        catch (_: Exception) { SbpVpnService.started = null; invoke.reject("android_vpn_start_failed") }
    }

    @Command
    fun vpnStatus(invoke: Invoke) {
        val result = JSObject()
        result.put("active", SbpVpnService.active && hev.htproxy.TProxyService.TProxyIsRunning())
        result.put("error", SbpVpnService.error)
        invoke.resolve(result)
    }
    @Command
    fun paths(invoke: Invoke) {
        val context = activity.applicationContext
        kotlin.concurrent.thread(name = "sbp-xray-assets") {
            val result = JSObject()
            result.put("engineDirectory", context.applicationInfo.nativeLibraryDir)
            // A storage error must not prevent startup or disable other engines.
            try {
                result.put("xrayAssets", XrayAssets.install(context).path)
            } catch (_: Exception) {
                // Leave the field absent. The native Xray launcher reports it.
            }
            invoke.resolve(result)
        }
    }

    @Command
    fun startBackground(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                if (!proxy) {
                    ContextCompat.startForegroundService(activity, Intent(activity, SbpNetworkService::class.java))
                    proxy = true
                }
                invoke.resolve()
            } catch (_: Exception) { invoke.reject("android_background_failed") }
        }
    }

    @Command
    fun stopBackground(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                SbpVpnService.stopActive()
                activity.stopService(Intent(activity, SbpVpnService::class.java))
                activity.stopService(Intent(activity, SbpNetworkService::class.java))
                proxy = false
                invoke.resolve()
            } catch (_: Exception) { invoke.reject("android_background_failed") }
        }
    }
}
