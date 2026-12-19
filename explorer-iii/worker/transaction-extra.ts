export function transactionExtra(raw: unknown): { publicKey: string; paymentId: string } {
  const result = { publicKey: "", paymentId: "" };
  if (!Array.isArray(raw) || raw.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) return result;
  const bytes: number[] = raw;
  let cursor = 0;
  const hex = (start: number, length: number) => bytes.slice(start, start + length)
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const length = () => {
    let value = 0;
    let scale = 1;
    for (let count = 0; count < 8 && cursor < bytes.length; count++) {
      const byte = bytes[cursor++];
      value += (byte & 0x7f) * scale;
      if (!Number.isSafeInteger(value)) return null;
      if ((byte & 0x80) === 0) return value;
      scale *= 128;
    }
    return null;
  };

  while (cursor < bytes.length) {
    const tag = bytes[cursor++];
    if (tag === 0x00) break;
    if (tag === 0x01) {
      if (bytes.length - cursor < 32) break;
      if (!result.publicKey) result.publicKey = hex(cursor, 32);
      cursor += 32;
      continue;
    }
    if (tag !== 0x02 && tag !== 0x03 && tag !== 0x04 && tag !== 0xde) break;
    const size = length();
    if (size == null) break;
    if (tag === 0x04) {
      if (size > Math.floor((bytes.length - cursor) / 32)) break;
      cursor += size * 32;
      continue;
    }
    if (size > bytes.length - cursor || (tag === 0x02 && size > 255)) break;
    if (tag === 0x02 && size === 9 && bytes[cursor] === 0x01 && !result.paymentId) {
      result.paymentId = hex(cursor + 1, 8);
    }
    cursor += size;
  }
  return result;
}
