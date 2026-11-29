import {
  allowInsecureRequests, authorizationCodeGrant, buildAuthorizationUrl, calculatePKCECodeChallenge,
  ClientSecretBasic, Configuration, customFetch, discovery, enableNonRepudiationChecks,
  type CustomFetch, type IDToken, type ServerMetadata,
} from "openid-client";
import { PlatformError } from "../errors.ts";
import { providerIssuerUrl, providerUrl, type OidcConfig, type OidcProvider } from "./config.ts";

export interface OidcFlow {
  state: string;
  nonce: string;
  verifier: string;
  intent: "login" | "link";
}

export interface VerifiedOidcIdentity {
  issuer: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
}

interface OidcTransport {
  loopbackOrigin: string;
}

type ApprovedMetadata = Readonly<{
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  authorization_response_iss_parameter_supported: boolean;
}>;

type DiscoveryEntry = { pending: Promise<ApprovedMetadata> } | { approved: ApprovedMetadata; expiresAt: number };

const timeoutSeconds = 5;
const maxBodyBytes = 64 * 1024;
const maxConcurrent = 32;
const discoveryTtl = 5 * 60 * 1000;
const linkMaxAgeSeconds = 300;
const authorizationParameters = new Set([
  "client_id", "redirect_uri", "response_type", "response_mode", "scope", "state", "nonce",
  "code_challenge", "code_challenge_method", "max_age", "prompt", "request", "request_uri",
]);

function denied() {
  return new PlatformError(400, "oidc_denied", "企业登录验证失败。");
}

function unavailable() {
  return new PlatformError(503, "oidc_unavailable", "企业登录服务暂不可用。");
}

function guardedFetch(allowed: ReadonlyMap<string, string>): CustomFetch {
  return async (url, options) => {
    if (allowed.get(options.method) !== url) throw unavailable();
    const deadline = AbortSignal.timeout(timeoutSeconds * 1000);
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    const headers = new Headers(options.headers);
    headers.delete("cookie");
    if (options.method !== "POST") headers.delete("authorization");
    if (options.method === "POST" ? !(options.body instanceof URLSearchParams) : options.body !== undefined) throw unavailable();
    const body = options.body instanceof URLSearchParams ? options.body : undefined;
    try {
      const response = await fetch(url, {
        method: options.method, headers, body, signal, redirect: "manual", credentials: "omit",
      });
      if (response.status >= 500 || (response.status >= 300 && response.status < 400) || Number(response.headers.get("content-length")) > maxBodyBytes) {
        await response.body?.cancel();
        throw unavailable();
      }
      if (!response.body) return response;
      const reader = response.body.getReader();
      const bytes = new Uint8Array(maxBodyBytes);
      let offset = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (offset + chunk.value.byteLength > maxBodyBytes) {
            await reader.cancel();
            throw unavailable();
          }
          bytes.set(chunk.value, offset);
          offset += chunk.value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      return new Response(bytes.subarray(0, offset), { status: response.status, headers: response.headers });
    } catch {
      throw unavailable();
    }
  };
}

function approvedEndpoint(value: unknown, allowed: ReadonlySet<string>, authorization: boolean, loopbackOrigin?: string) {
  if (typeof value !== "string" || value.length > 2048 || value.includes("#") || (!authorization && value.includes("?"))) throw unavailable();
  const url = providerUrl(value, loopbackOrigin);
  if (!allowed.has(url.origin) || (authorization && [...url.searchParams.keys()].some(name => authorizationParameters.has(name)))) throw unavailable();
  return url.href;
}

function supports(value: unknown, required: string) {
  return Array.isArray(value) && value.every(member => typeof member === "string") && value.includes(required);
}

function approveMetadata(metadata: Readonly<ServerMetadata>, provider: OidcProvider, issuer: URL, loopbackOrigin?: string): ApprovedMetadata {
  if (metadata.issuer !== provider.issuer || !supports(metadata.response_types_supported, "code") ||
    !supports(metadata.code_challenge_methods_supported, "S256") || !supports(metadata.id_token_signing_alg_values_supported, provider.signingAlg) ||
    (metadata.token_endpoint_auth_methods_supported !== undefined && !supports(metadata.token_endpoint_auth_methods_supported, "client_secret_basic")) ||
    (metadata.authorization_response_iss_parameter_supported !== undefined && typeof metadata.authorization_response_iss_parameter_supported !== "boolean")) {
    throw unavailable();
  }
  const allowed = new Set([issuer.origin, ...provider.endpointOrigins]);
  return {
    issuer: metadata.issuer,
    authorization_endpoint: approvedEndpoint(metadata.authorization_endpoint, allowed, true, loopbackOrigin),
    token_endpoint: approvedEndpoint(metadata.token_endpoint, allowed, false, loopbackOrigin),
    jwks_uri: approvedEndpoint(metadata.jwks_uri, allowed, false, loopbackOrigin),
    authorization_response_iss_parameter_supported: metadata.authorization_response_iss_parameter_supported === true,
  };
}

function validatedCallback(consoleOrigin: string, provider: OidcProvider, callback: URL, flow: OidcFlow) {
  const expected = new URL(`/api/auth/momo-oidc/callback/${provider.id}`, consoleOrigin);
  if (callback.href !== expected.href || !flow.state || flow.state.length > 512 || !flow.nonce || flow.nonce.length > 512 ||
    !/^[A-Za-z0-9._~-]{43,128}$/u.test(flow.verifier) || (flow.intent !== "login" && flow.intent !== "link")) {
    throw denied();
  }
  return expected;
}

function callbackParameters(search: string, provider: OidcProvider, flow: OidcFlow) {
  if (search.length > 8192 || search.includes("#")) throw denied();
  const parameters = new URLSearchParams(search);
  for (const [name, limit] of [["state", 512], ["code", 4096], ["error", 512], ["iss", 2048]] as const) {
    const values = parameters.getAll(name);
    if (values.length > 1 || values.some(value => !value || value.length > limit)) throw denied();
  }
  if (parameters.get("state") !== flow.state || !parameters.has("code") || parameters.has("error") ||
    (parameters.has("iss") && parameters.get("iss") !== provider.issuer)) throw denied();
  return parameters;
}

function identity(claims: IDToken | undefined, provider: OidcProvider, flow: OidcFlow): VerifiedOidcIdentity {
  const now = Math.floor(Date.now() / 1000);
  if (!claims || claims.iss !== provider.issuer || typeof claims.sub !== "string" || !claims.sub.length || claims.sub.length > 255 || /[^\x20-\x7e]/u.test(claims.sub) ||
    !Number.isInteger(claims.iat) || claims.iat > now + 60 || claims.iat < now - 360 ||
    (claims.azp !== undefined && claims.azp !== provider.clientId) ||
    !(claims.aud === provider.clientId || (Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === provider.clientId))) {
    throw denied();
  }
  const email = typeof claims.email === "string" && claims.email.trim() ? claims.email : null;
  if (flow.intent === "link" && (!email || typeof claims.auth_time !== "number" || !Number.isInteger(claims.auth_time) || claims.auth_time > now + 60)) throw denied();
  return { issuer: claims.iss, subject: claims.sub, email, emailVerified: claims.email_verified === true };
}

export function createOidcClient(config: OidcConfig, transport?: OidcTransport) {
  const consoleOrigin = config.consoleOrigin;
  const providers = new Map(config.providers);
  const configuredProviders = new Map([...providers.values()].map(provider => [provider, Object.freeze({
    ...provider, endpointOrigins: Object.freeze([...provider.endpointOrigins]),
  })]));
  const loopbackOrigin = transport?.loopbackOrigin;
  if (loopbackOrigin !== undefined && !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(loopbackOrigin)) throw unavailable();
  const cache = new Map<string, DiscoveryEntry>();
  let active = 0;

  function configuredProvider(provider: OidcProvider): OidcProvider {
    const configured = configuredProviders.get(provider);
    if (!configured || providers.get(configured.organizationId) !== provider) throw unavailable();
    return configured;
  }

  async function admit<T>(operation: () => Promise<T>) {
    if (active >= maxConcurrent) throw unavailable();
    active++;
    try {
      return await operation();
    } finally {
      active--;
    }
  }

  async function discover(provider: OidcProvider) {
    try {
      const issuer = providerIssuerUrl(provider.issuer, loopbackOrigin);
      const endpoint = new URL(issuer);
      endpoint.pathname = `${endpoint.pathname.replace(/\/$/u, "")}/.well-known/openid-configuration`;
      const discovered = await discovery(issuer, provider.clientId, { id_token_signed_response_alg: provider.signingAlg }, ClientSecretBasic(provider.clientSecret), {
        [customFetch]: guardedFetch(new Map([["GET", endpoint.href]])),
        timeout: timeoutSeconds,
        ...(issuer.origin === loopbackOrigin ? { execute: [allowInsecureRequests] } : {}),
      });
      return approveMetadata(discovered.serverMetadata(), provider, issuer, loopbackOrigin);
    } catch {
      throw unavailable();
    }
  }

  async function getMetadata(provider: OidcProvider) {
    const id = provider.organizationId;
    const entry = cache.get(id);
    if (entry && "pending" in entry) return entry.pending;
    if (entry && entry.expiresAt > Date.now()) return entry.approved;
    const pending = admit(() => discover(provider)).then(approved => {
      cache.set(id, { approved, expiresAt: Date.now() + discoveryTtl });
      return approved;
    }, (error: unknown) => {
      cache.delete(id);
      throw error;
    });
    cache.set(id, { pending });
    return pending;
  }

  function clientConfiguration(provider: OidcProvider, metadata: ApprovedMetadata) {
    const client = new Configuration(metadata, provider.clientId, { id_token_signed_response_alg: provider.signingAlg }, ClientSecretBasic(provider.clientSecret));
    if (loopbackOrigin !== undefined) allowInsecureRequests(client);
    return client;
  }

  return {
    async validate(provider: OidcProvider): Promise<void> {
      await getMetadata(configuredProvider(provider));
    },
    async prepare(requestedProvider: OidcProvider, callbackUrl: URL, requestedFlow: OidcFlow): Promise<URL> {
      const provider = configuredProvider(requestedProvider);
      const flow = { ...requestedFlow };
      const callback = validatedCallback(consoleOrigin, provider, callbackUrl, flow);
      const metadata = await getMetadata(provider);
      return buildAuthorizationUrl(clientConfiguration(provider, metadata), {
        redirect_uri: callback.href, response_type: "code", scope: "openid email", state: flow.state, nonce: flow.nonce,
        code_challenge: await calculatePKCECodeChallenge(flow.verifier), code_challenge_method: "S256",
        ...(flow.intent === "link" ? { max_age: String(linkMaxAgeSeconds), prompt: "login" } : {}),
      });
    },
    async exchange(requestedProvider: OidcProvider, callbackUrl: URL, search: string, requestedFlow: OidcFlow): Promise<VerifiedOidcIdentity> {
      const provider = configuredProvider(requestedProvider);
      const flow = { ...requestedFlow };
      const callback = validatedCallback(consoleOrigin, provider, callbackUrl, flow);
      const parameters = callbackParameters(search, provider, flow);
      const metadata = await getMetadata(provider);
      return admit(async () => {
        const currentUrl = new URL(callback);
        currentUrl.search = parameters.toString();
        const client = clientConfiguration(provider, metadata);
        client[customFetch] = guardedFetch(new Map([["POST", metadata.token_endpoint], ["GET", metadata.jwks_uri]]));
        client.timeout = timeoutSeconds;
        enableNonRepudiationChecks(client);
        try {
          const result = await authorizationCodeGrant(client, currentUrl, {
            expectedState: flow.state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier,
            ...(flow.intent === "link" ? { maxAge: linkMaxAgeSeconds } : {}),
          });
          return identity(result.claims(), provider, flow);
        } catch (error) {
          if (error instanceof PlatformError) throw error;
          if (error instanceof Error && (error.cause instanceof PlatformError || ("code" in error && (error.code === "OAUTH_TIMEOUT" || error.code === "OAUTH_ABORT")))) {
            throw unavailable();
          }
          throw denied();
        }
      });
    },
  };
}
