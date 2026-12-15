// The static links work without JavaScript, GitHub API access or Web Crypto.
// Only a newer, signed SBP release can replace them.
(() => {
  if (!document.getElementById("subscription").hidden || location.hash.startsWith("#url=") || location.hash === "#share") return;
  const project = "https://github.com/silenceremember/sbp-app/releases";
  const feed = "https://raw.githubusercontent.com/silenceremember/sbp-app/master/release/latest.json";
  const version = document.getElementById("version");
  const decode = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  const targets = [
    ["setup", "windows-x86_64", "nsis", "setup.exe"],
    ["portable", "windows-x86_64-portable", "portable-zip", "portable.zip"],
  ];

  function numbers(value) {
    const parts = /^(\d{1,8})\.(\d{1,8})\.(\d{1,8})(?:-beta\.(\d{1,8}))?$/.exec(value);
    if (!parts) throw new Error("Invalid version");
    return parts.slice(1).map((part) => part == null ? Infinity : Number(part));
  }

  async function refresh() {
    const res = await fetch(feed, {
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return;
    const text = await res.text();
    if (text.length > 131072) return;
    const envelope = JSON.parse(text);
    if (envelope.key_id !== "sbp-app-2026") return;
    const key = await crypto.subtle.importKey("raw",
      decode("Feh79zLlfOxoIjo0/REN7AkwnZ3AsARvbT6Y3iNq4CU="), "Ed25519", false, ["verify"]);
    const bytes = decode(envelope.payload);
    if (!await crypto.subtle.verify("Ed25519", key, decode(envelope.signature), bytes)) return;
    const release = JSON.parse(new TextDecoder().decode(bytes));
    const now = Date.now() / 1000;
    if (release.schema !== "sbp.app.release.v1" || typeof release.version !== "string" ||
        release.channel !== (release.version.includes("-beta.") ? "beta" : "stable") ||
        !(release.published_at <= now + 300 && release.expires_at > now)) return;
    const from = numbers(version.textContent);
    const to = numbers(release.version);
    const changed = to.findIndex((part, i) => part !== from[i]);
    if (changed === -1 || to[changed] < from[changed]) return;

    // Build both paths locally. The manifest never supplies an origin or URL.
    const links = targets.map(([id, platform, kind, suffix]) => {
      const file = "SBP-App-" + release.version + "-windows-x64-" + suffix;
      const artifact = release.artifacts[platform];
      if (artifact.kind !== kind || artifact.filename !== file) throw new Error("Unexpected package");
      return [document.getElementById(id), project + "/download/v" + release.version + "/" + file];
    });
    for (const [anchor, href] of links) anchor.href = href;
    version.textContent = release.version;
    version.href = project + "/tag/v" + release.version;
  }
  refresh().catch(() => { /* Keep the pinned release if verification fails. */ });
})();
