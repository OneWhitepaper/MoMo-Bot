import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

const clientId = "fixture-client";
const clientSecret = "fixture-secret";

function key() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { jwk: { ...publicKey.export({ format: "jwk" }), kid: randomBytes(12).toString("hex"), alg: "RS256", use: "sig" }, privateKey };
}

function sendJson(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function encode(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function unique(search: URLSearchParams, name: string) {
  const values = search.getAll(name);
  assert.equal(values.length, 1);
  assert.ok(values[0]);
  return values[0];
}

type IssuerOptions = { consoleOrigin?: string; providerId?: string; email?: string; prefix?: string; clientId?: string; clientSecret?: string };

function testIssuer(getOrigin: () => string, { consoleOrigin = "http://localhost:8802",
  providerId = "7c0d1229-5517-42f9-99c1-0b2735d7daf7", email = "user@fixture.example", prefix = "",
  clientId: expectedClient = clientId, clientSecret: expectedSecret = clientSecret,
}: IssuerOptions) {
  assert.match(prefix, /^(?:\/[a-z]+)?$/u);
  const callbackUrl = new URL(`/api/auth/momo-oidc/callback/${providerId}`, consoleOrigin);
  const keys = [key(), key()];
  let activeKey = 0;
  let nextClaims: Record<string, unknown> = {};
  let cancelNext = false;
  let beforeAuthorizeRedirect: (() => Promise<void>) | undefined;
  let nextSigning: "active" | "old" | "unknown" | "invalid" | "none" = "active";
  let metadataOverrides: Record<string, unknown> = {};
  let jwksReply = "normal";
  let tokenReply = "normal";
  let metadataReply = "normal";
  let discoveryPause: { entered(): void; released: Promise<void>; release(): void } | undefined;
  const counters = { discovery: 0, authorize: 0, token: 0, jwks: 0, unexpected: 0, canceled: 0 };
  const tokenRedirectUris: string[] = [];
  const codes = new Map<string, { verifierHash: string; nonce: string }>();
  const subject = "fixture-subject";

  function specialReply(expectation: string, response: ServerResponse): boolean {
    switch (expectation) {
      case "normal": return false;
      case "malformed": response.writeHead(200, { "content-type": "application/json" }).end("{"); break;
      case "redirect": response.writeHead(302, { location: `${getOrigin()}${prefix}/unexpected` }).end(); break;
      case "server_error": sendJson(response, { error: "fixture_only" }, 503); break;
      case "timeout": response.on("close", () => { counters.canceled++; }); break;
      case "oversize":
        response.on("close", () => { counters.canceled++; });
        response.writeHead(200, { "content-type": "application/json" }).write(" ".repeat(65 * 1024));
        break;
      default: throw new Error("Unknown fixture reply.");
    }
    return true;
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const origin = `${getOrigin()}${prefix}`;
    const issuer = `${origin}/issuer`;
    const url = new URL(request.url ?? "/", origin);
    if (url.pathname === `${prefix}/issuer/.well-known/openid-configuration`) {
      counters.discovery++;
      assert.equal(request.method, "GET");
      discoveryPause?.entered();
      await discoveryPause?.released;
      if (specialReply(metadataReply, response)) return;
      return sendJson(response, {
        issuer,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        jwks_uri: `${origin}/jwks`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        id_token_signing_alg_values_supported: ["RS256"],
        authorization_response_iss_parameter_supported: true,
        ...metadataOverrides,
      });
    }
    if (url.pathname === `${prefix}/authorize`) {
      counters.authorize++;
      assert.equal(request.method, "GET");
      const search = url.searchParams;
      assert.equal(unique(search, "client_id"), expectedClient);
      assert.equal(unique(search, "redirect_uri"), callbackUrl.href);
      assert.equal(unique(search, "response_type"), "code");
      assert.equal(unique(search, "scope"), "openid email");
      assert.equal(unique(search, "code_challenge_method"), "S256");
      const state = unique(search, "state");
      const nonce = unique(search, "nonce");
      const verifierHash = unique(search, "code_challenge");
      assert.match(verifierHash, /^[A-Za-z0-9_-]{43}$/);
      if (search.has("max_age") || search.has("prompt")) {
        assert.equal(unique(search, "max_age"), "300");
        assert.equal(unique(search, "prompt"), "login");
      }
      const redirect = new URL(callbackUrl);
      if (cancelNext) {
        cancelNext = false;
        redirect.search = new URLSearchParams({ error: "access_denied", error_description: "Fixture denial, never display this text", state, iss: issuer }).toString();
      } else {
        const code = randomBytes(24).toString("base64url");
        codes.set(code, { verifierHash, nonce });
        redirect.search = new URLSearchParams({ code, state, iss: issuer }).toString();
      }
      const onRedirect = beforeAuthorizeRedirect;
      beforeAuthorizeRedirect = undefined;
      await onRedirect?.();
      return response.writeHead(302, { location: redirect.href }).end();
    }
    if (url.pathname === `${prefix}/token`) {
      counters.token++;
      assert.equal(request.method, "POST");
      const authorization = request.headers.authorization?.match(/^Basic ([A-Za-z0-9+/]+={0,2})$/u);
      assert.ok(authorization);
      const credentials = Buffer.from(authorization[1], "base64").toString().split(":");
      assert.deepEqual(credentials.map(value => decodeURIComponent(value.replaceAll("+", " "))), [expectedClient, expectedSecret]);
      assert.equal(request.headers.cookie, undefined);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = new URLSearchParams(Buffer.concat(chunks).toString());
      assert.equal(unique(body, "grant_type"), "authorization_code");
      const redirectUri = unique(body, "redirect_uri");
      tokenRedirectUris.push(redirectUri);
      assert.equal(redirectUri, callbackUrl.href);
      const code = unique(body, "code");
      const flow = codes.get(code);
      if (!flow) return sendJson(response, { error: "invalid_grant" }, 400);
      codes.delete(code);
      assert.equal(createHash("sha256").update(unique(body, "code_verifier")).digest("base64url"), flow.verifierHash);
      if (specialReply(tokenReply, response)) return;
      const now = Math.floor(Date.now() / 1_000);
      const payload = {
        nonce: flow.nonce, auth_time: now, iss: issuer, aud: expectedClient, exp: now + 300, iat: now, sub: subject,
        email, email_verified: true, ...nextClaims,
      };
      nextClaims = {};
      const signing = nextSigning;
      nextSigning = "active";
      const signingKey = keys[signing === "old" ? 0 : activeKey];
      const header = { alg: "RS256", kid: signing === "unknown" ? randomBytes(12).toString("hex") : signingKey.jwk.kid };
      const message = `${encode(header)}.${encode(payload)}`;
      const signature = sign("sha256", Buffer.from(message), signing === "invalid" ? keys[1 - activeKey].privateKey : signingKey.privateKey);
      return sendJson(response, {
        access_token: randomBytes(24).toString("base64url"), token_type: "Bearer",
        ...(signing === "none" ? {} : { id_token: `${message}.${signature.toString("base64url")}` }),
      });
    }
    if (url.pathname === `${prefix}/jwks`) {
      counters.jwks++;
      assert.equal(request.method, "GET");
      assert.equal(request.headers.authorization, undefined);
      assert.equal(request.headers.cookie, undefined);
      if (specialReply(jwksReply, response)) return;
      return sendJson(response, { keys: [keys[activeKey].jwk] });
    }
    counters.unexpected++;
    return sendJson(response, { error: "unexpected_endpoint" }, 404);
  }

  return {
    prefix, handle, callbackUrl, subject, counters, tokenRedirectUris,
    get provider() { return { id: providerId, organizationId: "e3675c1f-bec2-432a-9245-38ba98426231", label: "Fixture", issuer: `${getOrigin()}${prefix}/issuer`,
      clientId: expectedClient, clientSecret: expectedSecret, signingAlg: "RS256" as const, endpointOrigins: [] as string[] }; },
    rotate() { activeKey = 1; },
    cancelNextAuthorization() { cancelNext = true; },
    beforeNextAuthorizationRedirect(callback: () => Promise<void>) { beforeAuthorizeRedirect = callback; },
    setNextClaimOverrides(overrides: Record<string, unknown>) { nextClaims = overrides; },
    setNextSignature(signature: typeof nextSigning) { nextSigning = signature; },
    setMetadataOverrides(overrides: Record<string, unknown>) { metadataOverrides = overrides; },
    pauseDiscovery() {
      let entered!: () => void;
      let release!: () => void;
      const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      discoveryPause = { entered, released, release };
      return { entered: enteredPromise, release };
    },
    setReply(endpoint: "discovery" | "token" | "jwks", reply: string) {
      if (endpoint === "discovery") metadataReply = reply;
      if (endpoint === "token") tokenReply = reply;
      if (endpoint === "jwks") jwksReply = reply;
    },
    release() { discoveryPause?.release(); },
  };
}

export async function listenOidcIssuer(options: IssuerOptions = {}) {
  const group = await listenOidcIssuers([options]);
  return { ...group.issuers[0], origin: group.origin, close: group.close };
}

export type FakeOidcIssuer = Awaited<ReturnType<typeof listenOidcIssuer>>;

export async function listenOidcIssuers(options: IssuerOptions[]) {
  let origin: string;
  assert.ok(options.length > 0);
  const issuers = options.map(item => testIssuer(() => origin, item));
  assert.equal(new Set(issuers.map(item => item.prefix)).size, issuers.length);
  const server = createServer((request, response) => {
    const target = (request.url ?? "").split("?", 1)[0];
    const issuer = issuers.find(item => item.prefix && target.startsWith(`${item.prefix}/`)) ?? issuers.find(item => !item.prefix);
    if (!issuer) return sendJson(response, { error: "unexpected_endpoint" }, 404);
    void issuer.handle(request, response).catch(() => sendJson(response, { error: "invalid_request" }, 400));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string" && address.address === "127.0.0.1");
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin, issuers,
    async close() {
      for (const issuer of issuers) issuer.release();
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      assert.equal(server.listening, false);
    },
  };
}
