import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { bearer, emailOTP } from "better-auth/plugins";
import type { PlatformConfig } from "./config.ts";
import type { SendMail } from "./mail.ts";
import { momoOidcPlugin, type MomoOidcDependencies } from "./oidc/plugin.ts";

export type AuthenticationDatabase = Extract<NonNullable<BetterAuthOptions["database"]>, { connect(): unknown }>;

export function createAuth(pool: AuthenticationDatabase, config: PlatformConfig, sendMail: SendMail, oidc?: MomoOidcDependencies) {
  return betterAuth({
    appName: "MoMo bot",
    database: pool,
    baseURL: config.origin,
    basePath: "/api/auth",
    secret: config.authSecret,
    trustedOrigins: config.allowedOrigins,
    logger: { disabled: true },
    session: {
      expiresIn: 7 * 24 * 60 * 60, updateAge: 24 * 60 * 60,
      additionalFields: {
        oidcLinkId: { type: "string", required: false, input: false, returned: false },
        oidcEpoch: { type: "number", required: false, input: false, returned: false },
      },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 60,
      customRules: {
        "/email-otp/send-verification-otp": { window: 60, max: 5 },
        "/sign-in/email-otp": { window: 60, max: 10 },
        ...(oidc ? { "/momo-oidc/start": { window: 60, max: 5 }, "/momo-oidc/callback/*": { window: 60, max: 20 } } : {}),
      },
    },
    advanced: {
      useSecureCookies: config.origin.startsWith("https:"),
      ipAddress: { ipAddressHeaders: ["x-momo-client-ip"] },
      database: { generateId: () => randomUUID(), validateSchema: false },
    },
    plugins: [
      emailOTP({
        otpLength: 8,
        expiresIn: 10 * 60,
        allowedAttempts: 5,
        storeOTP: "hashed",
        resendStrategy: "rotate",
        disableSignUp: false,
        async sendVerificationOTP({ email, otp }) {
          await sendMail({ to: email, subject: "MoMo bot 登录验证码", text: `你的 MoMo bot 登录验证码是 ${otp}，10 分钟内有效。\n如果不是你发起的请求，请忽略这封邮件。` });
        },
      }),
      bearer({ requireSignature: true }),
      ...(oidc ? [momoOidcPlugin(oidc)] : []),
    ],
  });
}

export type PlatformAuth = ReturnType<typeof createAuth>;
