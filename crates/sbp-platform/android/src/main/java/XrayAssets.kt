package app.sbp.platform

import android.content.Context
import android.system.Os
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest

// Xray opens geodata with ordinary file I/O. nativeLibraryDir is read-only
// and is reserved for Android's extracted executable libraries.
internal object XrayAssets {
    private var ready: File? = null

    @Synchronized
    fun install(context: Context): File {
        ready?.let { return it }
        val parent = context.noBackupFilesDir.canonicalFile
        val directory = File(parent, "xray")
        check(directory.canonicalFile == directory)
        check(directory.isDirectory || directory.mkdir())

        // The signed APK supplies the expected content of each file. Recheck
        // once per process, including after updating the app in place.
        val expected = context.assets.open("xray/checksums.json").bufferedReader().use {
            JSONObject(it.readText())
        }
        for (name in listOf("geoip.dat", "geosite.dat")) {
            val file = File(directory, name)
            check(file.canonicalFile == file)
            val checksum = expected.getString(name)
            if (file.isFile && file.inputStream().use { digest(it) } == checksum) continue

            val temp = File.createTempFile("geo", ".tmp", directory)
            try {
                val hash = context.assets.open("xray/$name").use { source ->
                    temp.outputStream().use { out -> digest(source, out) }
                }
                check(hash == checksum)
                check(temp.setReadOnly())
                Os.rename(temp.path, file.path)
            } finally {
                temp.delete()
            }
        }
        ready = directory
        return directory
    }

    private fun digest(source: InputStream, copy: OutputStream? = null): String {
        val hash = MessageDigest.getInstance("SHA-256")
        val block = ByteArray(64 * 1024)
        while (true) {
            val size = source.read(block)
            if (size < 0) break
            hash.update(block, 0, size)
            copy?.write(block, 0, size)
        }
        return hash.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
    }
}
