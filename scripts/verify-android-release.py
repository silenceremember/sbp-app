"""Verify the ARM64 release payload before copying it into artifacts/release."""
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

from android_version import android_version
from android_xray import verify_geo

ROOT = Path(__file__).resolve().parents[1]
ENGINES = ROOT / 'crates/sbp-platform/android/src/main/jniLibs/arm64-v8a'
EXECUTABLES = {'libsbp_transport.so', 'libxray.so', 'libsing_box.so', 'libbyedpi.so'}
REQUIRED = EXECUTABLES | {'libsbp_app.so', 'libhev-socks5-tunnel.so'}
SYSTEM = {'libandroid.so', 'libc.so', 'libdl.so', 'liblog.so', 'libm.so', 'libz.so'}


def report(*command):
    return subprocess.check_output(command, encoding='utf-8', errors='replace')


def verify_manifest(apk):
    version, code = android_version()
    aapt = Path(os.environ['ANDROID_HOME']) / 'build-tools/36.0.0/aapt.exe'
    badging = report(aapt, 'dump', 'badging', apk)
    if 'application-debuggable' in badging:
        raise ValueError('Debug APK in release build')
    for token in (f"package: name='app.sbp.client' versionCode='{code}' versionName='{version}'",
                  "sdkVersion:'26'", "targetSdkVersion:'36'", "native-code: 'arm64-v8a'"):
        if token not in badging:
            raise ValueError(f'APK missing {token}')
    manifest = report(aapt, 'dump', 'xmltree', apk, 'AndroidManifest.xml')
    for name in ('SbpNetworkService', 'SbpVpnService'):
        if f'app.sbp.platform.{name}' not in manifest:
            raise ValueError(f'Missing Android service {name}')
    for attr, value in [('extractNativeLibs', '0xffffffff'), ('allowBackup', '0x0'), ('usesCleartextTraffic', '0x0')]:
        if not any(f'android:{attr}(' in line and line.rstrip().endswith(value)
                   for line in manifest.splitlines()):
            raise ValueError(f'Unexpected Android manifest attribute {attr}')
    print(badging.splitlines()[0])


def verify_elf(path):
    readelf = Path(os.environ['NDK_HOME']) / 'toolchains/llvm/prebuilt/windows-x86_64/bin/llvm-readelf.exe'
    data = report(readelf, '-W', '-h', '-l', '-d', path)
    if not re.search(r'Machine:\s+AArch64', data) or not re.search(r'Type:\s+DYN', data):
        raise ValueError(f'Expected an AArch64 shared library or PIE in {path.name}')
    if path.name in EXECUTABLES and '/system/bin/linker64' not in data:
        raise ValueError(f'Expected Android executable in {path.name}')
    loads = [line.split() for line in data.splitlines() if line.strip().startswith('LOAD ')]
    if not loads or any(int(row[-1], 16) < 16384 or (int(row[2], 16) - int(row[1], 16)) % 16384 for row in loads):
        raise ValueError(f'{path.name} has incompatible ELF LOAD alignment')
    needed = set(re.findall(r'\(NEEDED\).*?\[(.*?)\]', data))
    missing = needed - SYSTEM - REQUIRED
    if missing:
        raise ValueError(f'Unresolved native dependencies of {path.name}: {sorted(missing)}')
    print(f'{path.name}: {len(loads)} LOAD segments aligned for 16 KiB, dependencies {sorted(needed)}')


def digest(stream):
    h = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        h.update(chunk)
    return h.digest()


def verify_payload(apk, bundle):
    expected = {f'lib/arm64-v8a/{name}' for name in REQUIRED}
    with tempfile.TemporaryDirectory() as work, zipfile.ZipFile(apk) as install, zipfile.ZipFile(bundle) as upload:
        for archive, prefix in [(install, ''), (upload, 'base/')]:
            verify_geo(archive, prefix)
            libs = [entry for entry in archive.namelist() if entry.endswith('.so')]
            if sorted(libs) != sorted(prefix + item for item in expected):
                raise ValueError(f'Unexpected native payload in {archive.filename}: {libs}')
        for entry in sorted(expected):
            path = Path(work) / Path(entry).name
            with install.open(entry) as source, path.open('wb') as out:
                shutil.copyfileobj(source, out)
            verify_elf(path)
            with path.open('rb') as binary, upload.open('base/' + entry) as packaged:
                checksum = digest(binary)
                if checksum != digest(packaged):
                    raise ValueError(f'{entry} differs between APK and AAB')
            if path.name != 'libsbp_app.so':
                with (ENGINES / path.name).open('rb') as original:
                    if checksum != digest(original):
                        raise ValueError(f'Packaged engine differs from prepared {path.name}')


if __name__ == '__main__':
    apk, bundle = map(Path, sys.argv[1:])
    verify_manifest(apk)
    verify_payload(apk, bundle)
