import { z } from "zod";
import type { NewApiGatewayConfig } from "./new-api-gateway.ts";
import { normalizeIp, readIngressTrust, type IngressTrust } from "./client-address.ts";
import { readOidcConfig, type OidcConfig } from "./oidc/config.ts";
import { readRechargeReceiptConfig, type RechargeReceiptConfig } from "./recharge-read-config.ts";
import { readRuntimeProbeConfig, type RuntimeProbeConfig } from "./runtime-probe-transport.ts";
import { readRechargeCommerceConfig, readRechargeSupportConfig, type RechargeCommerceConfig } from "./recharge-config.ts";
import { readSlackTargetsConfig } from "./workspace-slack-config.ts";

export interface PlatformConfig {
  host: string;
  port: number;
  origin: string;
  consoleOrigin?: string;
  allowedOrigins: string[];
  databaseUrl: string;
  authSecret: string;
  smtpUrl: string;
  emailFrom: string;
  trustedProxyPeers: string[];
  proxySecret: string | null;
  ingress?: IngressTrust;
  gateway?: NewApiGatewayConfig;
  gatewayRelayOrigin?: string;
  runtimeKey?: Buffer;
  runtimeSnapshots?: boolean;
  oidc?: OidcConfig;
  rechargeReceipts?: RechargeReceiptConfig;
  rechargeCommerce?: RechargeCommerceConfig;
  rechargeSupport?: RechargeReceiptConfig;
  runtimeProbes?: RuntimeProbeConfig;
  slackTargets?: ReadonlyMap<string, string>;
}

export function exactOrigin(value: string): string {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.origin !== value || url.username || url.password || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) {
    throw new Error("Platform origins must be exact HTTPS origins, or loopback HTTP origins for development.");
  }
  return url.origin;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): PlatformConfig {
  const origin = exactOrigin(env.MOMO_PLATFORM_ORIGIN ?? "http://127.0.0.1:8802");
  const host = env.MOMO_PLATFORM_HOST ?? "127.0.0.1";
  const port = z.coerce.number().int().min(1).max(65535).parse(env.MOMO_PLATFORM_PORT ?? "8802");
  const authSecret = z.string().min(32).parse(env.MOMO_PLATFORM_AUTH_SECRET);
  if (authSecret.startsWith("replace-with")) throw new Error("Configure a random platform authentication secret.");
  const databaseUrl = z.string().url().parse(env.MOMO_PLATFORM_DATABASE_URL);
  if (!["postgres:", "postgresql:"].includes(new URL(databaseUrl).protocol)) throw new Error("Platform requires PostgreSQL.");
  const smtpUrl = z.string().url().parse(env.MOMO_PLATFORM_SMTP_URL);
  if (!["smtp:", "smtps:"].includes(new URL(smtpUrl).protocol)) throw new Error("Configure an SMTP transport.");
  const emailFrom = z.string().min(3).max(254).parse(env.MOMO_PLATFORM_EMAIL_FROM);
  const consoleOrigin = env.MOMO_PLATFORM_CONSOLE_ORIGIN ? exactOrigin(env.MOMO_PLATFORM_CONSOLE_ORIGIN) : undefined;
  const allowedOrigins = [...new Set([origin, ...(consoleOrigin ? [consoleOrigin] : []), ...(env.MOMO_PLATFORM_ALLOWED_ORIGINS ?? "").split(",").filter(Boolean).map(exactOrigin)])];
  const trustedProxyPeers = [...new Set((env.MOMO_PLATFORM_TRUSTED_PROXY_PEERS ?? "").split(",").map(value => value.trim()).filter(Boolean).map(value => {
    const address = normalizeIp(value);
    if (!address) throw new Error("Trusted proxy peers must be exact IP addresses.");
    return address;
  }))];
  const proxySecret = env.MOMO_PLATFORM_PROXY_SECRET ? z.string().min(32).max(256).parse(env.MOMO_PLATFORM_PROXY_SECRET) : null;
  if (Boolean(trustedProxyPeers.length) !== Boolean(proxySecret)) throw new Error("Configure trusted proxy peers and a proxy secret together.");
  const managementOrigin = env.MOMO_PLATFORM_GATEWAY_ORIGIN;
  const serviceCredential = env.MOMO_PLATFORM_GATEWAY_CREDENTIAL;
  if (Boolean(managementOrigin) !== Boolean(serviceCredential)) throw new Error("Configure the platform gateway origin and credential together.");
  let gateway: NewApiGatewayConfig | undefined;
  if (managementOrigin && serviceCredential) {
    const serviceBytes = Buffer.from(serviceCredential, "base64url");
    const valid = serviceBytes.length === 32 && serviceBytes.toString("base64url") === serviceCredential;
    serviceBytes.fill(0);
    if (!valid) throw new Error("Configure a 32-byte gateway credential encoded as unpadded base64url.");
    gateway = { origin: exactOrigin(managementOrigin), serviceCredential };
  }
  const relayOrigin = env.MOMO_PLATFORM_GATEWAY_RELAY_ORIGIN;
  const gatewayRelayOrigin = relayOrigin ? exactOrigin(relayOrigin) : undefined;
  let runtimeKey: Buffer | undefined;
  const runtimeKeyValue = env.MOMO_PLATFORM_RUNTIME_KEY;
  if (runtimeKeyValue) {
    runtimeKey = Buffer.from(runtimeKeyValue, "base64url");
    if (runtimeKey.length !== 32 || runtimeKey.toString("base64url") !== runtimeKeyValue) {
      runtimeKey.fill(0);
      throw new Error("Configure a 32-byte runtime key encoded as unpadded base64url.");
    }
    if ([authSecret, proxySecret, serviceCredential].includes(runtimeKeyValue)) {
      runtimeKey.fill(0);
      throw new Error("The runtime key must be independent of authentication, proxy and gateway credentials.");
    }
  }
  const runtimeSnapshots = env.MOMO_PLATFORM_RUNTIME_SNAPSHOTS;
  if (runtimeSnapshots !== undefined && runtimeSnapshots !== "0" && runtimeSnapshots !== "1") throw new Error("Configure runtime snapshots with 0 or 1.");
  if (runtimeSnapshots === "1" && !runtimeKey) throw new Error("Runtime snapshots require a platform runtime key.");
  const oidc = readOidcConfig(env);
  const runtimeProbes = readRuntimeProbeConfig(env);
  const rechargeReceipts = readRechargeReceiptConfig(env, {
    otherOrigins: [...allowedOrigins, gateway?.origin, gatewayRelayOrigin],
    otherCredentials: [authSecret, proxySecret, serviceCredential, runtimeKeyValue, env.MOMO_PLATFORM_OIDC_STATE_KEY,
      ...[...(oidc?.providers.values() ?? [])].map(provider => provider.clientSecret)],
  });
  const rechargeCommerce = readRechargeCommerceConfig(env, Boolean(rechargeReceipts));
  const rechargeSupport = readRechargeSupportConfig(env, rechargeReceipts, [authSecret, proxySecret, serviceCredential, runtimeKeyValue, env.MOMO_PLATFORM_OIDC_STATE_KEY,
    ...[...(oidc?.providers.values() ?? [])].map(provider => provider.clientSecret)]);
  const ingress = readIngressTrust(env, [authSecret, proxySecret, serviceCredential, runtimeKeyValue, env.MOMO_PLATFORM_OIDC_STATE_KEY,
    rechargeReceipts?.serviceCredential, rechargeSupport?.serviceCredential, ...[...(oidc?.providers.values() ?? [])].map(provider => provider.clientSecret)]);
  const slackTargets = readSlackTargetsConfig(env);
  return { host, port, origin, ...(consoleOrigin ? { consoleOrigin } : {}), allowedOrigins, databaseUrl, authSecret, smtpUrl, emailFrom, trustedProxyPeers, proxySecret, ...(ingress ? { ingress } : {}), ...(gateway ? { gateway } : {}), ...(gatewayRelayOrigin ? { gatewayRelayOrigin } : {}), ...(runtimeKey ? { runtimeKey } : {}), ...(runtimeSnapshots === "1" ? { runtimeSnapshots: true } : {}), ...(oidc ? { oidc } : {}), ...(rechargeReceipts ? { rechargeReceipts } : {}), ...(rechargeCommerce ? { rechargeCommerce } : {}), ...(rechargeSupport ? { rechargeSupport } : {}), ...(runtimeProbes ? { runtimeProbes } : {}), ...(slackTargets ? { slackTargets } : {}) };
}
