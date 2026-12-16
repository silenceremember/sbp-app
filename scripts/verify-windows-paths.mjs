import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";

const paths = [homedir(), process.env.CARGO_HOME, resolve(import.meta.dirname, "..")]
  .filter(Boolean)
  .map((path) => resolve(path))
  .flatMap((path) => [path, path.replaceAll("\\", "/")])
  .flatMap((path) => ["utf8", "utf16le"].map((encoding) => Buffer.from(path, encoding)));

const files = process.argv.slice(2);
if (!files.length) throw new Error("Missing Windows binaries");
for (const path of files) {
  const contents = readFileSync(path);
  if (paths.some((prefix) => contents.includes(prefix))) {
    throw new Error(`${basename(path)} contains a local build path. Rebuild with scripts/local.ps1 installer.`);
  }
}
