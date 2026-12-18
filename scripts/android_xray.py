"""Xray geodata is part of the pinned engine release, independent of the ABI."""
import hashlib
import json

# ARM64 and x86_64 ship identical assets. Recheck these when updating Xray.
GEO_SHA256 = {
    'geoip.dat': '283119b5c7679d3cc9a750e1b6da693ecfd42e5d5036b57f0c2d0505f76e36f4',
    'geosite.dat': 'daaae9760ab5e687845817967257a6e9883d42ac9c09f4b774a32bd5cb39b4d7',
}
RECEIPT = json.dumps(GEO_SHA256, sort_keys=True).encode('ascii')


def prepare_geo(archive, directory):
    directory.mkdir(parents=True, exist_ok=True)
    for name in (*GEO_SHA256, 'checksums.json'):
        if name == 'checksums.json':
            data = RECEIPT
        else:
            if archive.namelist().count(name) != 1:
                raise ValueError(f'Expected exactly one {name} in the Xray archive')
            data = archive.read(name)
            if hashlib.sha256(data).hexdigest() != GEO_SHA256[name]:
                raise ValueError(f'Unexpected Xray database: {name}')
        target = directory / name
        if not target.is_file() or target.read_bytes() != data:
            target.write_bytes(data)


def verify_geo(archive, prefix):
    folder = prefix + 'assets/xray/'
    files = [item.filename for item in archive.infolist()
             if not item.is_dir() and item.filename.startswith(folder)]
    if sorted(files) != sorted(folder + n for n in (*GEO_SHA256, 'checksums.json')):
        raise ValueError(f'Unexpected Xray database payload in {archive.filename}')
    if archive.read(folder + 'checksums.json') != RECEIPT:
        raise ValueError('Xray database receipt mismatch')
    for name, checksum in GEO_SHA256.items():
        with archive.open(folder + name) as f:
            if hashlib.file_digest(f, 'sha256').hexdigest() != checksum:
                raise ValueError(f'Xray database mismatch: {name}')
