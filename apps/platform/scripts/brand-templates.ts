import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { exactOrigin } from "../src/config.ts";
import { operatorUuid } from "../src/operator-pagination.ts";

const scopes = ["brand-template.create", "brand-template.revise", "brand-template.archive", "brand-template.apply"] as const;
const inputSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("create"), body: z.unknown() }),
  z.strictObject({ operation: z.enum(["revise", "archive", "apply"]), targetId: operatorUuid, body: z.unknown() }),
  z.strictObject({ operation: z.literal("receipt"), requestId: operatorUuid, scope: z.enum(scopes) }),
]);
const receiptSchema = z.strictObject({
  requestId: operatorUuid, scope: z.enum(scopes), templateId: operatorUuid,
  templateRevision: z.number().int().min(1).max(2_147_483_647), workspaceId: operatorUuid.nullable(),
  settingsRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  outcome: z.enum(["created", "revised", "archived", "already_archived", "desired_saved", "unchanged"]),
});

async function privateText(path: string, limit: number): Promise<string> {
  if (!isAbsolute(path) || !process.getuid || constants.O_NOFOLLOW === undefined) throw new Error("invalid_file");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || ![0o400, 0o600].includes(info.mode & 0o7777) || info.size > limit) throw new Error("invalid_file");
    const bytes = Buffer.alloc(limit + 1); let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error("invalid_file");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  } finally { await file.close(); }
}

async function run() {
  const { values, tokens } = parseArgs({ tokens: true, options: { origin: { type: "string" }, input: { type: "string" }, "token-file": { type: "string" } } });
  if (tokens.length !== 3 || !values.origin || !values.input || !values["token-file"]) throw new Error("invalid_arguments");
  const origin = exactOrigin(values.origin);
  if (values.origin !== origin || (!origin.startsWith("https:") && !["127.0.0.1", "[::1]", "localhost"].includes(new URL(origin).hostname))) throw new Error("invalid_origin");
  const token = (await privateText(values["token-file"], 8192)).trim();
  if (!token || /\s|[\p{Cc}]/u.test(token)) throw new Error("invalid_token_file");
  const input = inputSchema.parse(JSON.parse(await privateText(values.input, 540_672)));
  const prefix = "/api/platform/v1/operations";
  const path = input.operation === "receipt" ? `/brand-template-operations/${input.requestId}?scope=${input.scope}`
    : input.operation === "create" ? "/brand-templates"
    : input.operation === "revise" ? `/brand-templates/${input.targetId}/revisions`
    : input.operation === "archive" ? `/brand-templates/${input.targetId}/archive`
    : `/workspaces/${input.targetId}/brand-template-applications`;
  const response = await fetch(origin + prefix + path, { method: input.operation === "receipt" ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...("body" in input ? { body: JSON.stringify(input.body) } : {}) });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("unconfirmed_response");
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 16_384) throw new Error("unconfirmed_response");
      chunks.push(value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  if (!response.ok) throw new Error(`http_${response.status}`);
  const result = receiptSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
  const requestId = "body" in input && input.body && typeof input.body === "object" && "requestId" in input.body ? input.body.requestId
    : input.operation === "receipt" ? input.requestId : undefined;
  const expectedScope = input.operation === "receipt" ? input.scope : `brand-template.${input.operation}`;
  if (result.requestId !== requestId || result.scope !== expectedScope ||
    (input.operation === "apply" && result.workspaceId !== input.targetId) ||
    ((input.operation === "revise" || input.operation === "archive") && result.templateId !== input.targetId)) throw new Error("unconfirmed_response");
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

try { await run(); }
catch (error) {
  const reason = error instanceof Error && /^http_[1-5][0-9]{2}$/u.test(error.message) ? ` (${error.message})` : "";
  process.stderr.write(`Brand template request unconfirmed${reason}. Check the origin and private input/token files; recover the same request receipt before retrying.\n`);
  process.exitCode = 1;
}
