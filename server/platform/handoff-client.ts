import { HOSTED_CONTRACT_ERROR, hostedContractCompatible } from "../hosted-contract.ts";

export interface HostedIdentity {
  email: string;
  role: "admin" | "member";
  grant: string;
}
export interface AccessFailure {
  status: 401 | 403 | 503;
  error: string;
}
export type HandoffResult = { identity: HostedIdentity } | { failure: AccessFailure };

export const WORKSPACE_SIGN_IN_UNAVAILABLE = "Workspace sign-in is unavailable.";
export const WORKSPACE_SIGN_IN_REQUIRED = "Sign in through the workspace portal.";
const MAX_REPLY_BYTES = 16 * 1024;
const DEADLINE_MS = 5_000;
const SECRET = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export function isHandoffSecret(value: unknown): value is string {
  return typeof value === "string" && SECRET.test(value);
}

function identity(value: unknown): HostedIdentity | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.email !== "string" || record.email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record.email) ||
      (record.role !== "admin" && record.role !== "member") || !isHandoffSecret(record.grant)) return null;
  return { email: record.email, role: record.role, grant: record.grant };
}

async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_REPLY_BYTES)) throw new Error("Invalid handoff response size");
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) throw new Error("Invalid handoff response type");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing handoff response");
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REPLY_BYTES) throw new Error("Handoff response too large");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { signal.removeEventListener("abort", cancel); cancel(); }
}

export function createHandoffClient(options: { origin: string; workspaceId: string; fetchImpl?: typeof fetch }): {
  consume(code: string, verifier: string): Promise<HandoffResult>;
  check(grant: string): Promise<HandoffResult>;
} {
  const origin = new URL(options.origin);
  if (origin.protocol !== "https:" || origin.origin !== options.origin) throw new Error("A fixed HTTPS platform origin is required");
  const fetchImpl = options.fetchImpl ?? fetch;
  async function exchange(path: "/api/handoff/consume" | "/api/handoff/check", fields: Record<string, string>): Promise<HandoffResult> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("Handoff deadline exceeded")); }, DEADLINE_MS);
    });
    try {
      const operation = (async (): Promise<HandoffResult> => {
        const response = await fetchImpl(new URL(path, origin), {
          method: "POST", redirect: "error", credentials: "omit", signal: controller.signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ contractVersion: 1, workspace: options.workspaceId, ...fields }),
        });
        if (response.status === 409) return { failure: { status: 503, error: HOSTED_CONTRACT_ERROR } };
        const denied = response.status === 401 || response.status === 403;
        if (!response.ok && !denied) return { failure: { status: 503, error: WORKSPACE_SIGN_IN_UNAVAILABLE } };
        const reply = await boundedJson(response, controller.signal);
        if (!reply || typeof reply !== "object" || !hostedContractCompatible((reply as Record<string, unknown>).contractVersion)) {
          return { failure: { status: 503, error: HOSTED_CONTRACT_ERROR } };
        }
        if (response.status === 401 || response.status === 403) return { failure: { status: response.status, error: WORKSPACE_SIGN_IN_REQUIRED } };
        const parsed = identity(reply);
        return parsed ? { identity: parsed } : { failure: { status: 503, error: HOSTED_CONTRACT_ERROR } };
      })();
      return await Promise.race([operation, timedOut]);
    } catch {
      return { failure: { status: 503, error: WORKSPACE_SIGN_IN_UNAVAILABLE } };
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  }
  return {
    consume: (code, verifier) => exchange("/api/handoff/consume", { code, verifier }),
    check: grant => exchange("/api/handoff/check", { grant }),
  };
}
