// Discord can copy the angle brackets that suppress a link preview.
export function unwrapLink(input: string): string {
  return input.trim().replace(/^<((?:https?|sbp|vpn):\/\/[^\s<>]+)>$/i, "$1");
}

// For masking only. A raw Base64 value might also be a bundle of ordinary
// profiles. The native parser decides whether it contains a Premium account.
export function isAmneziaInput(input: string): boolean {
  const text = unwrapLink(input);
  return /^vpn:\/\/[^\s<>]+$/i.test(text) || /^[\w+/-]{64,}={0,2}$/.test(text);
}

// Shared links are also useful when pasted from a message into Portable.
// Only unwrap our exact envelope and decode once, preserving signed URLs.
export function subscriptionTarget(input: string): string {
  const text = unwrapLink(input);
  const wrapper = /^(?:sbp:\/\/import\/?\?|https:\/\/silenceremember\.github\.io\/sbp-app\/?#)url=/i;
  const wrapped = wrapper.exec(text);
  if (!wrapped) return text;
  const encoded = text.slice(wrapped[0].length);
  const fail = () => { throw new Error("invalid_import_link"); };
  if (!encoded || /[&#]/.test(encoded) || text.length > 8300) return fail();
  let url: string;
  let target: URL;
  try {
    url = decodeURIComponent(encoded.replace(/\+/g, " "));
    target = new URL(url);
  } catch {
    return fail();
  }
  if (!/^https:\/\/[^/?#]/i.test(url) || /[\s"\\\u0000-\u001f\u007f\ufffd\u202a-\u202e\u2066-\u2069]|%(?![0-9a-f]{2})/i.test(url)
      || url.slice(8).split(/[/?#]/)[0].includes("@") || !target.hostname || target.port === "0") return fail();
  return url;
}
