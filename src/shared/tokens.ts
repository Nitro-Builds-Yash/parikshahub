import { config } from "./config.js";
import { hmac } from "./crypto.js";

// Admit card QR token: candidate, card version and an HMAC. Shared by the
// allocation service (which prints it) and the results read model (which checks it).
export const cardToken = (candidateId: string, version: number) =>
  `${candidateId}.${version}.${hmac(config.qrSecret, `${candidateId}.${version}`).slice(0, 16)}`;

export function parseCardToken(token: string) {
  const [candidateId, v, sig] = token.split(".");
  const version = Number(v);
  if (!candidateId || !version || cardToken(candidateId, version) !== token) return null;
  return { candidateId, version, sig };
}

export const maskName = (name: string) => String(name).split(" ").map((w) => (w ? w[0] + "*".repeat(Math.max(0, w.length - 1)) : w)).join(" ");
