import hashlib
import io
import os
from pathlib import Path
import subprocess
import tarfile
import urllib.request
import zipfile
import platform
import json

root = Path(__file__).resolve().parents[1]
abi = os.environ.get('SBP_ANDROID_ABI', 'arm64-v8a')
specs = {
    'arm64-v8a': ('arm64', 'aarch64-linux-android26-clang', 'arm64-v8a',
        'edcefc25b9b3195b11e18624c8269a969d6aabc39c6298a9a5ab29de15d46f3b',
        'fb3a6c5197f4044f82c8fd75e01ce14c28b6abdd4c3df84bb987d41a962a320f'),
    'x86_64': ('amd64', 'x86_64-linux-android26-clang', 'amd64',
        '48c266cdb9660dade968814e2f91d84e6aff534b7c3762ca3e385fb8aa475bd8',
        'e72a8eead1ace9ce84a4ed07dfbf364e87562b736463fc00967b845cf9b3b8ac'),
}
arch, compiler, xray_arch, xray_hash, singbox_hash = specs[abi]
output = root / 'crates/sbp-platform/android/src/main/jniLibs' / abi
output.mkdir(parents=True, exist_ok=True)
cache = root / 'artifacts/downloads'
cache.mkdir(parents=True, exist_ok=True)

def fetch(url, expected):
    target = cache / url.rsplit('/', 1)[-1]
    if not target.exists():
        with urllib.request.urlopen(url, timeout=90) as response:
            target.write_bytes(response.read())
    data = target.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise RuntimeError('Engine checksum failed')
    return data

hev = fetch('https://github.com/heiher/hev-socks5-tunnel/releases/download/2.20.0/hev-socks5-tunnel.aar', 'ae8a2e96b80b4eccccd037805a4bb4a278090c89dbcae8bc6fcb7634e9a255b9')
with zipfile.ZipFile(io.BytesIO(hev)) as archive:
    binary = archive.read(f'jni/{abi}/libhev-socks5-tunnel.so')
    target = output / 'libhev-socks5-tunnel.so'
    if not target.exists() or target.read_bytes() != binary:
        target.write_bytes(binary)

xray = fetch(f'https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-android-{xray_arch}.zip', xray_hash)
with zipfile.ZipFile(io.BytesIO(xray)) as archive:
    candidates = [n for n in archive.namelist() if Path(n).name == 'xray']
    if len(candidates) != 1:
        raise RuntimeError('Unexpected Xray archive')
    binary = archive.read(candidates[0])
    target = output / 'libxray.so'
    if not target.exists() or target.read_bytes() != binary:
        target.write_bytes(binary)

singbox = fetch(f'https://github.com/SagerNet/sing-box/releases/download/v1.14.4/sing-box-1.14.4-android-{arch}.tar.gz', singbox_hash)
with tarfile.open(fileobj=io.BytesIO(singbox)) as archive:
    candidates = [m for m in archive.getmembers() if m.isfile() and Path(m.name).name == 'sing-box']
    if len(candidates) != 1:
        raise RuntimeError('Unexpected sing-box archive')
    binary = archive.extractfile(candidates[0]).read()
    target = output / 'libsing_box.so'
    if not target.exists() or target.read_bytes() != binary:
        target.write_bytes(binary)

env = dict(os.environ)
host = 'windows-x86_64' if platform.system() == 'Windows' else 'darwin-x86_64' if platform.system() == 'Darwin' else 'linux-x86_64'
compiler_dir = Path(env['NDK_HOME']) / 'toolchains/llvm/prebuilt' / host / 'bin'
cc = ('"' + str(compiler_dir / 'clang.exe') + '" --target=' + compiler.removesuffix('-clang')) if host == 'windows-x86_64' else str(compiler_dir / compiler)
env.update(GOOS='android', GOARCH=arch, CGO_ENABLED='1',
    CC=cc,
    CGO_LDFLAGS='-Wl,-z,max-page-size=16384')
sources = root / 'engines/transport'
fingerprint = hashlib.sha256()
fingerprint.update((subprocess.check_output(['go', 'version']).decode() + abi + cc + 'pie:16384').encode())
for source in sorted([*sources.rglob('*.go'), sources / 'go.mod', sources / 'go.sum']):
    fingerprint.update(str(source.relative_to(sources)).encode())
    fingerprint.update(source.read_bytes())
receipt = cache / ('transport-' + abi + '.json')
target = output / 'libsbp_transport.so'
previous = json.loads(receipt.read_text()) if receipt.exists() else {}
if previous.get('sources') != fingerprint.hexdigest() or not target.exists() or previous.get('binary') != hashlib.sha256(target.read_bytes()).hexdigest():
    subprocess.run(['go', 'build', '-mod=readonly', '-trimpath', '-buildmode=pie',
        '-ldflags=-s -w -checklinkname=0', '-o', str(target), './cmd/linker-bypass'],
        cwd=sources, env=env, check=True)
    receipt.write_text(json.dumps({'sources': fingerprint.hexdigest(), 'binary': hashlib.sha256(target.read_bytes()).hexdigest()}))
else:
    print('AWG/Whitelist Bypass transport: cached')
for binary in output.glob('*.so'):
    binary.chmod(0o755)
    print(binary.name, hashlib.sha256(binary.read_bytes()).hexdigest())
