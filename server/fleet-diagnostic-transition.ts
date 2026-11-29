import {closedSiteTrustIdentity} from './fleet-diagnostic-route.ts';
import {diagnosticLoader} from './fleet-diagnostic-loader.ts';
import {gateInstallPin} from './fleet-diagnostic-gate-identity.ts';
import {createHash} from 'node:crypto';
import {readFileSync,lstatSync} from 'node:fs';
import {evidenceDigest} from './fleet-diagnostic-evidence.ts';
import {deriveDiagnosticFragment,diagnosticDropIns} from './fleet-diagnostic-fragment.ts';
import {networkRules,namespaceName} from './fleet-diagnostic-network.ts';
import {readFleetProvisionRootFile} from './fleet-provision-assets.ts';
import {renderFleetRecoveryAssets,type FleetRecoveryAssetInput} from './fleet-recovery-assets.ts';
import {verifyDiagnosticRuntime} from './fleet-diagnostic-runtime.ts';
import {reconstructFleetProvisionSourceCommand} from './fleet-source-context.ts';
import {createFleetCommandIdentity} from './fleet-journal.ts';
import {parseFleetRegistryV2} from './fleet-registry.ts';
import {parseFleetParentAdmission} from './fleet-systemd/reopen-records.ts';
import {systemdBoot,systemdProcess,systemdRead} from './fleet-systemd/authority.ts';
export const byteDigest=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
export const transformPin=byteDigest('momo.fleet.named-diagnostic-transform.v2\nremove-whole-directives:After=network-online.target openmausbot-fence.service\nRequires=openmausbot-fence.service\nkeep-selection:90-momo-release.conf\nadd-isolation:95-momo-diagnostic.conf\nadd-gate:99-momo-exec-gate.conf\n');
const invalid=():never=>{throw Error('diagnostic_transition_conflict');};
export async function measureTransition(input:FleetRecoveryAssetInput,registry:string,expires:number,check:()=>void){
 const {source,seed,command,reservation:r}=input;const guard=()=>{check();if(!Number.isSafeInteger(expires)||Date.now()>=expires)invalid();};guard();
 const activeBytes=systemdRead('/etc/openmausbot/fleet-parent.json',false),active=parseFleetParentAdmission(activeBytes),worker=systemdProcess(process.pid);if(active.pid!==worker.parentPid||!worker.start||active.boot!==systemdBoot()||!process.connected)invalid();
 const row=parseFleetRegistryV2(registry).workspaces[r.slug];if(row?.activeJobId!==command.operationId||row.reservation.workspaceId!==r.workspaceId)invalid();
 const original=reconstructFleetProvisionSourceCommand(source),assets=renderFleetRecoveryAssets(input).next;
 const root='/etc/openmausbot/prepared/'+r.slug,unit=(await readFleetProvisionRootFile(root+'/unit.service',65536,[0o400n])).toString();guard();
 const selection=(await readFleetProvisionRootFile(root+'/90-momo-release.conf',65536,[0o400n])).toString();guard();
 const fragment=deriveDiagnosticFragment(r,{unit,selection},assets),release=await verifyDiagnosticRuntime(original.release,guard);guard();
 const {version,architecture,sourceCommit,buildId,sha256}=release;
 const receipt=await readFleetProvisionRootFile(`/etc/momo-fleet-bootstrap/diagnostic-releases/${sha256}.json`,4096,[0o400n]);guard();
 const q=JSON.parse(receipt.toString()),files=q.files,registryDigest=byteDigest(registry),layout=networkRules(r);
 const t={host:source.hostId,generation:source.generation,revision:source.credentialRevision,source:source.operationId,child:command.operationId,sourceCommand:source.commandDigest,sourcePublication:seed.metadata.sourcePublicationSha256,observation:command.sourceObservationSha256,childCommand:createFleetCommandIdentity(command).inputSha256,claim:seed.metadata.claimId,grant:seed.metadata.inputDigest,seed:seed.materialSha256,seedRef:command.recoverySeedRef,materialRevision:seed.metadata.provision.revision,expires,workspace:r.workspaceId,binding:seed.metadata.provision.bindingId,slug:r.slug,uid:r.uid,gid:r.gid,port:r.port,webhook:r.webhookPort,registry:registryDigest,boot:active.boot,parent:{pid:active.pid,start:active.start},worker:{pid:process.pid,start:worker.start},monitor:{pid:active.helperPid,start:active.helperStart},owner:byteDigest(activeBytes),siteTrust:await closedSiteTrustIdentity(source.seedMetadata.publicOrigin,guard),gateImage:gateInstallPin(),loader:await diagnosticLoader(sha256,guard),release:{version,architecture,sourceCommit,buildId,archive:sha256,manifest:q.manifestSha256,qualified:q.qualifiedEvidenceSha256,node:files['runtime/node'],cli:files['payload/node_modules/momobot/cli.js'],index:files['payload/node_modules/momobot/dist-server/index.js'],entry:files['payload/node_modules/momobot/dist-server/openmausbot.js']},privateAssets:evidenceDigest({environment:byteDigest(assets.environment),runtime:byteDigest(assets.runtimeToken),site:byteDigest(assets.site),health:assets.healthIdentity}),sourceUnit:fragment.sourceUnitSha256,derivedUnit:fragment.unitSha256,selection:fragment.selectionSha256,isolation:fragment.isolationSha256,gate:fragment.gateSha256,inventory:evidenceDigest([`/etc/systemd/system/openmausbot@${r.slug}.service`,...diagnosticDropIns.map(name=>`/etc/systemd/system/openmausbot@${r.slug}.service.d/${name}`)]),transform:'cold-to-gated-named-v2' as const,transformSha256:transformPin,policy:byteDigest(layout.listing),hostFence:evidenceDigest({registry:registryDigest,policy:'inet openmausbot'})};
 guard();return {identity:t,fragment,assets,release};
}
export function observeNamespaceIdentity(r:Parameters<typeof namespaceName>[0],observed:string,linksRoutes:string){
 const name=namespaceName(r),s=lstatSync('/run/netns/'+name,{bigint:true}),host=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();if(observed!==`net:[${s.ino}]`||host!==systemdBoot()||s.uid!==0n||s.gid!==0n)invalid();return{device:String(s.dev),inode:String(s.ino),policy:byteDigest(networkRules(r).listing),linksRoutes};
}
