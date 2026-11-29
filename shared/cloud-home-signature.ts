import { createHash, createHmac } from "node:crypto";

/** Cloud v1 signs the exact method, raw target and body bytes; this wire format also serves legacy Cloud homes. */
export function cloudRequestSignature(secret: string, timestamp: string, nonce: string, method: string, target: string, body: Uint8Array | string): string {
  const bodyHash = createHash("sha256").update(body).digest("base64url");
  return createHmac("sha256", secret).update(`v1\n${timestamp}\n${nonce}\n${method}\n${target}\n${bodyHash}`).digest("base64url");
}
