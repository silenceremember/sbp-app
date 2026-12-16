import json
from pathlib import Path
import re


def version_code(version):
    # Reserve 01..98 for betas and 99 for the stable release of each patch.
    match = re.fullmatch(r'(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?', version)
    if not match:
        raise ValueError(f'Unsupported Android version {version}')
    major, minor, patch = map(int, match.groups()[:3])
    build = int(match[4]) if match[4] else 99
    code = ((major * 1000 + minor) * 1000 + patch) * 100 + build
    if minor > 999 or patch > 999 or (match[4] and not 1 <= build <= 98) or code > 2_100_000_000:
        raise ValueError(f'Android version out of range {version}')
    return code


def android_version():
    config = Path(__file__).resolve().parents[1] / 'src-tauri/tauri.conf.json'
    version = json.loads(config.read_text(encoding='utf-8'))['version']
    return version, version_code(version)
