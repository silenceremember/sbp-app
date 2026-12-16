from pathlib import Path
import xml.etree.ElementTree as ET
from android_version import android_version

root = Path(__file__).resolve().parents[1]
app = root / 'src-tauri/gen/android/app'
manifest = app / 'src/main/AndroidManifest.xml'
android = '{http://schemas.android.com/apk/res/android}'
ET.register_namespace('android', android[1:-1])
tree = ET.parse(manifest)
application = tree.getroot().find('application')
application.set(android + 'extractNativeLibs', 'true')
application.set(android + 'allowBackup', 'false')
tree.write(manifest, encoding='utf-8', xml_declaration=True)
gradle = app / 'build.gradle.kts'
text = gradle.read_text().replace('compileSdk = 37', 'compileSdk = 36').replace('targetSdk = 37', 'targetSdk = 36')
text = text.replace('android { packaging { jniLibs { useLegacyPackaging = true } } }', '')
# Native executables must be extracted to nativeLibraryDir, including APKs
# generated from an AAB. Preserve signed-off engine bytes through packaging.
packaging = '''android {
    // Keep JNI/plugin names intact and avoid R8's peak memory on small hosts.
    if (project.hasProperty("sbpLocalRelease")) {
        buildTypes.getByName("release") {
            optimization { enable = false }
        }
    }
    packaging {
        jniLibs {
            useLegacyPackaging = true
            keepDebugSymbols.addAll(listOf("**/libsbp_transport.so", "**/libsing_box.so", "**/libxray.so", "**/libhev-socks5-tunnel.so", "**/libbyedpi.so"))
        }
    }
}
androidComponents {
    onVariants { variant ->
        variant.packaging.jniLibs.useLegacyPackagingFromBundle.set(true)
    }
}'''
begin = '// BEGIN SBP native packaging'
end = '// END SBP native packaging'
section = f'{begin}\n{packaging}\n{end}'
if begin in text:
    start = text.index(begin)
    stop = text.index(end, start) + len(end)
    text = text[:start] + section + text[stop:]
else:
    text = text.rstrip() + '\n\n' + section + '\n'
gradle.write_text(text)

# The direct Gradle build bypasses the Tauri CLI's version refresh.
version, code = android_version()
(app / 'tauri.properties').write_text(
    f'tauri.android.versionName={version}\ntauri.android.versionCode={code}\n', encoding='ascii')

# Tauri loads the platform plugin and its commands by their names via JNI.
(app / 'proguard-sbp.pro').write_text(
    '-keep class app.sbp.platform.** { *; }\n'
    '-keep class app.sbp.client.** { *; }\n'
    '-keep class hev.htproxy.TProxyService { *; }\n', encoding='ascii')
print(f'Android {version} (versionCode {code})')
