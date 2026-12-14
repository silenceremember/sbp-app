import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

// Feed signing is a local release step. The private key never goes into a package.
const root = fileURLToPath(new URL("../", import.meta.url));
const [directory, keyFile, notesFile] = process.argv.slice(2);
assert(directory && keyFile && notesFile, "Expected package directory, Ed25519 PEM file and short UTF-8 release notes");
const config = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"));
const trust = JSON.parse(readFileSync(join(root, "release/update-key.json"), "utf8"));
const key = createPrivateKey(readFileSync(resolve(keyFile)));
assert.equal(key.asymmetricKeyType, "ed25519");
const pub = createPublicKey(key);
assert.equal(pub.export({ format: "jwk" }).x, Buffer.from(trust.public_key, "base64").toString("base64url"));
const version = config.version;
assert(/^\d+\.\d+\.\d+-beta\.(0|[1-9]\d*)$/.test(version));
const notes = readFileSync(notesFile, "utf8").trim();
assert(Buffer.byteLength(notes) < 16384);
const now = Math.floor(Date.now() / 1000);
const previous = join(root, "release/latest.json");
if (existsSync(previous)) {
  const prior = JSON.parse(readFileSync(previous, "utf8"));
  const bytes = Buffer.from(prior.payload, "base64");
  assert(verify(null, bytes, pub, Buffer.from(prior.signature, "base64")));
  assert(now > JSON.parse(bytes.toString()).sequence, "Check the system clock before publishing");
}
function artifact(suffix, kind) {
  const filename = "SBP-App-" + version + "-windows-x64-" + suffix;
  const data = readFileSync(join(directory, filename));
  assert(data.length > 1024 * 1024 && data.length < 1024 ** 3);
  assert.equal(data.subarray(0, 2).toString(), kind === "nsis" ? "MZ" : "PK");
  return { filename, size: data.length, sha256: createHash("sha256").update(data).digest("hex"), kind };
}
const payload = Buffer.from(JSON.stringify({
  schema: "sbp.app.release.v1", version, sequence: now, channel: "beta",
  published_at: now, expires_at: now + 90 * 86400, notes,
  artifacts: {
    "windows-x86_64": artifact("setup.exe", "nsis"),
    "windows-x86_64-portable": artifact("portable.zip", "portable-zip"),
  },
}));
const signature = sign(null, payload, key);
assert(verify(null, payload, pub, signature));
const envelope = { key_id: trust.key_id, payload: payload.toString("base64"), signature: signature.toString("base64") };
writeFileSync(join(directory, "latest.json"), JSON.stringify(envelope) + "\n", { flag: "wx" });
console.log("Signed", version, "sequence", now);
