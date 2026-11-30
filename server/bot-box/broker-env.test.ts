import { describe, expect, it } from "vitest";

import { BROKERED_PROVIDERS, brokerRewrite, usableUpstream } from "./broker-env.ts";

const token = `omb_t0_${"a".repeat(48)}`;

describe("the broker's rewrite of a spawn's environment", () => {
  it("replaces each provider key with the token and points its base URL at the broker, keeping the real key in the grant", () => {
    const { env, grants, unbrokered } = brokerRewrite({
      PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-real", OPENAI_API_KEY: "sk-openai-real", OPENAI_BASE_URL: "https://openrouter.ai/api/v1/",
      GEMINI_API_KEY: "gm-real", XAI_API_KEY: "xai-real", OMB_COMMS_TOKEN: "cap",
    }, token, 18080);
    expect(env).toEqual({
      PATH: "/usr/bin", OMB_COMMS_TOKEN: "cap", XAI_API_KEY: "xai-real",
      ANTHROPIC_API_KEY: token, ANTHROPIC_BASE_URL: `http://127.0.0.1:18080/b/${token}/anthropic`,
      OPENAI_API_KEY: token, OPENAI_BASE_URL: `http://127.0.0.1:18080/b/${token}/openai`,
      GEMINI_API_KEY: token, GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:18080/b/${token}/gemini`,
    });
    expect(grants).toEqual({
      anthropic: { upstream: "https://api.anthropic.com", headers: { "x-api-key": "sk-ant-real" } },
      openai: { upstream: "https://openrouter.ai/api/v1", headers: { authorization: "Bearer sk-openai-real" } },
      gemini: { upstream: "https://generativelanguage.googleapis.com", headers: { "x-goog-api-key": "gm-real" } },
    });
    expect(unbrokered).toEqual(["XAI_API_KEY"]);
    for (const key of ["sk-ant-real", "sk-openai-real", "gm-real"]) expect(JSON.stringify(env)).not.toContain(key);
  });

  it("rewrites simultaneous credential aliases without inheriting either raw secret", () => {
    const input = { ANTHROPIC_API_KEY: "fixture-api-key", ANTHROPIC_AUTH_TOKEN: "fixture-auth-token", ANTHROPIC_BASE_URL: "https://relay.example.test/anthropic" };
    const rewritten = brokerRewrite(input, token, 18080);
    expect(rewritten.env.ANTHROPIC_API_KEY).toBe(token);
    expect(rewritten.env.ANTHROPIC_AUTH_TOKEN).toBe(token);
    expect(rewritten.grants.anthropic).toEqual({ upstream: input.ANTHROPIC_BASE_URL, headers: { "x-api-key": input.ANTHROPIC_API_KEY, authorization: `Bearer ${input.ANTHROPIC_AUTH_TOKEN}` } });
    expect(rewritten.grants["anthropic-token"]).toBeUndefined();
    expect(rewritten.env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:18080/b/${token}/anthropic`);
    expect(JSON.stringify(rewritten.env)).not.toContain(input.ANTHROPIC_API_KEY);
    expect(JSON.stringify(rewritten.env)).not.toContain(input.ANTHROPIC_AUTH_TOKEN);
    expect(input.ANTHROPIC_BASE_URL).toBe("https://relay.example.test/anthropic");
  });

  it("rewrites Gemini and Google aliases sharing a base URL from the original endpoint", () => {
    const input = { GEMINI_API_KEY: "fixture-gemini-key", GOOGLE_API_KEY: "fixture-google-key", GOOGLE_GEMINI_BASE_URL: "https://relay.example.test/google" };
    const rewritten = brokerRewrite(input, token, 18080);
    expect(rewritten.env.GEMINI_API_KEY).toBe(token);
    expect(rewritten.env.GOOGLE_API_KEY).toBe(token);
    expect(rewritten.grants.gemini).toEqual({ upstream: input.GOOGLE_GEMINI_BASE_URL, headers: { "x-goog-api-key": input.GEMINI_API_KEY } });
    expect(rewritten.grants.google).toBeUndefined();
    expect(rewritten.env.GOOGLE_GEMINI_BASE_URL).toBe(`http://127.0.0.1:18080/b/${token}/gemini`);
    expect(JSON.stringify(rewritten.env)).not.toContain(input.GEMINI_API_KEY);
    expect(JSON.stringify(rewritten.env)).not.toContain(input.GOOGLE_API_KEY);
    const looped = { ...input, GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:18080/b/${token}/google` };
    expect(brokerRewrite(looped, token, 18080)).toEqual({ env: looped, grants: {}, unbrokered: [] });
  });

  it("changes nothing without a key, and leaves a token or a broker address alone", () => {
    expect(brokerRewrite({ PATH: "/usr/bin", ANTHROPIC_BASE_URL: "https://proxy.example" }, token, 1)).toEqual({ env: { PATH: "/usr/bin", ANTHROPIC_BASE_URL: "https://proxy.example" }, grants: {}, unbrokered: [] });
    const already = { ANTHROPIC_API_KEY: token, ANTHROPIC_BASE_URL: `http://127.0.0.1:18080/b/${token}/anthropic` };
    expect(brokerRewrite(already, `omb_t0_${"b".repeat(48)}`, 18080)).toEqual({ env: already, grants: {}, unbrokered: [] });
    const looped = { ANTHROPIC_API_KEY: "sk-real", ANTHROPIC_BASE_URL: `http://127.0.0.1:18080/b/${token}/anthropic` };
    expect(brokerRewrite(looped, token, 18080).grants).toEqual({});
  });

  it("a bearer-style Anthropic token and a bad base URL", () => {
    const { env, grants } = brokerRewrite({ ANTHROPIC_AUTH_TOKEN: "oauth-real", ANTHROPIC_BASE_URL: "ftp://x" }, token, 2);
    expect(grants).toEqual({ "anthropic-token": { upstream: "https://api.anthropic.com", headers: { authorization: "Bearer oauth-real" } } });
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(token);
    expect(usableUpstream("https://u:p@host/", "https://d")).toBe("https://d");
    expect(usableUpstream("https://host/v1/", "https://d")).toBe("https://host/v1");
    expect(usableUpstream(undefined, "https://d")).toBe("https://d");
    expect(BROKERED_PROVIDERS.map((provider) => provider.name)).toEqual(["anthropic", "anthropic-token", "openai", "gemini", "google"]);
  });

  it("two keys behind one base URL share one grant with both headers, and neither stays raw in the box", () => {
    // A Claude endpoint for a non-Anthropic address sets both; Ollama answers only the bearer.
    const { env, grants } = brokerRewrite({
      ANTHROPIC_API_KEY: "ol-real", ANTHROPIC_AUTH_TOKEN: "ol-real", ANTHROPIC_BASE_URL: "https://ollama.com",
      GEMINI_API_KEY: "gm-real", GOOGLE_API_KEY: "gg-real",
    }, token, 3);
    expect(grants.anthropic).toEqual({ upstream: "https://ollama.com", headers: { "x-api-key": "ol-real", authorization: "Bearer ol-real" } });
    expect(grants.gemini).toEqual({ upstream: "https://generativelanguage.googleapis.com", headers: { "x-goog-api-key": "gm-real" } });
    expect(Object.keys(grants).sort()).toEqual(["anthropic", "gemini"]);
    expect(env).toEqual({
      ANTHROPIC_API_KEY: token, ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_BASE_URL: `http://127.0.0.1:3/b/${token}/anthropic`,
      GEMINI_API_KEY: token, GOOGLE_API_KEY: token, GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:3/b/${token}/gemini`,
    });
  });
});
