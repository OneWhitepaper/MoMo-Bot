import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createPlatformServer } from "../src/server.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "./fixture.ts";
import { NewApiGatewayError, type NewApiGateway } from "../src/new-api-gateway.ts";

test("password registration, native login, reset and purpose isolation use one wallet", { timeout: 120_000 }, async t => {
  const database = await createFixtureDatabase();
  const config = createTestConfig("http://127.0.0.1:13001");
  const mailbox = createMailbox();
  const users = new Map<string, { walletId: string; email: string; password: string; username: string }>();
  const operations = new Map<string, string>();
  let nativeCalls = 0;
  let mode = "normal";
  let identityMode = "normal";
  let dropReset = false;
  let dropRegistration = false;
  let dropRename = false;
  let renameConflict = false;
  const gateway = {
    async createAccount(_operation: string, account: string) {
      users.set(account, users.get(account) ?? { walletId: String(users.size + 100), email: "", password: "", username: `mm_fixture_${users.size + 100}` });
      return { externalAccountId: account, walletId: users.get(account)!.walletId, quota: "0", quotaSource: "persisted" as const, usedQuota: "0", usedQuotaSource: "persisted" as const, quotaPerUnit: "500000" };
    },
    async readAccount(account: string) {
      return { externalAccountId: account, walletId: users.get(account)!.walletId, quota: "0", quotaSource: "persisted" as const, usedQuota: "0", usedQuotaSource: "persisted" as const, quotaPerUnit: "500000" };
    },
    async readOperation() { return null; },
    async readIdentity(account: string) {
      if (identityMode === "unavailable") throw new NewApiGatewayError("unavailable");
      const user = users.get(account)!;
      return { externalAccountId: identityMode === "wrong-account" ? "another-account" : account,
        walletId: identityMode === "wrong-wallet" ? "99999" : user.walletId,
        email: identityMode === "wrong-email" ? "another@example.test" : user.email,
        username: user.username };
    },
    async updateIdentity(account: string, input: { operationId: string; email: string; password: string; purpose: string; username?: string }) {
      const fingerprint = JSON.stringify({ account, ...input });
      const previous = operations.get(input.operationId);
      if (previous && previous !== fingerprint) throw new NewApiGatewayError("operation_conflict");
      const user = users.get(account)!;
      if (!previous) {
        if (input.purpose === "register" && user.email) throw new NewApiGatewayError("identity_conflict");
        if (input.purpose === "register") {
          assert.ok(input.username);
          if ([...users.values()].some(value => value !== user && value.username.toLowerCase() === input.username!.toLowerCase())) throw new NewApiGatewayError("username_conflict");
          user.username = input.username;
          user.email = input.email; user.password = input.password;
        } else if (input.purpose === "reset") {
          assert.equal(Object.hasOwn(input, "username"), false);
          user.email = input.email; user.password = input.password;
        } else if (input.purpose === "rename") {
          assert.ok(input.username);
          if (renameConflict) throw new NewApiGatewayError("username_conflict");
          if (input.username.toLowerCase() !== user.username.toLowerCase() && [...users.values()].some(value => value !== user &&
            (value.username.toLowerCase() === input.username!.toLowerCase() || value.email.toLowerCase() === input.username!.toLowerCase()))) throw new NewApiGatewayError("username_conflict");
          user.username = input.username;
        } else assert.fail(`unexpected identity purpose: ${input.purpose}`);
        operations.set(input.operationId, fingerprint);
      }
      if (dropReset && input.purpose === "reset") { dropReset = false; throw new NewApiGatewayError("unavailable"); }
      if (dropRegistration && input.purpose === "register") { dropRegistration = false; throw new NewApiGatewayError("unavailable"); }
      if (dropRename && input.purpose === "rename") { dropRename = false; throw new NewApiGatewayError("unavailable"); }
      return { externalAccountId: account, walletId: user.walletId, email: user.email, username: user.username };
    },
    async nativeSignIn(email: string, password: string) {
      nativeCalls++;
      const user = [...users.values()].find(value => value.email === email);
      if (!user || user.password !== password || mode === "disabled") throw new NewApiGatewayError("invalid_credentials");
      if (mode === "mfa") throw new NewApiGatewayError("additional_verification_required");
      return { id: mode === "wrong-id" ? "99999" : user.walletId, email: user.email };
    },
  } as unknown as NewApiGateway;
  let server = createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail, managementGateway: gateway });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  let origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = (path: string, body?: unknown, bearer?: string) => fetch(origin + path, { method: body === undefined ? "GET" : "POST", headers: { Origin: config.origin, ...(body === undefined ? {} : { "content-type": "application/json" }), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const post = (name: string, body: unknown) => call(`/api/auth/momo-password/${name}`, body);
  const code = () => mailbox.messages.at(-1)!.text.match(/\b\d{8}\b/)![0];
  const assertError = async (response: Response, status: number, error: string) => { assert.equal(response.status, status, await response.clone().text()); assert.equal((await response.json() as { error: { code: string } }).error.code, error); };
  try {
    const email = "password-fixture@example.test", password = "猫咪测试密码八字", username = "MoMoFixture_1";
    await assertError(await post("register", { email, username, password: "猫咪测", otp: "00000000" }), 400, "invalid_password");
    for (const invalid of [undefined, "", "ab", "_fixture", "fixture-name", "猫咪账号", "fixture@example.test", "a".repeat(21)]) {
      await assertError(await post("register", { email, username: invalid, password, otp: "00000000" }), 400, "invalid_username");
    }
    assert.equal(users.size, 0);
    assert.equal(nativeCalls, 0);
    assert.equal(mailbox.messages.length, 0);
    assert.equal((await post("send-code", { email, purpose: "register" })).status, 200);
    assert.match(mailbox.messages.at(-1)!.subject, /注册/);
    const otp = code();
    await assertError(await call("/api/auth/sign-in/email-otp", { email, otp }), 403, "password_login_required");
    await assertError(await post("reset", { email, password, otp }), 400, "invalid_otp");
    await assertError(await post("register", { email, username, password, otp: "00000000" }), 400, "invalid_otp");
    const registered = await post("register", { email: ` ${email.toUpperCase()} `, username: ` ${username} `, password, otp });
    assert.equal(registered.status, 200, await registered.clone().text());
    const token = registered.headers.get("set-auth-token")!; assert.ok(token);
    assert.equal(users.size, 1);
    const registeredSession = await call("/api/platform/v1/session", undefined, token);
    assert.equal(registeredSession.status, 200);
    assert.equal((await registeredSession.json() as { user: { name: string } }).user.name, username);
    assert.equal([...users.values()][0].username, username);
    const renameInvalid = await call("/api/platform/v1/account/username", { username: "bad-name", currentPassword: password }, token);
    assert.equal(renameInvalid.status, 400);
    assert.equal((await call("/api/platform/v1/account/username", { username: "RepairedFixture", currentPassword: password })).status, 401);
    assert.equal((await call("/api/platform/v1/account/username", { username: "RepairedFixture", currentPassword: password, accountId: "forged" }, token)).status, 400);
    const renameWrongPassword = await call("/api/platform/v1/account/username", { username: "RepairedFixture", currentPassword: "wrong-password" }, token);
    assert.equal(renameWrongPassword.status, 401);
    const registeredUser = (await database.pool.query<{ id: string }>('SELECT id FROM "user" WHERE email = $1', [email])).rows[0];
    const nativeUser = [...users.values()][0];
    await database.pool.query('UPDATE "user" SET name = $2 WHERE id = $1', [registeredUser.id, ""]);
    nativeUser.username = "ExistingFixture";
    const refreshedIdentity = await call("/api/platform/v1/session", undefined, token);
    assert.equal(refreshedIdentity.status, 200);
    assert.deepEqual((await refreshedIdentity.json() as { user: unknown }).user,
      { id: registeredUser.id, email, name: "ExistingFixture" });
    assert.equal((await database.pool.query('SELECT name FROM "user" WHERE id = $1', [registeredUser.id])).rows[0].name, "");
    for (const failure of ["unavailable", "wrong-account", "wrong-wallet", "wrong-email"]) {
      identityMode = failure;
      const session = await call("/api/platform/v1/session", undefined, token);
      assert.equal(session.status, 200);
      assert.equal((await session.json() as { user: { name: string } }).user.name, "");
    }
    identityMode = "normal";
    nativeUser.username = username;
    await database.pool.query('UPDATE "user" SET name = $2 WHERE id = $1', [registeredUser.id, username]);
    renameConflict = true;
    const conflictRename = await call("/api/platform/v1/account/username", { username: "RepairedFixture", currentPassword: password }, token);
    assert.equal(conflictRename.status, 409);
    assert.equal(nativeUser.username, username);
    renameConflict = false;
    const walletBeforeRename = nativeUser.walletId;
    mode = "mfa";
    assert.equal((await call("/api/platform/v1/account/username", { username: "RepairedFixture", currentPassword: password }, token)).status, 403);
    mode = "wrong-id";
    assert.equal((await call("/api/platform/v1/account/username", { username: "RepairedFixture", currentPassword: password }, token)).status, 503);
    mode = "normal";
    dropRename = true;
    const lostRename = await call("/api/platform/v1/account/username", { username: "RepairedFixture", currentPassword: password }, token);
    assert.equal(lostRename.status, 503);
    assert.equal(nativeUser.username, "RepairedFixture");
    const renamed = await call("/api/platform/v1/account/username", { username: " RepairedFixture ", currentPassword: password }, token);
    assert.equal(renamed.status, 200, await renamed.clone().text());
    assert.equal(nativeUser.username, "RepairedFixture");
    assert.equal(nativeUser.walletId, walletBeforeRename);
    assert.equal((await database.pool.query('SELECT name FROM "user" WHERE id = $1', [registeredUser.id])).rows[0].name, "RepairedFixture");
    const renamedAccountSession = await call("/api/platform/v1/session", undefined, token);
    assert.equal((await renamedAccountSession.json() as { user: { id: string; name: string } }).user.id, registeredUser.id);
    assert.equal((await call("/api/platform/v1/session", undefined, token)).status, 200, "username changes preserve platform sessions");
    const repeatedRename = await call("/api/platform/v1/account/username", { username: "RepairedFixture", currentPassword: password }, token);
    assert.equal(repeatedRename.status, 200, "retry after a lost response converges on the requested username");
    await assertError(await post("register", { email, username, password, otp }), 400, "invalid_otp");
    await assertError(await post("register", { email, username, password: "different-password", otp }), 400, "invalid_otp");
    await assertError(await post("send-code", { email, purpose: "register" }), 409, "account_exists");
    await assertError(await post("sign-in", { email, password: "bad-password" }), 401, "invalid_credentials");
    for (const value of ["disabled", "mfa", "wrong-id"]) {
      mode = value;
      const response = await post("sign-in", { email, password });
      assert.equal(response.status, value === "disabled" ? 401 : value === "mfa" ? 403 : 503);
    }
    mode = "normal";
    const signedIn = await post("sign-in", { email, password }); assert.equal(signedIn.status, 200);
    const oldToken = signedIn.headers.get("set-auth-token")!;
    await assertError(await call("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" }), 403, "password_login_required");
    assert.equal((await post("send-code", { email, purpose: "reset" })).status, 200);
    assert.match(mailbox.messages.at(-1)!.subject, /找回密码/);
    const resetOtp = code();
    dropReset = true;
    await assertError(await post("reset", { email, password: "fixture-password-2", otp: resetOtp }), 503, "gateway_unavailable");
    assert.equal((await call("/api/platform/v1/session", undefined, oldToken)).status, 401);
    const recoveredLogin = await post("sign-in", { email, password: "fixture-password-2" });
    assert.equal(recoveredLogin.status, 200);
    const recoveredToken = recoveredLogin.headers.get("set-auth-token")!;
    await assertError(await post("reset", { email, password: "conflicting-password", otp: resetOtp }), 409, "operation_conflict");
    assert.equal((await call("/api/platform/v1/session", undefined, recoveredToken)).status, 200);
    assert.equal((await post("reset", { email, password: "fixture-password-2", otp: resetOtp })).status, 200);
    assert.equal((await call("/api/platform/v1/session", undefined, recoveredToken)).status, 200);
    await assertError(await post("reset", { email, password: "fixture-password-2", otp: resetOtp }), 400, "invalid_otp");
    assert.equal((await post("sign-in", { email, password: "fixture-password-2" })).status, 200);
    assert.equal([...users.values()][0].username, "RepairedFixture");
    const secretRows = await database.pool.query('SELECT password, "accessToken" FROM "account"');
    assert.ok(secretRows.rows.every(row => row.password === null && row.accessToken === null));
    const stored = JSON.stringify((await database.pool.query('SELECT value FROM verification')).rows);
    assert.ok(!stored.includes(password)); assert.ok(!stored.includes(resetOtp));
    assert.equal((await database.pool.query("SELECT count(*) FROM momo_gateway_bindings")).rows[0].count, "1");
    const retryEmail = "password-retry@example.test";
    assert.equal((await post("send-code", { email: retryEmail, purpose: "register" })).status, 200);
    const retryOtp = code();
    dropRegistration = true;
    await assertError(await post("register", { email: retryEmail, username: "RetryFixture", password, otp: retryOtp }), 503, "gateway_unavailable");
    const retryUser = [...users.values()].find(user => user.email === retryEmail)!;
    await assertError(await post("register", { email: retryEmail, username: "OtherFixture", password, otp: retryOtp }), 409, "operation_conflict");
    assert.equal(retryUser.username, "RetryFixture");
    retryUser.password = "externally-changed-password";
    await assertError(await post("register", { email: retryEmail, username: "RetryFixture", password, otp: retryOtp }), 401, "invalid_credentials");
    retryUser.password = password;
    mode = "mfa";
    await assertError(await post("register", { email: retryEmail, username: "RetryFixture", password, otp: retryOtp }), 403, "additional_verification_required");
    assert.equal((await database.pool.query('SELECT count(*) FROM "session" s JOIN "user" u ON u.id = s."userId" WHERE u.email = $1', [retryEmail])).rows[0].count, "0");
    mode = "normal";
    assert.equal((await post("register", { email: retryEmail, username: "RetryFixture", password, otp: retryOtp })).status, 200);
    const duplicateEmail = "username-duplicate@example.test";
    assert.equal((await post("send-code", { email: duplicateEmail, purpose: "register" })).status, 200);
    await assertError(await post("register", { email: duplicateEmail, username: "repairedfixture", password, otp: code() }), 409, "username_taken");
    assert.equal([...users.values()][0].username, "RepairedFixture");
    const duplicateBinding = (await database.pool.query<{ user_id: string; wallet_id: string }>(`SELECT u.id AS user_id, b.wallet_id FROM "user" u
      JOIN momo_billing_accounts a ON a.owner_user_id = u.id JOIN momo_gateway_bindings b ON b.account_id = a.id WHERE u.email = $1`, [duplicateEmail])).rows[0];
    assert.ok(duplicateBinding);
    assert.equal((await database.pool.query('SELECT count(*) FROM "account" WHERE "userId" = $1 AND "providerId" = $2', [duplicateBinding.user_id, "momo-new-api-password"])).rows[0].count, "0");
    const walletsBeforeRetry = users.size;
    assert.equal((await post("send-code", { email: duplicateEmail, purpose: "register" })).status, 200);
    const renamedRegistration = await post("register", { email: duplicateEmail, username: "UniqueFixture", password, otp: code() });
    assert.equal(renamedRegistration.status, 200, await renamedRegistration.clone().text());
    assert.equal(users.size, walletsBeforeRetry);
    const renamedUser = [...users.values()].find(value => value.email === duplicateEmail)!;
    assert.equal(renamedUser.walletId, duplicateBinding.wallet_id);
    assert.equal(renamedUser.username, "UniqueFixture");
    const renamedSession = await call("/api/platform/v1/session", undefined, renamedRegistration.headers.get("set-auth-token")!);
    assert.equal((await renamedSession.json() as { user: { name: string } }).user.name, "UniqueFixture");
    await assertError(await post("send-code", { email: duplicateEmail, purpose: "register" }), 409, "account_exists");
    const beforeLimit = nativeCalls;
    for (let i = 0; i < 12; i++) await post("sign-in", { email, password: "fixture-password-2" });
    await assertError(await post("sign-in", { email, password: "fixture-password-2" }), 429, "rate_limited");
    assert.ok(nativeCalls - beforeLimit < 12);
    await new Promise<void>(resolve => server.close(() => resolve()));
    server = createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail });
    server.listen(0, "127.0.0.1"); await once(server, "listening"); origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await assertError(await call("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" }), 403, "password_login_required");
    await assertError(await post("sign-in", { email: "missing@example.test", password }), 503, "gateway_unavailable");
    t.diagnostic("Isolated mailbox, zero-quota wallet bindings, native credentials and platform session boundaries verified.");
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await database.close(); }
});
