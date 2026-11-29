import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectDatabase, migrate } from "../src/database.ts";

const image = "sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777";

export async function createPendingObservationFixture(signal: AbortSignal) {
  const selected = process.env.MOMO_FLEET_PENDING_OBSERVATION_EVIDENCE;
  if (selected && !isAbsolute(selected)) throw new Error("Fixture evidence directory must be absolute");
  const evidenceDirectory = selected ?? await mkdtemp(join(tmpdir(), "momo-fleet-pending-observation-"));
  if (selected) await mkdir(selected, { mode: 0o700 });
  let sequence = 0;
  const run = async (args: string[], cancellation?: AbortSignal, program = "docker") => {
    const id = String(++sequence).padStart(3, "0"), startedAt = new Date().toISOString();
    const result = await new Promise<{ code: number; signal: string | null; stdout: string; stderr: string }>(resolve => {
      execFile(program, args, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, signal: cancellation }, (error, stdout, stderr) => {
        resolve({ code: !error ? 0 : typeof error.code === "number" ? error.code : -1, signal: error?.signal ?? null, stdout, stderr });
      });
    });
    await writeFile(join(evidenceDirectory, `${id}-stdout.txt`), result.stdout);
    await writeFile(join(evidenceDirectory, `${id}-stderr.txt`), result.stderr);
    await writeFile(join(evidenceDirectory, `${id}.json`), JSON.stringify({ argv: [program, ...args], startedAt,
      finishedAt: new Date().toISOString(), exitCode: result.code, signal: result.signal, stdout: `${id}-stdout.txt`, stderr: `${id}-stderr.txt` }, null, 2) + "\n");
    return result;
  };
  const required = async (args: string[], cancellation?: AbortSignal) => {
    const result = await run(args, cancellation);
    if (result.code !== 0) throw new Error(`Fixture command failed (${result.code}): docker ${args[0]}`);
    return result.stdout;
  };
  const owner = randomUUID(), name = `momo-fleet-pending-${randomUUID()}`;
  let containerId: string | undefined, pool: ReturnType<typeof connectDatabase> | undefined, closed = false;
  const allocation = () => writeFile(join(evidenceDirectory, "allocation.json"), JSON.stringify({ owner, name, image, containerId: containerId ?? null }, null, 2) + "\n");
  const inspect = async (target: string) => {
    const result = await run(["inspect", target]);
    if (result.code === 1 && /No such (object|container):/iu.test(result.stderr)) return null;
    if (result.code !== 0) throw new Error("Fixture container inspection failed");
    const value = JSON.parse(result.stdout) as { Id: string; Name: string; Image: string; Config: { Labels: Record<string, string> };
      HostConfig: { Privileged: boolean; PidMode: string; Binds: unknown[] | null; PortBindings: Record<string, { HostIp: string }[]> } }[];
    if (value.length !== 1 || value[0]!.Name !== `/${name}` || value[0]!.Config.Labels["momo.fixture.owner"] !== owner
      || value[0]!.Config.Labels["momo.fixture"] !== "fleet-pending-observation" || value[0]!.Image !== image
      || (containerId && value[0]!.Id !== containerId)) throw new Error("Fixture container identity mismatch");
    return value[0]!;
  };
  const close = async () => {
    if (closed) return;
    const failures: unknown[] = [];
    try { await pool?.end(); } catch (error) { failures.push(error); }
    try {
      const actual = await inspect(containerId ?? name);
      if (actual) {
        containerId = actual.Id;
        await allocation();
        await required(["rm", "--force", containerId]);
        if (await inspect(containerId)) throw new Error("Fixture container cleanup unconfirmed");
      }
      await writeFile(join(evidenceDirectory, "cleanup.json"), JSON.stringify({ exactId: containerId ?? null, name, owner, absent: true }, null, 2) + "\n");
      closed = true;
    } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, "Fixture cleanup failed");
  };
  await allocation();
  try {
    signal.throwIfAborted();
    const selectedImage = (await required(["image", "inspect", image, "--format", "{{.Id}}"], signal)).trim();
    if (selectedImage !== image) throw new Error("Fixture image identity mismatch");
    const created = (await required(["create", "--name", name, "--label", "momo.fixture=fleet-pending-observation",
      "--label", `momo.fixture.owner=${owner}`, "--publish", "127.0.0.1::5432", "--tmpfs", "/var/lib/postgresql/data:rw,nosuid,nodev,size=256m",
      "--env", "POSTGRES_USER=momo_fixture", "--env", "POSTGRES_HOST_AUTH_METHOD=trust", "--env", "POSTGRES_DB=momo_fixture", image], signal)).trim();
    if (!/^[a-f0-9]{64}$/u.test(created)) throw new Error("Fixture container did not return an exact ID");
    containerId = created;
    await allocation();
    const actual = await inspect(containerId);
    if (!actual || actual.HostConfig.Privileged || actual.HostConfig.PidMode !== "" || (actual.HostConfig.Binds?.length ?? 0) !== 0
      || actual.HostConfig.PortBindings["5432/tcp"]?.some(port => port.HostIp !== "127.0.0.1")) throw new Error("Fixture isolation mismatch");
    await required(["start", containerId], signal);
    const address = (await required(["port", containerId, "5432/tcp"], signal)).trim();
    const port = /^127\.0\.0\.1:([1-9][0-9]*)$/u.exec(address)?.[1];
    if (!port) throw new Error("Fixture database is not loopback bound");
    pool = connectDatabase(`postgresql://momo_fixture@127.0.0.1:${port}/momo_fixture`);
    const deadline = Date.now() + 20_000;
    for (;;) {
      signal.throwIfAborted();
      try { await pool.query("SELECT 1"); break; }
      catch (error) { if (Date.now() >= deadline) throw error; await delay(100, undefined, { signal }); }
    }
    await migrate(pool);
    return { pool, evidenceDirectory, containerId, close, command: async (program: string, args: string[]) => {
      const result = await run(args, undefined, program);
      if (result.code !== 0) throw new Error(`Fixture command failed (${result.code}): ${program}`);
      return result.stdout;
    },
      record: (name: string, value: unknown) => writeFile(join(evidenceDirectory, `${name}.json`), JSON.stringify(value, null, 2) + "\n") };
  } catch (error) {
    try { await close(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "Fixture startup and cleanup failed"); }
    throw error;
  }
}
