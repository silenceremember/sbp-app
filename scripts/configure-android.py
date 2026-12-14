from pathlib import Path
import xml.etree.ElementTree as ET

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
packaging = 'android { packaging { jniLibs { useLegacyPackaging = true } } }'
if packaging not in text:
    text += '\n' + packaging + '\n'
gradle.write_text(text)
