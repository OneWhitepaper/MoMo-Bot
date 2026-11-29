import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { mkdtemp, mkdir, writeFile, unlink, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { renderFleetRecoveryAssets } from "./fleet-recovery-assets.ts";
import { openFleetRecoveryExecutor } from "./fleet-recovery-executor.ts";
import { reconstructFleetProvisionSourceCommand } from "./fleet-source-context.ts";
import { heldRecoveryFixture } from "./testing/fleet-held-recovery-fixture.ts";

const env = vi.hoisted(() => ({ root:"", pending:vi.fn(), platform:vi.fn(), request:vi.fn(), reconcile:vi.fn(), readPrivate:vi.fn(), apply:vi.fn(), bundleChecks:0 }));
vi.mock("./fleet-systemd/existing-worker-session.ts", () => ({ openFleetSystemdRecoveryWorkerSession:() => ({adoptPending:env.pending,check() {},close() {}}) }));
vi.mock("./fleet-provision-platform.ts", () => ({openFleetProvisionPlatform:env.platform}));
vi.mock("./fleet-recovery-request.ts", () => ({readFleetRecoveryRequest:env.request}));
vi.mock("./fleet-recovery-private-assets.ts", () => ({reconcileFleetRecoveryPrivateAssets:env.reconcile,verifyFleetRecoveryPrivateAssets:env.readPrivate}));
vi.mock("./fleet-startup-fence.ts", () => ({applyAndMeasureFleetStartupFence:env.apply,measureExistingFleetStartupFence:vi.fn()}));
vi.mock("./fleet-provision-assets.ts", async original => ({...await original<typeof import("./fleet-provision-assets.ts")>(), readFleetProvisionPlatformConfiguration:async () => ({platformOrigin:"https://platform.example.test"})}));
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  const rooted = (s:BigIntStats) => Object.assign(s,{uid:0n,gid:0n});
  return {...fs,realpath: async (p:string) => (await fs.realpath(env.root+p)).slice(env.root.length) || "/",
    lstat:async (p:string) => rooted(await fs.lstat(env.root+p,{bigint:true})), open:async (p:string,flags:number) => {
      const fd=await fs.open(env.root+p,flags); return {read:fd.read.bind(fd),close:fd.close.bind(fd),stat:async () => rooted(await fd.stat({bigint:true}))};
    }};
});
vi.mock("node:module",async original => {
  const mod=await original<typeof import("node:module")>();
  return {...mod,createRequire:(url:string) => {
    const load=mod.createRequire(url);return (name:string) => {
      const impl=load(name);
      if (!url.endsWith("/fleet-provision-assets.ts") || !name.endsWith("linux-offline-core.mjs")) return impl;
      return {...impl,verifyBundle:(slot:string) => {env.bundleChecks++; return impl.verifyBundle(env.root+slot);}};
    };
  }};
});
const offline = createRequire(import.meta.url)("../scripts/platform-release/linux-offline-core.mjs");
const sha=(value: string|Buffer) => createHash("sha256").update(value).digest("hex");
async function install(root:string) {
  const version="1.2.3", source={sourceCommit:"a".repeat(40), dataSchema:1, readableSchemas:[1]}, slot=join(root,"opt/momo/releases/"+version+"-"+"b".repeat(64));
  const sri="sha512-"+Buffer.alloc(64,7).toString("base64"), template={lockfileVersion:3,packages:{"":{dependencies:{momobot:"file:./momo-candidate.tgz"}},"node_modules/example":{version:"1.2.3",resolved:"https://registry.npmjs.org/example/-/example-1.2.3.tgz",integrity:sri}}};
  const recipe="d".repeat(64), runtimeLock=JSON.stringify(template), binary=Buffer.alloc(64);binary.write("\x7fELF",0,"binary");binary.set([2,1,1],4);binary.writeUInt16LE(3,16);binary.writeUInt16LE(183,18);
  const native=JSON.stringify({schemaVersion:1,kind:"momo.fleet-store.readonly",platform:"linux",architecture:"arm64",libc:"glibc",napiVersion:8,sourceSha256:"e".repeat(64),headerTreeSha256:"f".repeat(64),compilerSha256:"8".repeat(64),binarySha256:sha(binary),binaryBytes:64});
  const proof={schemaVersion:1,sourceCommit:source.sourceCommit,pnpmVersion:"10.33.0",pnpmSha256:"3".repeat(64),nodeVersion:"v24.13.0",nodeSha256:"4".repeat(64),platform:"darwin",architecture:"arm64",pnpmLockSha256:"5".repeat(64),workspaceConfigSha256:"6".repeat(64),runtimeLockSha256:sha(runtimeLock),nativeSourceSha256:"e".repeat(64),nativeManifestSha256:sha(native)};
  const app={name:"momobot",version,private:true,license:"Apache-2.0",type:"module",bin:{momobot:"cli.js"},engines:{node:">=24"},dependencies:{example:"1.2.3"},momoFleetSource:source,momoFleetBuild:proof};
  const lock=JSON.stringify(offline.lockFleetApplication(template,app,sri));const meta={version,nodeVersion:"v24.19.0",platform:"linux",architecture:"arm64",archiveSha256:"a".repeat(64),lockSha256:sha(lock),image:"sha256:"+"c".repeat(64),fleetRecipeSha256:recipe};
  const fleet=offline.fleetBundleIdentity(source,meta,recipe), appRoot="payload/node_modules/momobot/", nativeRoot=appRoot+offline.FLEET_NATIVE_SLOT+"/";
  const put=async (p:string,bytes:string|Buffer,mode=0o644) => {await mkdir(dirname(p),{recursive:true,mode:0o755});await writeFile(p,bytes,{mode});};
  for (const [name,bytes] of Object.entries({"payload/package-lock.json":lock,[appRoot+"package.json"]:JSON.stringify(app),[appRoot+offline.FLEET_RUNTIME_LOCK]:runtimeLock,[nativeRoot+"manifest.json"]:native,[nativeRoot+"fleet-store.node"]:binary})) await put(join(slot,name),bytes);
  const manifest=JSON.stringify(await offline.makeManifest(slot,{...meta,fleet}))+"\n";await put(join(slot,"manifest.json"),manifest);
  const f=heldRecoveryFixture(fleet.buildId), release=reconstructFleetProvisionSourceCommand(f.source).release;
  const receipt=join(root,`etc/momo-fleet-bootstrap/releases/${version}-${release.sha256}.json`);await put(receipt,JSON.stringify({schemaVersion:1,release,manifestSha256:sha(manifest)}),0o400);
  const {next}=renderFleetRecoveryAssets(f); const selection=join(root,"prepared/90-momo-release.conf"), health=join(root,"private/fleet-health.json");
  await put(selection,next.selection);await put(health,JSON.stringify({...next.healthIdentity,token:"synthetic"}));
  return {f,receipt,slot,selection,health};
}

it.each(["before intent","after apply"] as const)("refuses installed release drift %s with unchanged private files", async cut => {
  const fs=await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const root=await fs.realpath(await mkdtemp(join(tmpdir(),"fleet-release-cut-"))); env.root=root;env.bundleChecks=0;
  try {
    const {f,receipt,slot,selection,health}=await install(root);const privateBytes=()=>Promise.all([selection,health].map(p=>readFile(p)));
    const before=await privateBytes(),points:string[]=[]; let reconciled=0,applied=0;
    vi.spyOn(process,"platform","get").mockReturnValue("linux");vi.spyOn(process,"arch","get").mockReturnValue("arm64");vi.spyOn(process,"geteuid").mockReturnValue(0);vi.spyOn(process,"getegid").mockReturnValue(0);
    env.pending.mockResolvedValue({source:f.source,pending:{measure:()=>({input:f.observation.input,observationSha256:f.observation.digest}),claimRecover:()=>({record:{status:"running",checkpoints:[]}}),sourceReservation:()=>f.reservation,
      readRecoveryRegistry:()=>"{}",checkpointRecover:(_id:string,c:{phase:string;outcome:string})=>points.push(c.phase+":"+c.outcome)}});
    env.platform.mockReturnValue({client:{claim:async (id:string)=>id===f.source.claimId?{status:"reconciliation_required",jobId:f.source.operationId}:f.grant,observePendingProvision:async()=>f.accepted,deliverRecoverySeed:async()=>f.seed},close:async()=>{}});env.request.mockResolvedValue(f.request);
    env.reconcile.mockImplementation(async()=>{reconciled++;if(cut==="before intent")await unlink(receipt);});env.readPrivate.mockImplementation(async()=>{expect(await privateBytes()).toEqual(before);});
    env.apply.mockImplementation(async()=>{applied++;if(cut==="after apply")await writeFile(join(slot,"payload/package-lock.json"),"changed\n");});
    const executor=openFleetRecoveryExecutor();try {
      const result=executor.recoverRequested();if(cut==="before intent")await expect(result).rejects.toMatchObject({code:"ENOENT"});else await expect(result).rejects.toThrow("File manifest mismatch");
      expect(reconciled).toBe(1);expect(applied).toBe(cut==="before intent"?0:1);expect(env.bundleChecks).toBe(cut==="before intent"?1:3);
      expect(points).toEqual(["provision_private_assets:started","provision_private_assets:confirmed",...(cut==="after apply"?["startup_fence:started","startup_fence:unknown"]:[])]);
      expect(await privateBytes()).toEqual(before);
    } finally { await executor.close(); }
  } finally {vi.restoreAllMocks();await rm(root,{recursive:true,force:true});}
});
