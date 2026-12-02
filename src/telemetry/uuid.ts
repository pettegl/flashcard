// FR-24: UUID v4 per payload (CR§6.4). `crypto.randomUUID` is newer than the targets (NFR-07), so it has a fallback.
export type UuidCrypto = Pick<Crypto, 'getRandomValues'> & { randomUUID?: () => string };

export function uuidv4(source: UuidCrypto = crypto): string {
  if (typeof source.randomUUID === 'function') return source.randomUUID();
  const b = source.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0'));
  return `${h.slice(0, 4).join('')}-${h[4]}${h[5]}-${h[6]}${h[7]}-${h[8]}${h[9]}-${h.slice(10).join('')}`;
}
