import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { exactOrigin } from "../config.ts";

const providerLimit = 64;
const fileLimit = 32 * 1024;
const providerAuthority = /^https?:\/\/[^/@?#]+(?=[/?#]|$)/u;

const providerRecord = z.strictObject({
  id: z.uuid().transform(value => value.toLowerCase()),
  organizationId: z.uuid().transform(value => value.toLowerCase()),
  label: z.string().min(1).max(128),
  issuer: z.string().min(1).max(2048),
  clientId: z.string().min(1).max(512),
  clientSecret: z.string().min(1).max(2048),
  signingAlg: z.enum(["RS256", "ES256"]),
  endpointOrigins: z.array(z.string().min(1).max(300)).max(64),
});

export type OidcProvider = Readonly<Omit<z.infer<typeof providerRecord>, "endpointOrigins"> & { endpointOrigins: readonly string[] }>;

export interface OidcConfig {
  consoleOrigin: string;
  stateKey: Buffer;
  providers: ReadonlyMap<string, OidcProvider>;
}

export function providerUrl(value: string, loopbackOrigin?: string): URL {
  const url = new URL(value);
  if (!providerAuthority.test(value) || url.username || url.password || /[^\x21-\x7E]|\\/u.test(value)) {
    throw new Error("Invalid OIDC provider URL.");
  }
  if (url.origin === loopbackOrigin) return url;
  const hostname = url.hostname;
  if (url.protocol !== "https:" || !hostname.includes(".") || isIP(hostname) || hostname.endsWith(".localhost") || hostname.endsWith(".") ||
    !hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) {
    throw new Error("Invalid OIDC provider URL.");
  }
  return url;
}

export function providerIssuerUrl(value: string, loopbackOrigin?: string): URL {
  const url = providerUrl(value, loopbackOrigin);
  const path = value.replace(providerAuthority, "");
  if (/[?#]/u.test(value) || path.length > 1024 ||
    decodeURIComponent(path).split(/[/\\]/u).some(segment => segment.toLowerCase() === ".well-known")) {
    throw new Error("Invalid OIDC issuer.");
  }
  return url;
}

export function parseOidcProviders(value: unknown): ReadonlyMap<string, OidcProvider> {
  try {
    const records = z.array(providerRecord).max(providerLimit).parse(value);
    const ids = new Set<string>();
    const providers = new Map<string, OidcProvider>();
    for (const record of records) {
      if (ids.has(record.id) || providers.has(record.organizationId) || !record.label.trim()) throw new Error();
      providerIssuerUrl(record.issuer);
      for (const origin of record.endpointOrigins) {
        if (providerUrl(origin).origin !== origin) throw new Error();
      }
      ids.add(record.id);
      providers.set(record.organizationId, Object.freeze({ ...record, endpointOrigins: Object.freeze(record.endpointOrigins) }));
    }
    return providers;
  } catch {
    throw new Error("Invalid platform OIDC provider configuration.");
  }
}

function readProviders(file: string) {
  try {
    if (!isAbsolute(file)) throw new Error();
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o7177) !== 0 || stat.size > fileLimit) throw new Error();
      const bytes = Buffer.alloc(fileLimit + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = readSync(fd, bytes, length, bytes.length - length, null);
        if (read === 0) break;
        length += read;
      }
      if (length > fileLimit) throw new Error();
      return parseOidcProviders(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error("Invalid platform OIDC provider configuration.");
  }
}

export function readOidcConfig(env: NodeJS.ProcessEnv): OidcConfig | undefined {
  const file = env.MOMO_PLATFORM_OIDC_PROVIDERS_FILE;
  const key = env.MOMO_PLATFORM_OIDC_STATE_KEY;
  if (file === undefined && key === undefined) return undefined;
  if (!file || !key) throw new Error("Configure the platform OIDC providers file and state key together.");

  const origin = exactOrigin(env.MOMO_PLATFORM_ORIGIN ?? "http://127.0.0.1:8802");
  const consoleOrigin = env.MOMO_PLATFORM_CONSOLE_ORIGIN ? exactOrigin(env.MOMO_PLATFORM_CONSOLE_ORIGIN) : origin;
  if (consoleOrigin.startsWith("https:") !== origin.startsWith("https:")) {
    throw new Error("The platform OIDC console origin must match the platform cookie security.");
  }

  if (!/^[A-Za-z0-9_-]{43}$/u.test(key)) throw new Error("Configure a 32-byte platform OIDC state key encoded as unpadded base64url.");
  const stateKey = Buffer.from(key, "base64url");
  if (stateKey.length !== 32 || stateKey.toString("base64url") !== key) {
    throw new Error("Configure a 32-byte platform OIDC state key encoded as unpadded base64url.");
  }
  if ([env.MOMO_PLATFORM_AUTH_SECRET, env.MOMO_PLATFORM_PROXY_SECRET, env.MOMO_PLATFORM_GATEWAY_CREDENTIAL, env.MOMO_PLATFORM_RUNTIME_KEY].includes(key)) {
    throw new Error("The platform OIDC state key must be independent of other credentials.");
  }
  const providers = readProviders(file);
  if ([...providers.values()].some(provider => provider.clientSecret === key)) {
    throw new Error("The platform OIDC state key must be independent of other credentials.");
  }
  return { consoleOrigin, stateKey, providers };
}
