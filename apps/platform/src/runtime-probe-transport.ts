import type { LookupAddress } from "node:dns";
import { lookup as resolve } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { consoleProbeCsvLimit, consoleProbeJsonLimit, consoleProbePath, type ProbeInput } from "../../../packages/platform-contracts/src/workspace-console-probe.ts";
import { PlatformError } from "./errors.ts";

export interface RuntimeProbeConfig { hostnameSuffix: string; ports: readonly number[] }
export type RuntimeProbeTransport = (origin: string, input: ProbeInput, signal: AbortSignal) => Promise<Response>;
const unavailable = () => new PlatformError(503, "runtime_usage_unavailable", "工作区当前无法提供此读取，请稍后重试。");

export function readRuntimeProbeConfig(env: NodeJS.ProcessEnv): RuntimeProbeConfig | undefined {
  const suffix = env.MOMO_PLATFORM_RUNTIME_PROBE_SUFFIX, ports = env.MOMO_PLATFORM_RUNTIME_PROBE_PORTS;
  if (suffix === undefined && ports === undefined) return undefined;
  if (!suffix || suffix.length > 253 || !suffix.includes(".") || isIP(suffix) ||
    !suffix.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part))) throw new Error("Configure a dedicated runtime hostname suffix.");
  const allowedPorts = (ports ?? "443").split(",").map(value => /^\d{1,5}$/u.test(value) && String(Number(value)) === value ? Number(value) : 0);
  if (allowedPorts.length > 8 || allowedPorts.some(value => value < 1 || value > 65535) || new Set(allowedPorts).size !== allowedPorts.length) throw new Error("Configure exact runtime HTTPS ports.");
  return { hostnameSuffix: suffix, ports: allowedPorts };
}

export function runtimeProbeDestination(config: RuntimeProbeConfig, origin: string): URL {
  const target = URL.parse(origin);
  if (!target || target.origin !== origin || target.protocol !== "https:" || target.username || target.password || isIP(target.hostname) ||
      !target.hostname.endsWith(`.${config.hostnameSuffix}`) || !config.ports.includes(Number(target.port || "443"))) throw unavailable();
  return target;
}

const excluded = new BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) excluded.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) excluded.addSubnet(address, prefix, "ipv6");
const globalIpv6 = new BlockList(); globalIpv6.addSubnet("2000::", 3, "ipv6");
export function isPublicProbeAddress(address: string): boolean {
  return isIP(address) === 4 ? !excluded.check(address, "ipv4") : isIP(address) === 6 && globalIpv6.check(address, "ipv6") && !excluded.check(address, "ipv6");
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(unavailable());
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(unavailable()); };
    signal.addEventListener("abort", abort, { once: true });
    pending.then(value => { signal.removeEventListener("abort", abort); resolve(value); }, error => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

export function createRuntimeProbeTransport(config: RuntimeProbeConfig, dependencies: {
  lookup?: (hostname: string) => Promise<LookupAddress[]>; request?: typeof request;
} = {}): RuntimeProbeTransport {
  const lookup = dependencies.lookup ?? (hostname => resolve(hostname, { all: true, verbatim: true }));
  const send = dependencies.request ?? request;
  return async (origin, input, signal) => {
    try {
      const target = runtimeProbeDestination(config, origin);
      const addresses = await abortable(lookup(target.hostname), signal);
      signal.throwIfAborted();
      if (!addresses.length || addresses.length > 16 || addresses.some(entry => !isPublicProbeAddress(entry.address) || entry.family !== isIP(entry.address))) throw unavailable();
      const selected = addresses[0]!;
      const pin: LookupFunction = (_host, options, callback) => options.all ? callback(null, [selected]) : callback(null, selected.address, selected.family);
      return await new Promise<Response>((resolve, reject) => {
        const body = JSON.stringify(input);
        const outgoing = send(new URL(consoleProbePath, target), { method: "POST", agent: false, lookup: pin, family: selected.family,
          servername: target.hostname, rejectUnauthorized: true, signal, maxHeaderSize: 8192,
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), accept: "application/json, text/csv" } }, response => {
          const type = response.headers["content-type"] ?? "";
          const limit = type === "text/csv; charset=utf-8" ? consoleProbeCsvLimit : consoleProbeJsonLimit;
          const declared = response.headers["content-length"];
          if (!response.statusCode || response.statusCode !== 200 && (response.statusCode < 400 || response.statusCode > 599) ||
              declared !== undefined && (!/^\d+$/u.test(declared) || Number(declared) > limit)) {
            response.destroy(); reject(unavailable()); return;
          }
          let size = 0; const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > limit) { response.destroy(); reject(unavailable()); return; }
            chunks.push(chunk);
          });
          response.once("error", () => reject(unavailable()));
          response.once("end", () => {
            if (signal.aborted || !response.complete || declared !== undefined && Number(declared) !== size) { reject(unavailable()); return; }
            const headers = new Headers();
            for (const name of ["content-type", "x-momo-probe-version", "x-momo-probe-workspace", "x-momo-probe-binding", "x-momo-probe-nonce", "x-momo-probe-snapshot", "x-momo-probe-source", "x-momo-probe-bytes"]) {
              const value = response.headers[name]; if (typeof value === "string") headers.set(name, value);
            }
            resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers }));
          });
        });
        outgoing.once("error", () => reject(unavailable())); outgoing.end(body);
      });
    } catch { throw unavailable(); }
  };
}
