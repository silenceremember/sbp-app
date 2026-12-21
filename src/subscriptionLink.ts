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
export function subscriptionRequest(input: string): { url: string; happ?: true } {
  const text = unwrapLink(input);
  if (/^happ:\/\/(?:add\/)?crypt/i.test(text)) throw new Error("unsupported_happ_subscription");
  const happ = happAdd.exec(text);
  const wrapped = happ || shortcut.exec(text);
  const fail = (): never => { throw new Error("invalid_import_link"); };
  if (!wrapped) return /^happ:\/\//i.test(text) ? fail() : { url: text };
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
  // Only explicit Happ links select the format. The native importer negotiates
  // ordinary HTTPS feeds and handles SBP manifests separately.
  return happ && !target.pathname.endsWith("/manifest.json") ? { url, happ: true } : { url };
}

export function subscriptionTarget(input: string): string {
  return subscriptionRequest(input).url;
}
