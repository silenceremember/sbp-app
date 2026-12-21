// Make an offline Android update feed. Never overwrite the Windows feed.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import assert from 'node:assert/strict';
const [dir,file]=process.argv.slice(2);
assert(dir && file, 'Usage: node scripts/sign-android-feed.mjs RELEASE_DIR PRIVATE_KEY_PEM');
const {version}=JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json',import.meta.url)));
assert(/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(version));
const filename='SBP-App-'+version+'-android-arm64.apk';
const apk=readFileSync(join(dir,filename));
assert(apk.length>0 && apk.length<1024**3 && apk.subarray(0,2).toString()==='PK');
const key=createPrivateKey(readFileSync(file));
const trust=JSON.parse(readFileSync(new URL('../release/update-key.json',import.meta.url)));
const pub=createPublicKey(key);
assert.equal(key.asymmetricKeyType,'ed25519');
assert.equal(pub.export({format:'der',type:'spki'}).subarray(-32).toString('base64'),trust.public_key,'Unexpected signing key');
const now=Math.floor(Date.now()/1000);
const previous=new URL('../release/android.json',import.meta.url);
if (existsSync(previous)) {
    const envelope=JSON.parse(readFileSync(previous));
    const data=Buffer.from(envelope.payload,'base64');
    assert(verify(null,data,pub,Buffer.from(envelope.signature,'base64')));
    assert(now>JSON.parse(data.toString()).sequence,'Check system time');
}
const payload=Buffer.from(JSON.stringify({
    schema:'sbp.app.release.v1',version,channel:version.includes('-beta.')?'beta':'stable',
    sequence:now,published_at:now,expires_at:now+90*86400,
    notes:'Вернули имена и адреса серверов. Формат Happ определяется автоматически. Журнал сохраняет причины отключений при обновлении подписки.',
    artifacts:{'android-aarch64':{kind:'apk',filename,size:apk.length,sha256:createHash('sha256').update(apk).digest('hex')}}
}));
const signature=sign(null,payload,key);
assert(verify(null,payload,pub,signature));
writeFileSync(join(dir,'android.json'),JSON.stringify({
    key_id:trust.key_id,payload:payload.toString('base64'),signature:signature.toString('base64')
})+'\n');
console.log('Verified Android update manifest',version,'sequence',now);
