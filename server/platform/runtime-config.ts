import type { RuntimeMode } from "../../shared/runtime-capabilities.ts";
import { allowedServerOrigin } from "../../electron/server-address.mjs";
import type { CloudTeam } from "../cloud-team.ts";
import { isLoopbackHost } from "../request-auth.ts";

export interface HostedWorkspaceConfig {
  admin: URL;
  tenant: URL;
  workspace: string;
  workspaceId?: string;
  portalMembership: boolean;
}

export type RuntimeConfiguration =
  | { mode: "local" | "selfHosted" | "managedDesktop"; publicOrigin?: string }
  | { mode: "hostedWorkspace"; hosted: HostedWorkspaceConfig; binding?: { bindingId: string; workspaceId: string } }
  | { mode: "cloudHome"; cloud: CloudHomeConfig }
  | { mode: "invalid"; requestedMode: RuntimeMode; error: string };

const PLATFORM_ORIGIN = ["MOMO_PLATFORM_ORIGIN", "OMB_ADMIN_URL"] as const;
const WORKSPACE_SLUG = ["MOMO_WORKSPACE_SLUG", "OMB_ADMIN_WORKSPACE"] as const;
const WORKSPACE_MEMBERSHIP = ["MOMO_WORKSPACE_MEMBERSHIP", "OMB_ADMIN_MEMBERSHIP"] as const;
const PUBLIC_ORIGIN = ["MOMO_PUBLIC_ORIGIN", "OMB_PUBLIC_URL"] as const;
const HOSTED_IDENTITY = [...PLATFORM_ORIGIN, ...WORKSPACE_SLUG, ...WORKSPACE_MEMBERSHIP, "MOMO_WORKSPACE_ID", "MOMO_RUNTIME_BINDING_ID", "MOMO_RUNTIME_TOKEN_FILE"];

function alias(env: NodeJS.ProcessEnv, [primary, legacy]: readonly [string, string], parse: (raw: string, key: string) => string): string | undefined {
  const a = env[primary], b = env[legacy];
  const first = a === undefined ? undefined : parse(a, primary);
  const second = b === undefined ? undefined : parse(b, legacy);
  if (first !== undefined && second !== undefined && first !== second) throw new Error(`${primary} conflicts with ${legacy}`);
  return first ?? second;
}

function httpsOrigin(raw: string | undefined, key: string): string {
  const url = raw ? URL.parse(raw) : null;
  if (!url || url.protocol !== "https:" || (raw !== url.origin && raw !== `${url.origin}/`)) {
    throw new Error(`${key} must be an exact https origin with no path`);
  }
  return url.origin;
}

export function normalizeStandalonePublicOrigin(raw: string): string | undefined {
  const value = raw.trim();
  if (!/^https?:\/\/[^/?#\\@\s]+\/?$/i.test(value)) return undefined;
  const url = URL.parse(value);
  return url && allowedServerOrigin(url.origin) ? url.origin : undefined;
}

export function standalonePublicOrigin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return alias(env, PUBLIC_ORIGIN, (raw, key) => {
    if (key === "OMB_PUBLIC_URL" && !raw.trim()) return "";
    const origin = normalizeStandalonePublicOrigin(raw);
    if (!origin) throw new Error(`${key} must be an http or https origin`);
    return origin;
  }) || undefined;
}

function requiresExactPublicOrigin(env: NodeJS.ProcessEnv): boolean {
  return hostedWorkspaceConfigured(env) || cloudHomeConfigured(env);
}

export function configuredPublicOrigin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return requiresExactPublicOrigin(env) ? alias(env, PUBLIC_ORIGIN, httpsOrigin) : standalonePublicOrigin(env);
}

export function explicitPublicOrigin(raw: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return requiresExactPublicOrigin(env) ? httpsOrigin(raw, "--public-url") : normalizeStandalonePublicOrigin(raw);
}

export function hostedWorkspaceConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return HOSTED_IDENTITY.some((key) => env[key] !== undefined);
}

function parseHosted(env: NodeJS.ProcessEnv): HostedWorkspaceConfig {
  if (env.OMB_DESKTOP_PARENT === "1") throw new Error("the desktop app cannot run a hosted workspace");
  if (cloudHomeConfigured(env)) throw new Error("a Cloud home is not a hosted team workspace");
  const admin = alias(env, PLATFORM_ORIGIN, httpsOrigin);
  const tenant = alias(env, PUBLIC_ORIGIN, httpsOrigin);
  const workspace = alias(env, WORKSPACE_SLUG, (raw, key) => {
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(raw)) throw new Error(`${key} must be a workspace slug`);
    return raw;
  });
  const workspaceId = env.MOMO_WORKSPACE_ID;
  if (workspaceId !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(workspaceId)) {
    throw new Error("MOMO_WORKSPACE_ID must be a canonical workspace UUID");
  }
  const membership = alias(env, WORKSPACE_MEMBERSHIP, (raw, key) => {
    if (raw !== "local" && raw !== "portal") throw new Error(`${key} must be local or portal`);
    return raw;
  });
  if (!admin || !tenant || !workspace) throw new Error("hosted workspaces require a platform origin, workspace slug and public origin");
  return { admin: new URL(admin), tenant: new URL(tenant), workspace, ...(workspaceId ? { workspaceId } : {}), portalMembership: membership === "portal" };
}

export function hostedWorkspaceConfiguration(env: NodeJS.ProcessEnv = process.env): HostedWorkspaceConfig | null {
  if (!hostedWorkspaceConfigured(env)) return null;
  try { return parseHosted(env); } catch { return null; }
}

export function workspaceMembership(env: NodeJS.ProcessEnv = process.env): { authority: "local" | "portal"; pairingCodes: boolean; peopleUrl?: string } {
  const hosted = hostedWorkspaceConfiguration(env);
  const pairingCodes = !hostedWorkspaceConfigured(env);
  if (!hosted?.portalMembership) return { authority: "local", pairingCodes };
  const people = new URL("/people", hosted.admin);
  people.search = new URLSearchParams({ workspace: hosted.workspace }).toString();
  return { authority: "portal", pairingCodes, peopleUrl: people.href };
}

/** Only on a dedicated, portal-managed server; never an HTTP setting or a desktop grant. */
export function sharedWorkspaceFullAccessConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMB_SHARED_WORKSPACE_FULL_ACCESS === "1" && hostedWorkspaceConfiguration(env)?.portalMembership === true;
}

export function readRuntimeConfiguration(env: NodeJS.ProcessEnv = process.env): RuntimeConfiguration {
  const mode = cloudHomeConfigured(env) ? "cloudHome" : hostedWorkspaceConfigured(env) ? "hostedWorkspace" :
    env.OMB_DESKTOP_PARENT === "1" ? "managedDesktop" : env.MOMO_PUBLIC_ORIGIN !== undefined || env.OMB_PUBLIC_URL?.trim() ||
    env.OMB_LAN === "1" || env.OMB_TUNNEL_SOCKET?.trim() || env.OMB_LOOPBACK_TRUST === "service" ? "selfHosted" : "local";
  try {
    if (mode === "cloudHome") return { mode, cloud: parseCloudHome(env) };
    if (mode === "hostedWorkspace") {
      const hosted = parseHosted(env), bindingId = env.MOMO_RUNTIME_BINDING_ID;
      if (bindingId !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(bindingId)) throw new Error("MOMO_RUNTIME_BINDING_ID must be a canonical UUID");
      return { mode, hosted, ...(bindingId && hosted.workspaceId ? { binding: { bindingId, workspaceId: hosted.workspaceId } } : {}) };
    }
    const publicOrigin = standalonePublicOrigin(env);
    return { mode, ...(publicOrigin ? { publicOrigin } : {}) };
  } catch (error) {
    return { mode: "invalid", requestedMode: mode, error: error instanceof Error ? error.message : "Invalid runtime configuration" };
  }
}

export const CLOUD_HOME_KEYS = ["OMB_CLOUD_ROLE", "OMB_CLOUD_MACHINE_ID", "OMB_CLOUD_ADMIN_URL", "OMB_CLOUD_BOOTSTRAP_SECRET"] as const;
/** A platform model gateway's settings: a Cloud home logs one warning, and neither it nor anything it starts sees them. */
export const CLOUD_IGNORED_KEYS = ["OMB_HOSTED_MODEL_URL", "OMB_HOSTED_MODEL_TOKEN", "OMB_HOSTED_MODELS", "OMB_HOSTED_CLAUDE_CLI", "OMB_HOSTED_CODEX_CLI"] as const;
export type CloudHomeRole = "home" | "team";

export type CloudHomeEnrollment = { ready: false; consoleOrigin?: string } | { ready: true; platformOrigin: string; machineToken: string; consoleOrigin?: string };

export interface CloudHomeConfig {
  enrollment?: CloudHomeEnrollment;
  /** `home`: one person's My Cloud. `team`: a Team Cloud several people use (docs/team-cloud.md). */
  role: CloudHomeRole;
  /** The team this machine is the home of; null on a My Cloud. */
  team: CloudTeam | null;
  machineId: string;
  adminOrigin: string;
  publicOrigin: string;
  /** The addresses this home answered at before a move to another provider (OMB_CLOUD_LEGACY_ORIGINS), each an exact https
   * origin. The old address forwards here with Host rewritten to `publicOrigin`'s name, so a page or client still on it
   * sends that address as its Origin, which counts as this home's own. Empty for a home that never moved. */
  legacyOrigins: string[];
  bootstrapSecret: string;
  warnings: string[];
}

export function cloudHomeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return CLOUD_HOME_KEYS.some((key) => env[key] !== undefined);
}

function invalid(why: string): never {
  throw new Error(`Cloud home configuration is invalid: ${why}.`);
}

export const MAX_LEGACY_ORIGINS = 8;

/** OMB_CLOUD_LEGACY_ORIGINS, comma-separated: exact https origins only, never a loopback name (a loopback Origin means this
 * machine), at most MAX_LEGACY_ORIGINS; this home's own address among them is dropped. */
function legacyOrigins(raw: string | undefined, publicOrigin: string): string[] {
  const entries = (raw ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length > MAX_LEGACY_ORIGINS) throw new Error(`OMB_CLOUD_LEGACY_ORIGINS names more than ${MAX_LEGACY_ORIGINS} origins`);
  const origins = entries.map((entry) => httpsOrigin(entry, "every OMB_CLOUD_LEGACY_ORIGINS entry"));
  if (origins.some((origin) => isLoopbackHost(new URL(origin).host))) throw new Error("OMB_CLOUD_LEGACY_ORIGINS must not name a loopback address");
  return [...new Set(origins)].filter((origin) => origin !== publicOrigin);
}

/** Null on any machine that is not a Cloud home; throws, so the server refuses to start, on a partial or invalid one. */
export function cloudHomeConfiguration(env: NodeJS.ProcessEnv = process.env): CloudHomeConfig | null {
  return cloudHomeConfigured(env) ? parseCloudHome(env) : null;
}

function parseCloudHome(env: NodeJS.ProcessEnv): CloudHomeConfig {
  if (env.OMB_DESKTOP_PARENT === "1") invalid("the desktop app cannot run as a Cloud home machine");
  if (hostedWorkspaceConfigured(env)) invalid("a Cloud home is not a hosted team workspace; remove the hosted platform, workspace and membership settings");
  const role = env.OMB_CLOUD_ROLE;
  if (role !== "home" && role !== "team") invalid('OMB_CLOUD_ROLE must be "home" or "team"; this image runs the home machine');
  const team = role === "team" ? cloudTeamConfiguration(env) : null;
  const machineId = env.OMB_CLOUD_MACHINE_ID ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(machineId)) invalid("OMB_CLOUD_MACHINE_ID must be the Admin's machine id (letters, digits, dashes)");
  let adminOrigin: string, publicOrigin: string, legacy: string[];
  try {
    adminOrigin = httpsOrigin(env.OMB_CLOUD_ADMIN_URL, "OMB_CLOUD_ADMIN_URL");
    const origin = alias(env, PUBLIC_ORIGIN, httpsOrigin);
    if (!origin) throw new Error("MOMO_PUBLIC_ORIGIN or OMB_PUBLIC_URL is required");
    publicOrigin = origin;
    legacy = legacyOrigins(env.OMB_CLOUD_LEGACY_ORIGINS, publicOrigin);
  } catch (error) {
    return invalid(error instanceof Error ? error.message : "invalid public origin");
  }
  const bootstrapSecret = env.OMB_CLOUD_BOOTSTRAP_SECRET ?? "";
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(bootstrapSecret)) invalid("OMB_CLOUD_BOOTSTRAP_SECRET must be at least 256 bits of base64url");
  const warnings: string[] = [];
  const ignored = CLOUD_IGNORED_KEYS.filter((key) => env[key] !== undefined);
  if (ignored.length) warnings.push(`ignoring ${ignored.join(", ")}: Cloud Pro includes no AI; people sign in with their own Claude or ChatGPT account, or an API key`);
  const enrollmentKeys = ["MOMO_CLOUD_HOME_PLATFORM_ORIGIN", "MOMO_CLOUD_HOME_MACHINE_TOKEN", "MOMO_CLOUD_HOME_CONSOLE_ORIGIN"];
  let enrollment: CloudHomeEnrollment | undefined;
  if (enrollmentKeys.some(key => env[key] !== undefined)) {
    enrollment = { ready: false };
    try {
      const consoleOrigin = env.MOMO_CLOUD_HOME_CONSOLE_ORIGIN === undefined ? undefined : httpsOrigin(env.MOMO_CLOUD_HOME_CONSOLE_ORIGIN, "MOMO_CLOUD_HOME_CONSOLE_ORIGIN");
      if (consoleOrigin && isLoopbackHost(new URL(consoleOrigin).host)) throw new Error("Cloud console origin must not be loopback");
      enrollment = { ready: false, ...(consoleOrigin ? { consoleOrigin } : {}) };
      const platformOrigin = httpsOrigin(env.MOMO_CLOUD_HOME_PLATFORM_ORIGIN, "MOMO_CLOUD_HOME_PLATFORM_ORIGIN"), machineToken = env.MOMO_CLOUD_HOME_MACHINE_TOKEN ?? "";
      if (!/^mch_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(machineToken)) throw new Error("Invalid Cloud machine credential");
      enrollment = { ready: true, platformOrigin, machineToken, ...(consoleOrigin ? { consoleOrigin } : {}) };
    } catch { warnings.push("MoMo Cloud enrollment is incomplete or invalid; platform sign-in and supplied models are unavailable"); }
  }
  return { role, team, machineId, adminOrigin, publicOrigin, legacyOrigins: legacy, bootstrapSecret, warnings, ...(enrollment ? { enrollment } : {}) };
}

const TEAM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// oxlint-disable-next-line no-control-regex
const TEAM_NAME = /^[^\x00-\x1f\x7f]{1,80}$/;
const TEAM_LANGUAGE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/;

/** A Team Cloud boots with the Admin's team id and the team's name, and answers by that name. */
function cloudTeamConfiguration(env: NodeJS.ProcessEnv): CloudTeam {
  const id = env.OMB_CLOUD_TEAM_ID ?? "";
  if (!TEAM_ID.test(id)) invalid("OMB_CLOUD_TEAM_ID must be the Admin's team id (letters, digits, dashes)");
  const name = (env.OMB_CLOUD_TEAM_NAME ?? "").trim();
  if (!TEAM_NAME.test(name)) invalid("OMB_CLOUD_TEAM_NAME must be the team's name (1 to 80 characters)");
  // A language the app doesn't know is ignored rather than refused: the Team Cloud still boots, in its own default.
  const language = (env.OMB_CLOUD_TEAM_LANGUAGE ?? "").trim().toLowerCase();
  return { id, name, ...(TEAM_LANGUAGE.test(language) ? { language } : {}) };
}
