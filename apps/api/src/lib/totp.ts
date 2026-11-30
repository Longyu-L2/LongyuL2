/**
 * Time-based one-time codes (RFC 6238, the codes of Google Authenticator and similar apps): six digits
 * from HMAC-SHA1 of the 30-second step, with one step of slack either side for clock drift.
 */
import { createHmac, randomBytes } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const STEP_SECONDS = 30n;

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of clean) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) throw new Error("not base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** A new secret for an authenticator app: 20 random bytes, as base32. */
export const newTotpSecret = (): string => base32Encode(randomBytes(20));

/** The code for one 30-second step. */
export function totpAt(secret: Buffer, step: bigint, digits = 6): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(step);
  const mac = createHmac("sha1", secret).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const n = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(n % 10 ** digits).padStart(digits, "0");
}

/**
 * The step a code belongs to, if it is right for the current step or one either side; null otherwise.
 * The caller refuses a step it has already accepted, so a code works once.
 */
export function totpStep(secret: Buffer, code: string, nowSeconds: bigint): bigint | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = nowSeconds / STEP_SECONDS;
  for (const step of [now, now - 1n, now + 1n]) {
    if (step >= 0n && totpAt(secret, step) === code) return step;
  }
  return null;
}

/** The address an authenticator app reads from a QR code or a link. */
export const totpUri = (issuer: string, account: string, secret: string): string =>
  `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
