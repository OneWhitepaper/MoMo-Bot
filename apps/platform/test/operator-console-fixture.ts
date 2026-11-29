import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureAccountWorkspace, startRuntimePlatformFixture } from "./runtime-fixture.ts";
import { runFixturePlatformOperator } from "./platform-operator-fixture.ts";

export async function operatorFixture() {
  const platform = await startRuntimePlatformFixture({ runtimeSnapshots: true });
  let home: string | undefined;
  const close = async () => { try { if (home) await rm(home, { recursive: true, force: true }); } finally { await platform.close(); } };
  try {
    const [operator, owner, admin, member, other] = await Promise.all(["operator", "owner", "admin", "member", "other"]
      .map(name => platform.login(`directory-${name}@example.test`)));
    const [alpha, beta] = await Promise.all([fixtureAccountWorkspace(platform, owner.cookie, "Directory Alpha"), fixtureAccountWorkspace(platform, other.cookie, "Directory Beta")]);
    await platform.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'member')", [alpha.organizationId, admin.userId, member.userId]);
    const connection = platform.pool.options.connectionString;
    if (!connection || new URL(connection).hostname !== "127.0.0.1") throw new Error("Expected owned fixture database.");
    const operatorHome = home = await mkdtemp(join(tmpdir(), "momo-directory-"));
    const databaseFile = join(operatorHome, "database-url");
    await writeFile(databaseFile, connection, { mode: 0o600 });
    const changeOperator = (userId: string, enabled: boolean) => runFixturePlatformOperator(operatorHome, databaseFile, enabled ? "grant" : "revoke", userId);
    await changeOperator(operator.userId, true);
    const get = (path: string, actor = operator) => platform.request(`/api/platform/v1${path}`, { headers: { cookie: actor.cookie } });
    return { ...platform, close, operator, owner, admin, member, other, alpha, beta, get, changeOperator };
  } catch (error) { await close(); throw error; }
}
