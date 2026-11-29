import { Pool } from "pg";
import type { PoolClient } from "pg";
import type { AuthenticationDatabase } from "./auth.ts";
import { PlatformError } from "./errors.ts";

export function createOtpCoordinator(authPool: Pool) {
  const pool = new Pool({ ...authPool.options, password: authPool.options.password, max: 4, connectionTimeoutMillis: 2_000, idleTimeoutMillis: 30_000 });
  pool.on("error", () => { process.stderr.write("Platform authentication coordinator connection interrupted.\n"); });
  let pending = 0;
  return {
    async run<T>(email: string, operation: (database: AuthenticationDatabase) => Promise<T>): Promise<T> {
      if (pending >= 32) throw new PlatformError(503, "authentication_busy", "登录服务繁忙，请稍后重试。");
      pending++;
      let client: PoolClient | undefined;
      let failed = false;
      let active = true;
      const disconnected = () => { failed = true; };
      try {
        try { client = await pool.connect(); }
        catch { throw new PlatformError(503, "authentication_busy", "登录服务繁忙，请稍后重试。"); }
        client.on("error", disconnected);
        await client.query("SET lock_timeout = '5s'");
        // Better Auth 1.7.7 opens its own transactions; the session lock and all OTP writes must share one connection.
        await client.query("SELECT pg_advisory_lock(1949031022, hashtext($1))", [email]);
        const connection = new Proxy(client, { get(target, property) {
          if (property === "release") return () => {};
          if (property === "query") return (...args: unknown[]) => {
            if (!active || failed) throw new PlatformError(503, "authentication_interrupted", "登录操作已中断，请重试。");
            return Reflect.apply(target.query, target, args);
          };
          const value: unknown = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        } });
        const database: AuthenticationDatabase = { options: {}, async connect() {
          if (!active || failed) throw new PlatformError(503, "authentication_interrupted", "登录操作已中断，请重试。");
          return connection;
        }, async end() {} };
        const result = await operation(database);
        if (failed) throw new PlatformError(503, "authentication_interrupted", "登录操作已中断，请重试。");
        await client.query("SELECT pg_advisory_unlock(1949031022, hashtext($1))", [email]);
        await client.query("RESET lock_timeout");
        return result;
      } catch (error) {
        failed = true;
        if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") throw new PlatformError(429, "otp_operation_busy", "此邮箱正在处理验证码，请稍后重试。");
        if (!(error instanceof PlatformError)) throw new PlatformError(503, "authentication_interrupted", "登录操作已中断，请重试。");
        throw error;
      } finally {
        active = false;
        client?.release(failed);
        client?.off("error", disconnected);
        pending--;
      }
    },
    async close() { await pool.end(); },
  };
}
