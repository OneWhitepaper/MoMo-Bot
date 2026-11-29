import {measureDiagnosticPrivateMaterial} from './fleet-recovery-private-assets.ts';
import {diagnosticLoader} from './fleet-diagnostic-loader.ts';
import {diagnosticBootMillis} from './fleet-diagnostic-lease.ts';
import {encodeFleetRecoverySeedMetadata} from '../packages/platform-contracts/src/fleet-recovery-seed.ts';
import {readFleetRecoveryRequest} from './fleet-recovery-request.ts';
import {parseFleetReopenRequest,validateFleetWorkerSelector} from './fleet-systemd/reopen-records.ts';
import {existingInstallationRecordBytes} from './fleet-systemd/existing-authority.ts';
import {gateInstallPin} from './fleet-diagnostic-gate-identity.ts';
import {readlinkSync,lstatSync,readdirSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import {parseFleetPublication,serializeFleetPublication} from './fleet-publication.ts';
import {parseFleetRegistryV2} from './fleet-registry.ts';
import {readFleetProvisionRootFile,readFleetProvisionPlatformConfiguration,renderFleetColdTemplates} from './fleet-provision-assets.ts';
import {readFleetProvisionSourceContext,reconstructFleetProvisionSourceCommand} from './fleet-source-context.ts';
import {parseFleetParentAdmission} from './fleet-systemd/reopen-records.ts';
import {systemdBoot,systemdProcess,systemdRead,systemdInstaller} from './fleet-systemd/authority.ts';
import {checkEffectChain,evidenceDigest,openEffectDirectory} from './fleet-diagnostic-evidence.ts';
import {byteDigest,transformPin} from './fleet-diagnostic-transition.ts';
import {verifyDiagnosticRuntime} from './fleet-diagnostic-runtime.ts';
import {deriveDiagnosticFragment,diagnosticDropIns} from './fleet-diagnostic-fragment.ts';
import {networkRules} from './fleet-diagnostic-network.ts';
import {readDiagnosticNamespace} from './fleet-diagnostic-netns.ts';
import {measureExistingFleetStartupFence} from './fleet-startup-fence.ts';
import {readClosedDiagnosticSite} from './fleet-diagnostic-route.ts';
import {bindDiagnosticPublication} from './fleet-diagnostic-publication.ts';
const fail=():never=>{throw Error('diagnostic_independent_evidence_conflict');};
type S=Awaited<ReturnType<typeof import('./fleet-diagnostic-transition.ts').measureTransition>>['identity'];
export async function independentlyMeasure(input:{child:string;worker:number;sequence:number;publication:string;effect:string;expires:number;bootExpires:number;grant:string;seed:string;tokenHash:string},action:'check'|'publish',signal:AbortSignal){
 if(!/^[0-9a-f-]{36}$/u.test(input.child)||![5,7,9,11].includes(input.sequence)||!Number.isSafeInteger(input.worker)||input.worker<2)fail();
 const bytes=await readFleetProvisionRootFile('/var/lib/openmausbot/.fleet/jobs/'+input.child+'.json',8<<20,[0o600n]);const child=parseFleetPublication(bytes),cmd=child.record.command,cp=child.record.checkpoints;
 if(bytes.toString()!==serializeFleetPublication(child)||byteDigest(bytes)!==input.publication||child.publication.phase!=='claimed'||child.record.status!=='running'||cmd.kind!=='remote'||cmd.action!=='recover'||cmd.operationId!==input.child||cp.length!==input.sequence||cp.at(-1)?.evidenceSha256!==input.effect)return fail();
 const activeBytes=systemdRead('/etc/openmausbot/fleet-parent.json',false),active=parseFleetParentAdmission(activeBytes),store=openEffectDirectory(input.child);
 try{
 const {install}=existingInstallationRecordBytes();if(active.installationId!==install.installationId)fail();
 const selector=parseFleetReopenRequest(systemdRead('/etc/momo-fleet-bootstrap/reopen.json','private',512));validateFleetWorkerSelector(active,selector);if(selector.purpose!=='diagnostic')fail();
 const identity=store.read(5).body as S;if(input.expires!==identity.expires||input.grant!==identity.grant||input.seed!==identity.seed)fail();checkEffectChain(cp,identity.sourcePublication,store);
 const current=()=>{signal.throwIfAborted();const w=systemdProcess(input.worker),p=systemdProcess(active.pid),m=systemdProcess(active.helperPid);if(active.boot!==systemdBoot()||Date.now()>=identity.expires||diagnosticBootMillis()+10>=input.bootExpires||!systemdRead('/etc/momo-fleet-bootstrap/reopen.json','private',512).equals(Buffer.from(JSON.stringify(selector)+'\n'))||!systemdRead('/var/lib/openmausbot/.fleet/jobs/'+input.child+'.json',false,8<<20).equals(bytes)||w.start!==identity.worker.start||w.pid!==identity.worker.pid||w.parentPid!==active.pid||m.start!==active.helperStart||m.parentPid!==active.pid||m.executable!==systemdInstaller||p.start!==active.start||p.parentPid!==1||!systemdRead('/etc/openmausbot/fleet-parent.json',false).equals(activeBytes))fail();}; current();
 const source=await readFleetProvisionSourceContext(cmd.sourceOperationId),original=reconstructFleetProvisionSourceCommand(source),registryRaw=await readFleetProvisionRootFile('/etc/openmausbot/fleet.json',8<<20,[0o600n]),registry=parseFleetRegistryV2(registryRaw.toString());
 const row=registry.workspaces[identity.slug],r=row?.reservation;if(!r||row?.activeJobId!==cmd.operationId||registry.recoveryRequiredJobId!==cmd.operationId||registry.hostId!==identity.host||registry.generation!==identity.generation||r.workspaceId!==identity.workspace||r.uid!==identity.uid||r.gid!==identity.gid||r.port!==identity.port||r.webhookPort!==identity.webhook||registryRaw.length<1||byteDigest(registryRaw)!==identity.registry)return fail();
 const src=await readFleetProvisionRootFile('/var/lib/openmausbot/.fleet/jobs/'+source.operationId+'.json',8<<20,[0o600n]);if(byteDigest(src)!==identity.sourcePublication||source.commandDigest!==identity.sourceCommand||identity.source!==source.operationId||identity.child!==cmd.operationId||identity.childCommand!==child.record.inputSha256||cmd.sourceObservationSha256!==identity.observation||cmd.recoverySeedSha256!==identity.seed||cmd.recoverySeedRef!==identity.seedRef||active.boot!==identity.boot||identity.parent.pid!==active.pid||identity.parent.start!==active.start||identity.monitor.pid!==active.helperPid||identity.monitor.start!==active.helperStart||identity.owner!==byteDigest(activeBytes)||!same(identity.gateImage,gateInstallPin()))fail();
 const req=await readFleetRecoveryRequest(),target=source.seedMetadata;
 if(!req||req.claimId!==identity.claim||req.jobId!==identity.child||req.sourceOperationId!==identity.source||req.sourceObservationSha256!==identity.observation||identity.revision!==source.credentialRevision||identity.hostFence!==evidenceDigest({registry:identity.registry,policy:'inet openmausbot'}))fail();
 const encoded=encodeFleetRecoverySeedMetadata({schemaVersion:1,hostId:source.hostId,generation:source.generation,credentialRevision:source.credentialRevision,jobId:cmd.operationId,claimId:identity.claim,inputDigest:identity.grant,expectedRevision:2,sourceOperationId:source.operationId,sourceObservationSha256:cmd.sourceObservationSha256,sourceClaimId:source.claimId,sourceInputDigest:source.inputDigest,sourceCommandDigest:source.commandDigest,sourcePublicationSha256:byteDigest(src),provision:{bindingId:identity.binding,workspaceId:r.workspaceId,workspaceSlug:r.slug,publicOrigin:target.publicOrigin,createdAt:target.createdAt,credentialRef:cmd.recoverySeedRef,revision:identity.materialRevision}});
 if(encoded?.digest!==cmd.recoverySeedSha256||identity.binding===target.bindingId||cmd.recoverySeedRef===target.credentialRef)fail();
 const qualified=await verifyDiagnosticRuntime(original.release,current);if(await diagnosticLoader(qualified.sha256,current)!==identity.loader)fail();const receipt=JSON.parse((await readFleetProvisionRootFile(`/etc/momo-fleet-bootstrap/diagnostic-releases/${qualified.sha256}.json`,4096,[0o400n])).toString());const files=receipt.files;
 if(!same(identity.release,{version:qualified.version,architecture:qualified.architecture,sourceCommit:qualified.sourceCommit,buildId:qualified.buildId,archive:qualified.sha256,manifest:receipt.manifestSha256,qualified:receipt.qualifiedEvidenceSha256,node:files['runtime/node'],cli:files['payload/node_modules/momobot/cli.js'],index:files['payload/node_modules/momobot/dist-server/index.js'],entry:files['payload/node_modules/momobot/dist-server/openmausbot.js']}))fail();
 const cfg=await readFleetProvisionPlatformConfiguration(),expected=renderFleetColdTemplates(original,r,{...source.seedMetadata,bindingId:identity.binding},cfg.platformOrigin);const stage='/etc/openmausbot/prepared/'+r.slug;
 const fragment=deriveDiagnosticFragment(r,{unit:(await readFleetProvisionRootFile(stage+'/unit.service',65536,[0o400n])).toString(),selection:(await readFleetProvisionRootFile(stage+'/90-momo-release.conf',65536,[0o400n])).toString()},expected);const unit=`openmausbot@${r.slug}.service`;
 const inv=evidenceDigest([`/etc/systemd/system/${unit}`,...diagnosticDropIns.map(n=>`/etc/systemd/system/${unit}.d/${n}`)]);
 if(identity.transform!=='cold-to-gated-named-v2'||identity.transformSha256!==transformPin||identity.sourceUnit!==fragment.sourceUnitSha256||identity.derivedUnit!==fragment.unitSha256||identity.selection!==fragment.selectionSha256||identity.isolation!==fragment.isolationSha256||identity.gate!==fragment.gateSha256||identity.inventory!==inv||identity.policy!==byteDigest(networkRules(r).listing)||!same(readdirSync(stage).sort(),['90-momo-release.conf','unit.service']))fail();
 const env=await readFleetProvisionRootFile(`/etc/openmausbot/instances/${r.slug}.env`,65536,[0o600n]),site=await readFleetProvisionRootFile(`/etc/caddy/omb.d/${r.slug}.caddy`,65536,[0o644n]);if(env.toString()!==expected.environment||site.toString()!==expected.site||identity.privateAssets!==evidenceDigest({environment:byteDigest(expected.environment),runtime:input.tokenHash,site:byteDigest(expected.site),health:expected.healthIdentity}))fail();
 measureDiagnosticPrivateMaterial(r,expected.healthIdentity,input.tokenHash);current();
 await measureExistingFleetStartupFence(registryRaw.toString(),signal,current);await readClosedDiagnosticSite(source.seedMetadata.publicOrigin,signal,current,identity.siteTrust);
 if(input.sequence>=7){const n=await readDiagnosticNamespace(r,signal,current),expectedNs=store.read(6).body;if(!same(expectedNs,{device:n.device,inode:n.inode,linksRoutes:n.linksRoutes,policy:identity.policy}))fail();}
 current();const path='/etc/systemd/system';const pub=bindDiagnosticPublication(path,0,r,fragment);try{if(action==='publish'){if(input.sequence!==7)fail();pub.publish(current);}if(input.sequence>=9||action==='publish')pub.read();}finally{pub.close();}
 const mask=lstatSync(path+'/openmausbot@.service');if(!mask.isSymbolicLink()||mask.uid!==0||mask.gid!==0||readlinkSync(path+'/openmausbot@.service')!=='/dev/null')fail();current();return {current,identity,r,fragment,unit,source,scope:evidenceDigest(store.read(5)),snapshot:input.publication};
 }finally{store.close();}
}
