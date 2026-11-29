import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createOrganization } from "../../apps/platform/src/organizations.ts";
import { createWorkspace } from "../../apps/platform/src/workspaces.ts";
import type { createFixtureDatabase } from "../../apps/platform/test/fixture.ts";

const exec = promisify(execFile);
const users = { operator: "software-operator@example.test", owner: "software-owner@example.test", other: "software-other@example.test" } as const;
type Database = Awaited<ReturnType<typeof createFixtureDatabase>>;

export async function startSoftwarePlansFixture({ repo, home, database }: { repo: string; home: string; database: Database }) {
  const { databaseUrl, pool } = database;
  const target = new URL(databaseUrl);
  if (target.hostname !== "127.0.0.1" || target.pathname !== "/momo_fixture" || target.username !== "momo_fixture") throw new Error("Software plans requires a disposable platform database.");
  async function account(role: keyof typeof users) {
    const id = randomUUID();
    await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,$4,clock_timestamp(),clock_timestamp())`,
      [id, role, users[role], role === "operator"]);
    return id;
  }
  const [operator, owner, other] = await Promise.all([account("operator"), account("owner"), account("other")]);
  const privateUrl = join(home, "software-plans-db");
  await writeFile(privateUrl, `${databaseUrl}\n`, { mode: 0o600, flag: "wx" });
  await exec(process.execPath, ["--experimental-strip-types", join(repo, "apps/platform/scripts/platform-operator.ts"), "grant", "--database-url-file", privateUrl, "--user-id", operator],
    { env: { PATH: process.env.PATH, HOME: home }, timeout: 10_000 });
  const alpha = await createOrganization(pool, owner, "软件甲方组织");
  const beta = await createOrganization(pool, other, "软件乙方组织");
  const a = await createWorkspace(pool, owner, { organizationId: alpha.id, name: "软件甲方工作区", slug: "software-fixture-alpha" });
  const b = await createWorkspace(pool, other, { organizationId: beta.id, name: "软件乙方工作区", slug: "software-fixture-beta" });
  return { users, operatorId: operator, alpha: { workspaceId: a.id, organizationId: alpha.id, name: a.name }, beta: { workspaceId: b.id, organizationId: beta.id, name: b.name } };
}
