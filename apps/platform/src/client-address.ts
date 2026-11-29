import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import type { PlatformConfig } from "./config.ts";
import { PlatformError } from "./errors.ts";

export interface IngressTrust { peers: string[]; secret: string }

export function readIngressTrust(env: NodeJS.ProcessEnv, otherCredentials: readonly (string | null | undefined)[]): IngressTrust | undefined {
  const peersValue = env.MOMO_PLATFORM_INGRESS_PEERS;
  const secret = env.MOMO_PLATFORM_INGRESS_SECRET;
  if (!peersValue && !secret) return undefined;
  const invalid = () => new Error("Configure exact ingress peers and an independent random ingress secret together.");
  if (!peersValue || !secret || !/^[\x21-\x7e]{32,256}$/.test(secret) || secret.startsWith("replace-with") || otherCredentials.includes(secret)) throw invalid();
  const peers = [...new Set(peersValue.split(",").map(value => {
    const address = normalizeIp(value.trim());
    if (!address) throw invalid();
    return address;
  }))];
  return { peers, secret };
}

export function normalizeIp(value: string): string | null {
  if (!isIP(value) || value.includes("%")) return null;
  if (isIP(value) === 4) return value;
  const canonical = new URL(`http://[${value}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

export function hasTrustedProxyProof(incoming: IncomingMessage, config: PlatformConfig): boolean {
  const peer = normalizeIp(incoming.socket.remoteAddress ?? "") ?? "unknown";
  const suppliedSecret = incoming.headers["x-momo-proxy-secret"];
  if (!config.proxySecret || typeof suppliedSecret !== "string" || !config.trustedProxyPeers.includes(peer)) return false;
  const hash = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(suppliedSecret), hash(config.proxySecret));
}

export function clientAddress(incoming: IncomingMessage, config: PlatformConfig): string {
  const peer = normalizeIp(incoming.socket.remoteAddress ?? "") ?? "unknown";
  const ingress = ingressAddress(incoming, peer, config.ingress);
  if (ingress !== null) {
    if (hasTrustedProxyProof(incoming, config)) throw new PlatformError(400, "ambiguous_proxy_proof", "请求同时提供了两种入口凭据。");
    return ingress;
  }
  if (!hasTrustedProxyProof(incoming, config)) return peer;
  const claimed = incoming.headers["x-momo-client-ip"];
  if (claimed === undefined) return peer;
  const address = typeof claimed === "string" ? normalizeIp(claimed) : null;
  if (!address) throw new PlatformError(400, "invalid_proxy_client_ip", "可信代理提供的客户端地址无效。");
  return address;
}

function ingressAddress(incoming: IncomingMessage, peer: string, trust: IngressTrust | undefined): string | null {
  if (!trust || !trust.peers.includes(peer)) return null;
  const suppliedSecret = incoming.headers["x-momo-ingress-secret"];
  const claimed = incoming.headers["x-momo-ingress-ip"];
  if (suppliedSecret === undefined && claimed === undefined) return null;
  const invalid = () => new PlatformError(400, "invalid_ingress_proof", "入口代理凭据或客户端地址无效。");
  const count = (name: string) => incoming.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length;
  if (count("x-momo-ingress-secret") !== 1 || count("x-momo-ingress-ip") !== 1
    || typeof suppliedSecret !== "string" || suppliedSecret.length > 256 || typeof claimed !== "string" || claimed.length > 45) throw invalid();
  const hash = (value: string) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(hash(suppliedSecret), hash(trust.secret))) throw invalid();
  const address = normalizeIp(claimed);
  if (!address) throw invalid();
  return address;
}

export function assertOidcConsoleRequest(incoming: IncomingMessage, config: PlatformConfig): void {
  const consoleOrigin = config.oidc?.consoleOrigin ?? config.consoleOrigin ?? config.origin;
  const authority = new URL(consoleOrigin).host;
  const hostCount = incoming.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "host").length;
  if (hostCount > 1 || (incoming.headers.host !== authority && !(hasTrustedProxyProof(incoming, config) && incoming.headers["x-momo-console-authority"] === authority))) {
    throw new PlatformError(403, "oidc_denied", "企业登录未获授权。");
  }
  const origin = incoming.headers.origin;
  const mutation = !["GET", "HEAD", "OPTIONS"].includes(incoming.method ?? "GET");
  if ((origin !== undefined && origin !== consoleOrigin) || (mutation && origin !== consoleOrigin)) {
    throw new PlatformError(403, "oidc_denied", "企业登录未获授权。");
  }
  if (incoming.headers.authorization !== undefined) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
}
