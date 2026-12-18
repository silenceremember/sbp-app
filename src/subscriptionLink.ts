// Discord can copy the angle brackets that suppress a link preview.
export function unwrapLink(input: string): string {
  return input.trim().replace(/^<((?:https?|sbp|vpn|happ):\/\/[^\s<>]+)>$/i, "$1");
}

export function isSubscriptionLink(input: string): boolean {
  return /^(?:https?|sbp|happ):\/\/[^\s<>]+$/i.test(unwrapLink(input));
}

// For masking only. A raw Base64 value might also be a bundle of ordinary
// profiles. The native parser decides whether it contains a Premium account.
export function isAmneziaInput(input: string): boolean {
  const text = unwrapLink(input);
  return /^vpn:\/\/[^\s<>]+$/i.test(text) || /^[\w+/-]{64,}={0,2}$/.test(text);
}

const happAdd = /^happ:\/\/add\//i;
const shortcut = /^(?:sbp:\/\/import\/?\?|https:\/\/silenceremember\.github\.io\/sbp-app\/?#)url=/i;

// Only decode the outer envelope. Signed URLs may contain literal "+" and
// percent escapes in both the path and query.
export function subscriptionTarget(input: string): string {
  const text = unwrapLink(input);
  if (/^happ:\/\/(?:add\/)?crypt/i.test(text)) throw new Error("unsupported_happ_subscription");
  const happ = happAdd.exec(text);
  const wrapped = happ || shortcut.exec(text);
  const fail = (): never => { throw new Error("invalid_import_link"); };
  if (!wrapped) return /^happ:\/\//i.test(text) ? fail() : text;
  const encoded = text.slice(wrapped[0].length);
  if (!encoded || (!happ && /[&#]/.test(encoded)) || text.length > 8300) return fail();
  let url: string;
  let target: URL;
  try {
    url = happ && /^https:\/\//i.test(encoded)
      ? encoded
      : decodeURIComponent(happ ? encoded : encoded.replace(/\+/g, " "));
    target = new URL(url);
  } catch {
    return fail();
  }
  if (!/^https:\/\/[^/?#]/i.test(url) || /[\s"\\\u0000-\u001f\u007f\ufffd\u202a-\u202e\u2066-\u2069]|%(?![0-9a-f]{2})/i.test(url)
      || url.slice(8).split(/[/?#]/)[0].includes("@") || !target.hostname || target.port === "0") return fail();
  return url;
}

// Undefined keeps the external provider switch off the SBP and Amnezia paths.
export function happDefault(input: string, previous = false): boolean | undefined {
  if (!isSubscriptionLink(input)) return;
  try {
    const target = new URL(subscriptionTarget(input));
    if (target.protocol !== "https:" || target.pathname.endsWith("/manifest.json")) return;
    return previous || happAdd.test(unwrapLink(input));
  } catch {
    // Defer errors until submit so a partly typed URL isn't reported as invalid.
    return;
  }
}

// An untouched new HTTPS link allows format detection. A deliberate choice
// or an existing subscription's mode must survive retries and replacements.
export function happRequest(
  suggested: boolean | undefined,
  override: boolean | undefined,
  replacing: boolean,
): boolean | undefined {
  if (suggested === undefined) return;
  if (override !== undefined) return override;
  return replacing || suggested ? suggested : undefined;
}
