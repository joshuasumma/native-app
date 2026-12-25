/**
 * The recovery key as the user writes it down: 20 random bytes in Crockford's
 * base32 (no I, L, O, U) and four characters that catch typing mistakes, in
 * groups of four.
 */

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const RECOVERY_SECRET_BYTES = 20;
const SECRET_LENGTH = 32;
const CHECK_LENGTH = 4;

type Sha256 = (data: Uint8Array) => Promise<Uint8Array>;

const toBase32 = (bytes: Uint8Array, length: number) => {
  let text = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0x1fff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += ALPHABET[(buffer >> bits) & 31];
    }
  }
  return text.slice(0, length);
};

const fromBase32 = (text: string) => {
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of text) {
    buffer = ((buffer << 5) | ALPHABET.indexOf(character)) & 0x1fff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 255);
    }
  }
  return new Uint8Array(bytes);
};

export async function formatRecoveryKey(
  secret: Uint8Array,
  sha256: Sha256,
): Promise<string> {
  const check = toBase32(await sha256(secret), CHECK_LENGTH);
  const text = toBase32(secret, SECRET_LENGTH) + check;
  return text.match(/.{4}/g)!.join("-");
}

/** The secret, or null if this cannot be a recovery key (a typing mistake) */
export async function parseRecoveryKey(
  typed: string,
  sha256: Sha256,
): Promise<Uint8Array | null> {
  const text = typed
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (text.length !== SECRET_LENGTH + CHECK_LENGTH) return null;
  if ([...text].some((character) => !ALPHABET.includes(character))) return null;
  const secret = fromBase32(text.slice(0, SECRET_LENGTH));
  const check = toBase32(await sha256(secret), CHECK_LENGTH);
  return check === text.slice(SECRET_LENGTH) ? secret : null;
}
