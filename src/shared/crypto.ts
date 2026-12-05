import { createHmac, createHash, timingSafeEqual } from "node:crypto";

export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
export const hmac = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("hex");
export function hmacOk(secret: string, data: string, sig: string | undefined) {
  if (!sig) return false;
  const a = Buffer.from(hmac(secret, data));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}
