import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { rootBootstrap, rootExecute, rootRemove } from "./cloud-home-linux-control.ts";

const harness = `import os,sys,json,stat,hashlib,io,builtins,types,re
v=json.load(sys.stdin);source=v['source'];case=v['case'];owner='11111111-1111-4111-8111-111111111111';root='/var/lib/momo-h5-control/'+owner
config={'owner':owner,'vmOwner':'22222222-2222-4222-8222-222222222222','version':1,'edgePort':12345}
contents={root+'/cloud-home-linux-proof.mjs':b'fixture',root+'/network-config.json':json.dumps(config).encode(),'/var/lib/momo-fixture-owner.json':json.dumps({'owner':config['vmOwner'],'purpose':'momo-fleet-disposable-preflight'}).encode()}
paths={p:types.SimpleNamespace(st_mode=stat.S_IFDIR|0o700,st_uid=0,st_nlink=1) for p in ['/','/var','/var/lib','/var/lib/momo-h5-control',root]}
for p in contents: paths[p]=types.SimpleNamespace(st_mode=stat.S_IFREG|(0o444 if p.endswith('.mjs') else 0o600),st_uid=0,st_nlink=1)
digest=hashlib.sha256(contents[root+'/cloud-home-linux-proof.mjs']).hexdigest();cdigest=hashlib.sha256(contents[root+'/network-config.json']).hexdigest()
if case=='ancestor-writable':paths['/var/lib/momo-h5-control'].st_mode|=0o020
if case=='ancestor-symlink':paths[root].st_mode=stat.S_IFLNK|0o777
if case=='helper-user-owned':paths[root+'/cloud-home-linux-proof.mjs'].st_uid=1000
if case=='helper-symlink':paths[root+'/cloud-home-linux-proof.mjs'].st_mode=stat.S_IFLNK|0o444
if case=='helper-hardlink':paths[root+'/cloud-home-linux-proof.mjs'].st_nlink=2
if case=='helper-drift':contents[root+'/cloud-home-linux-proof.mjs']=b'drift'
if case=='config-drift':contents[root+'/network-config.json']+=b' '
if case=='config-writable':paths[root+'/network-config.json'].st_mode|=0o020
if case=='marker-mismatch':contents['/var/lib/momo-fixture-owner.json']=b'{}'
if case=='traversal':root='/var/lib/momo-h5-control/../'+owner
sys.argv=['preflight',root,'cloud-home-linux-proof.mjs',digest,cdigest,'absent',owner,'123','12346','none']
os.lstat=lambda p: paths[p]
builtins.open=lambda p,mode='r':io.BytesIO(contents[p]) if 'b' in mode else io.StringIO(contents[p].decode())
class Evaluated(BaseException):pass
executed=None
def run(file,args,env):
 global executed
 executed={'file':file,'args':args,'env':env};raise Evaluated()
os.execve=run
try:exec(source,{})
except (AssertionError,KeyError):pass
except Evaluated:pass
print(json.dumps(executed))`;

test("root-only control programs compile without executing a privileged operation", () => {
  for (const source of [rootBootstrap, rootExecute, rootRemove]) {
    const result = spawnSync("/usr/bin/python3", ["-c", "import sys;compile(sys.stdin.read(),'fixture-control','exec')"], { input: source, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("root pre-evaluation admits only pinned bytes with a clean explicit environment", () => {
  const result = spawnSync("/usr/bin/python3", ["-c", harness], { input: JSON.stringify({ source: rootExecute, case: "valid" }), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.file, "/usr/local/bin/node");
  assert.deepEqual(observed.env, { PATH: "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" });
  assert.deepEqual(observed.args.slice(2), ["absent", "11111111-1111-4111-8111-111111111111", "123", "12346", "none"]);
});

for (const scenario of ["ancestor-writable", "ancestor-symlink", "helper-user-owned", "helper-symlink", "helper-hardlink", "helper-drift", "config-drift", "config-writable", "marker-mismatch", "traversal"]) {
  test(`root pre-evaluation refuses ${scenario} before evaluating JavaScript`, () => {
    const result = spawnSync("/usr/bin/python3", ["-c", harness], { input: JSON.stringify({ source: rootExecute, case: scenario }), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout), null);
  });
}
