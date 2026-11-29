import { PRODUCT_REPOSITORY_URL, PRODUCT_URL_SCHEME } from "../../shared/product-brand";
import { brand } from "./brand";

export const APP_URL_SCHEME = PRODUCT_URL_SCHEME;
export const UPSTREAM_NAME = "OpenMausBot";
export const APP_REPOSITORY = PRODUCT_REPOSITORY_URL;
export const DOCS_URL = `${APP_REPOSITORY}/tree/main/docs`;
export const DOCS_SOURCE = `${APP_REPOSITORY}/blob/main/docs`;
export const HELP_CENTER_URL = DOCS_URL;
export function helpCenterUrl(): string {
  const value = brand().supportUrl;
  if (!value) return HELP_CENTER_URL;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : HELP_CENTER_URL;
  } catch { return HELP_CENTER_URL; }
}
export const APPROVAL_LEVELS_URL = `${DOCS_SOURCE}/approval-levels.md`;
export const PASSKEY_HELP_URL = `${APP_REPOSITORY}/blob/main/apps/docs/content/docs/troubleshooting/google-sign-in-cloud-browser.mdx`;
export const FEEDBACK_URL = `${APP_REPOSITORY}/issues`;
export const RELEASES_URL = `${APP_REPOSITORY}/releases`;
export function configuredCloudPage(staging = false): string | null {
  const value = (staging ? import.meta.env.VITE_MOMO_CLOUD_STAGING_URL : import.meta.env.VITE_MOMO_CLOUD_URL)?.trim();
  if (!value) return null;
  try {
    const origin = new URL(value);
    return origin.protocol === "https:" && !origin.username && !origin.password ? new URL("/cloud", origin).href : null;
  } catch {
    return null;
  }
}
export function configuredOrganizationOrigin(): string | null {
  const value = import.meta.env.VITE_MOMO_ORGANIZATION_URL?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash ? url.origin : null;
  } catch {
    return null;
  }
}

/** The Admin's team People page (openmaus-cloud docs/team-seats.md): people, seats and roles are managed there, never in
 * the app. `invite` opens its invite box (Owner and Admins); `seats` its seat stepper (the Owner, whose card pays). */
export const TEAM_PEOPLE_PAGES = { invite: "people?do=invite", seats: "people?do=seats" } as const;
/** `cloudPage`: the Admin's Cloud pages for this team's Cloud (`<admin origin>/cloud`), sent by the server. */
export function teamPeoplePage(team: { id: string; cloudPage?: string } | null | undefined, open: keyof typeof TEAM_PEOPLE_PAGES = "invite"): string | null {
  return team?.cloudPage ? `${team.cloudPage}/team/${encodeURIComponent(team.id)}/${TEAM_PEOPLE_PAGES[open]}` : null;
}
export function withSource(url: string, source: string): string {
  const target = new URL(url);
  target.searchParams.set("src", source);
  return target.href;
}
export const LICENSE_URL = `${APP_REPOSITORY}/blob/main/LICENSE`;

export function appVersion(): string {
  return typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
}

export function desktopAppVersion(): string {
  return (typeof window !== "undefined" && window.ogb?.app?.version) || appVersion();
}

const PLATFORM_NAMES: Record<string, string> = {
  darwin: "macOS",
  win32: "Windows",
  linux: "Linux",
};

export function platformLabel(platform?: string): string | null {
  return (platform && PLATFORM_NAMES[platform]) ?? null;
}

export async function openExternalLink(url: string): Promise<void> {
  if (window.ogb?.openExternal) {
    await window.ogb.openExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/** A browser hands a mailto: link to its own mail app; the desktop app's window may not navigate to one, so main opens it. */
export async function openEmailDraft(url: string): Promise<void> {
  if (window.ogb) return openExternalLink(url);
  window.location.href = url;
}
