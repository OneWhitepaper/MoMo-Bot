import {acceptedDiagnosticPackage} from './fleet-diagnostic-package.ts';
import {isDeepStrictEqual as same} from 'node:util';
import {createHash} from 'node:crypto';
import {readFleetProvisionRootFile,verifyFleetProvisionRelease} from './fleet-provision-assets.ts';
const block=():never=>{throw Error('diagnostic_runtime_unqualified');};
const files=['runtime/node','payload/node_modules/momobot/cli.js','payload/node_modules/momobot/dist-server/index.js','payload/node_modules/momobot/dist-server/openmausbot.js'];
type Pin={version:string;architecture:string;sourceCommit:string;buildId:string;sha256:string};
export function validateDiagnosticRuntimeReceipt(pin:Pin,manifest:string,measured:Record<string,string>,receipt:unknown) {
  if(!same(pin,acceptedDiagnosticPackage.release)||manifest!==acceptedDiagnosticPackage.manifestSha256||!same(measured,acceptedDiagnosticPackage.files))block();
  if(!receipt||typeof receipt!=='object')return block();const r=receipt as Record<string,unknown>;
  if(!same(Object.keys(r).sort(),['files','manifestSha256','qualifiedEvidenceSha256','release','schemaVersion','scope'])||r.schemaVersion!==1||r.scope!=='fleet-diagnostic-identity-v1'||!same(r.release,pin)||! /^[0-9a-f]{64}$/u.test(manifest)||r.manifestSha256!==manifest||!same(Object.keys(measured).sort(),files.slice().sort())||!Object.values(measured).every(s=>/^[0-9a-f]{64}$/u.test(s))||!same(r.files,measured)||r.qualifiedEvidenceSha256!==acceptedDiagnosticPackage.qualifiedEvidenceSha256)block();
}
export async function verifyDiagnosticRuntime(input:unknown,check:()=>void) {
  check();const release=await verifyFleetProvisionRelease(input);check();
  const {version,architecture,sourceCommit,buildId,sha256}=release,pin={version,architecture,sourceCommit,buildId,sha256};const root=`/opt/momo/releases/${version}-${sha256}`;
  const bytes=await readFleetProvisionRootFile(`/etc/momo-fleet-bootstrap/diagnostic-releases/${sha256}.json`,4096,[0o400n]);check();
  const text=bytes.toString('utf8'),receipt:unknown=JSON.parse(text);if(text!==JSON.stringify(receipt)+'\n')block();
  const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
  const manifest=sha(await readFleetProvisionRootFile(root+'/manifest.json',64*1024*1024,[0o644n]));check();
  const measured:Record<string,string>={};for(const file of files){measured[file]=sha(await readFleetProvisionRootFile(root+'/'+file,512*1024*1024,[0o644n,0o755n]));check();}
  validateDiagnosticRuntimeReceipt(pin,manifest,measured,receipt);check();return pin;
}
