import { z } from "zod";

const identifier = z.string().uuid();

export const oidcStartInput = z.strictObject({
  organizationId: identifier,
  intent: z.enum(["login", "link"]),
  next: z.string().max(2048).optional(),
});
export const oidcStartResponse = z.strictObject({ authorizationUrl: z.url().max(8192) });
export const oidcApprovalInput = z.strictObject({ enabled: z.boolean() });
export const oidcProviderStatus = z.strictObject({
  provider: z.strictObject({
    id: identifier,
    label: z.string().min(1).max(128),
    issuer: z.url().max(2048),
    enabled: z.boolean(),
    needsApproval: z.boolean(),
  }).nullable(),
});
export const oidcSelfStatus = z.strictObject({ configured: z.boolean(), linked: z.boolean() });

export type OidcStartInput = z.infer<typeof oidcStartInput>;
export type OidcStartResponse = z.infer<typeof oidcStartResponse>;
export type OidcApprovalInput = z.infer<typeof oidcApprovalInput>;
export type OidcProviderStatus = z.infer<typeof oidcProviderStatus>;
export type OidcSelfStatus = z.infer<typeof oidcSelfStatus>;

export function oidcReturnPath(value: unknown, intent: "login" | "link"): string {
  const fallback = intent === "link" ? "/settings?section=oidc" : "/workspaces";
  if (typeof value !== "string" || value.length > 2048 || !value.startsWith("/") || value.startsWith("//") || value.includes("\\") || /%(?:2f|5c)/iu.test(value) ||
    [...value].some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)) return fallback;
  const origin = "https://console.invalid";
  const url = new URL(value, origin);
  if (url.origin !== origin || url.hash || url.username || url.password) return fallback;
  if (intent === "link") return fallback;
  return /^\/connect\?request=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value) ? value : fallback;
}
