import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface RuntimeSecretContext {
  version: 1;
  purpose: string;
  subjectId: string;
  keyId: string;
  operationId: string;
  expiresAt: number;
}

function associatedData({ version, purpose, subjectId, keyId, operationId, expiresAt }: RuntimeSecretContext): Buffer {
  const fields = [purpose, subjectId, keyId, operationId];
  if (version !== 1 || fields.some(value => typeof value !== "string" || !value.length) || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    throw new Error("Invalid runtime secret context.");
  }
  return Buffer.from(JSON.stringify(["momo.runtime.secret", version, ...fields, expiresAt]));
}

export function sealRuntimeSecret(key: Uint8Array, context: RuntimeSecretContext, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(associatedData(context));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function openRuntimeSecret(key: Uint8Array, context: RuntimeSecretContext, sealed: string): string {
  const payload = Buffer.from(sealed, "base64url");
  if (payload.length < 28 || payload.toString("base64url") !== sealed) throw new Error("Invalid runtime secret envelope.");
  const decipher = createDecipheriv("aes-256-gcm", key, payload.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(payload.subarray(12, 28));
  decipher.setAAD(associatedData(context));
  return Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString("utf8");
}
