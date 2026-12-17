import { isAmneziaInput, unwrapLink } from "./subscriptionLink";

// Amnezia's QDataStream writes a big-endian magic, count, zero-based
// index and length-prefixed QByteArray. There is no series identifier.
const magic = 1984;
const headerBytes = 8;
const chunkBytes = 850;
const maxEncodedLength = Math.ceil((headerBytes + chunkBytes) / 3) * 4;
export const maxQrParts = 255;
export type QrProgress = { received: number; total: number; next: number };
export class QrError extends Error {}
const damaged = "Часть QR-кода повреждена. Отсканируйте код заново.";
const conflict = "Найдены разные QR-коды. Начните заново с одного кода.";

function frame(text: string) {
  // Avoid decoding arbitrary, potentially large profile links as frame data.
  if (!/^B8[A-D]/.test(text)) return null;
  if (text.length > maxEncodedLength || !/^[\w-]+={0,2}$/.test(text)) throw new QrError(damaged);
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  } catch {
    throw new QrError(damaged);
  }
  const length = bytes.length - headerBytes;
  const view = new DataView(bytes.buffer);
  const total = bytes[2], index = bytes[3];
  if (length <= 0 || length > chunkBytes || view.getUint16(0) !== magic ||
    !total || index >= total || view.getUint32(4) !== length ||
    (index !== total - 1 && length !== chunkBytes)) throw new QrError(damaged);
  return { total, index, payload: bytes.subarray(headerBytes) };
}

function link(bytes: Uint8Array): string {
  // Premium exports the Base64URL text without vpn://. Other Amnezia
  // exports can contain Qt-compressed bytes or JSON. Let Rust validate
  // and decompress the completed value, never display the decoded data.
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const text = binary.trim();
  let value: string;
  if (bytes[0] === 0 || text.startsWith("{")) value = btoa(binary);
  else {
    value = text.replace(/^vpn:\/\//i, "");
    if (!/^[\w+/-]+={0,2}$/.test(value)) throw new QrError(damaged);
  }
  return "vpn://" + value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export class AmneziaQr {
  private readonly parts = new Map<number, Uint8Array>();
  private total = 0;

  reset() {
    for (const bytes of this.parts.values()) bytes.fill(0);
    this.parts.clear();
    this.total = 0;
  }

  read(values: string[]): { text: string } | QrProgress {
    try {
      const codes = [...new Set(values.map(value => value.trim()).filter(Boolean))];
      if (!codes.length) throw new QrError(damaged);
      const plain: string[] = [];
      for (const code of codes) {
        const part = frame(code);
        if (!part) {
          plain.push(code);
          continue;
        }
        if (this.total && this.total !== part.total) throw new QrError(conflict);
        this.total = part.total;
        const old = this.parts.get(part.index);
        if (old && (old.length !== part.payload.length || old.some((b, i) => b !== part.payload[i]))) {
          throw new QrError(conflict);
        }
        if (!old) this.parts.set(part.index, part.payload);
      }
      if (plain.length) {
        if (this.total || (plain.length > 1 && plain.some(isAmneziaInput)) ||
          plain.some(code => /^\s*<?vpn:\/\//im.test(code) && !isAmneziaInput(code))) throw new QrError(conflict);
        return { text: plain.map(unwrapLink).join("\n") };
      }
      if (this.parts.size < this.total) {
        let next = 0;
        while (this.parts.has(next)) next++;
        return { received: this.parts.size, total: this.total, next: next + 1 };
      }
      const last = this.total - 1;
      const joined = new Uint8Array(last * chunkBytes + this.parts.get(last)!.length);
      try {
        for (const [index, bytes] of this.parts) joined.set(bytes, index * chunkBytes);
        return { text: link(joined) };
      } finally {
        joined.fill(0);
        this.reset();
      }
    } catch (error) {
      this.reset();
      throw error;
    }
  }
}
