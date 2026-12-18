import hashlib
import io
import os
from pathlib import Path
import subprocess
import urllib.request
import zipfile
import platform
import json

from android_xray import prepare_geo

root = Path(__file__).resolve().parents[1]
abi = os.environ.get('SBP_ANDROID_ABI', 'arm64-v8a')
specs = {
    'arm64-v8a': ('arm64', 'aarch64-linux-android26-clang', 'arm64-v8a',
        'edcefc25b9b3195b11e18624c8269a969d6aabc39c6298a9a5ab29de15d46f3b'),
    'x86_64': ('amd64', 'x86_64-linux-android26-clang', 'amd64',
        '48c266cdb9660dade968814e2f91d84e6aff534b7c3762ca3e385fb8aa475bd8'),
}
arch, compiler, xray_arch, xray_hash = specs[abi]
output = root / 'crates/sbp-platform/android/src/main/jniLibs' / abi
output.mkdir(parents=True, exist_ok=True)
cache = root / 'artifacts/downloads'
cache.mkdir(parents=True, exist_ok=True)
notices = root / 'src-tauri/gen/android/app/src/main/assets/licenses'
notices.mkdir(parents=True, exist_ok=True)
(notices / 'SBP-App.txt').write_bytes((root / 'LICENSE').read_bytes())
for license_file in (root / 'engines/transport').glob('*LICENSE.txt'):
    (notices / license_file.name).write_bytes(license_file.read_bytes())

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
    (notices / 'Xray.txt').write_bytes(archive.read('LICENSE'))
    prepare_geo(archive, notices.parent / 'xray')
    candidates = [n for n in archive.namelist() if Path(n).name == 'xray']
    if len(candidates) != 1:
        raise RuntimeError('Unexpected Xray archive')
    binary = archive.read(candidates[0])
    target = output / 'libxray.so'
    if not target.exists() or target.read_bytes() != binary:
        target.write_bytes(binary)

env = dict(os.environ)
host = 'windows-x86_64' if platform.system() == 'Windows' else 'darwin-x86_64' if platform.system() == 'Darwin' else 'linux-x86_64'
compiler_dir = Path(env['NDK_HOME']) / 'toolchains/llvm/prebuilt' / host / 'bin'
cc = ('"' + str(compiler_dir / 'clang.exe') + '" --target=' + compiler.removesuffix('-clang')) if host == 'windows-x86_64' else str(compiler_dir / compiler)
env.update(GOOS='android', GOARCH=arch, CGO_ENABLED='1',
    CC=cc,
    CGO_LDFLAGS='-Wl,-z,max-page-size=16384')
build_id = subprocess.check_output(['go', 'version']).decode() + abi + cc + 'pie:16384'


def build_go(name, library, sources, command, digest):
    receipt = cache / f'{name}-{abi}.json'
    target = output / library
    previous = json.loads(receipt.read_text()) if receipt.exists() else {}
    if (previous.get('sources') == digest and target.exists()
            and previous.get('binary') == hashlib.sha256(target.read_bytes()).hexdigest()):
        print(f'{name}: cached')
        return
    subprocess.run(['go', 'build', '-mod=readonly', '-trimpath', '-buildmode=pie',
                    '-o', str(target), *command], cwd=sources, env=env, check=True)
    receipt.write_text(json.dumps({'sources': digest, 'binary': hashlib.sha256(target.read_bytes()).hexdigest()}))


sources = root / 'engines/transport'
fingerprint = hashlib.sha256(build_id.encode())
for source in sorted([*sources.rglob('*.go'), sources / 'go.mod', sources / 'go.sum']):
    fingerprint.update(str(source.relative_to(sources)).encode())
    fingerprint.update(source.read_bytes())
build_go('transport', 'libsbp_transport.so', sources,
         ['-ldflags=-s -w -checklinkname=0', './cmd/linker-bypass'], fingerprint.hexdigest())

# The upstream 1.14.4 Android executable uses 4 KiB PT_LOAD alignment.
# Rebuild the same CLI and feature set with the NDK's 16 KiB linker flags.
module = 'github.com/sagernet/sing-box'
version = '1.14.4'
spec = json.loads(subprocess.check_output(['go', 'mod', 'download', '-json', f'{module}@v{version}'], cwd=cache))
if spec['Sum'] != 'h1:KV6J8v1zMUu7BZA93nD9HGMmQnNC46VTuYaKEHkP+gA=':
    raise RuntimeError('Unexpected sing-box source checksum')
sources = Path(spec['Dir'])
(notices / 'sing-box.txt').write_bytes((sources / 'LICENSE').read_bytes())
tags = (sources / 'release/DEFAULT_BUILD_TAGS_OTHERS').read_text().strip()
flags = (sources / 'release/LDFLAGS').read_text().strip()
command = ['-tags', tags, f'-ldflags=-X {module}/constant.Version={version} {flags} -s -w -buildid=', './cmd/sing-box']
digest = hashlib.sha256(json.dumps([build_id, spec['Sum'], command]).encode()).hexdigest()
build_go('sing-box', 'libsing_box.so', sources, command, digest)
for binary in output.glob('*.so'):
    binary.chmod(0o755)
    print(binary.name, hashlib.sha256(binary.read_bytes()).hexdigest())
