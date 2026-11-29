import { readFileSync } from 'node:fs';
import { encodeFleetPendingObservation } from '../packages/platform-contracts/src/fleet-pending-observation.ts';
import { encodeFleetRegistration } from '../packages/platform-contracts/src/fleet-registration.ts';
import { readFleetRecoveryRequest } from './fleet-recovery-request.ts';
import { readFleetProvisionSourceContext } from './fleet-source-context.ts';
import { readFleetProvisionRootFile, readFleetProvisionPlatformConfiguration } from './fleet-provision-assets.ts';
import { parseFleetPublication, validateFleetPendingProvisionSource } from './fleet-publication.ts';
import { createHash } from 'node:crypto';
import { openFleetProvisionPlatform } from './fleet-provision-platform.ts';
import { withDiagnosticJoin } from './fleet-diagnostic-join.ts';
import { parseFleetParentAdmission, parseFleetReopenRequest, validateFleetWorkerSelector } from './fleet-systemd/reopen-records.ts';
import { systemdProcess, systemdInstaller, systemdRead, systemdBoot } from './fleet-systemd/authority.ts';
import { existingInstallationRecordBytes } from './fleet-systemd/existing-authority.ts';
const refuse=():never=>{throw Error('diagnostic_lease_unavailable');};
export function diagnosticBootMillis(){const t=/^([0-9]+)\.([0-9]{2}) /u.exec(readFileSync('/proc/uptime','ascii'));if(!t)return refuse();const ms=Number(t[1])*1000+Number(t[2])*10;if(!Number.isSafeInteger(ms))return refuse();return ms;}
export async function obtainOriginalDiagnosticLease(childId:string, worker:number, observationHash:string, signal:AbortSignal){
  const {install}=existingInstallationRecordBytes(),activeBytes=systemdRead('/etc/openmausbot/fleet-parent.json',false),active=parseFleetParentAdmission(activeBytes);
  const selectorBytes=systemdRead('/etc/momo-fleet-bootstrap/reopen.json','private',512),selector=parseFleetReopenRequest(selectorBytes);validateFleetWorkerSelector(active,selector);
  const who=systemdProcess(worker),parent=process.ppid;
  const supervised=()=>{signal.throwIfAborted();const now=systemdProcess(worker),monitor=systemdProcess(parent);
    if(selector.purpose!=='diagnostic'||active.installationId!==install.installationId||active.boot!==systemdBoot()||active.helperPid!==parent||process.ppid!==parent||monitor.start!==active.helperStart||monitor.parentPid!==active.pid||monitor.executable!==systemdInstaller||now.start!==who.start||now.parentPid!==active.pid||!systemdRead('/etc/openmausbot/fleet-parent.json',false).equals(activeBytes)||!systemdRead('/etc/momo-fleet-bootstrap/reopen.json','private',512).equals(selectorBytes))refuse();};
  supervised();const intent=await readFleetRecoveryRequest();if(!intent||intent.jobId!==childId||intent.sourceObservationSha256!==observationHash)return refuse();
  const source=await readFleetProvisionSourceContext(intent.sourceOperationId),src=await readFleetProvisionRootFile('/var/lib/openmausbot/.fleet/jobs/'+source.operationId+'.json',8<<20,[0o600n]);
  const original=validateFleetPendingProvisionSource(parseFleetPublication(src)),target=source.seedMetadata;
  const observed=encodeFleetPendingObservation({schemaVersion:1,hostId:source.hostId,generation:source.generation,sourceOperationId:source.operationId,claimId:source.claimId,inputDigest:source.inputDigest,commandDigest:source.commandDigest,workspaceId:target.workspaceId,base:original.publication.base,claim:original.publication.claim,sourcePublicationSha256:createHash('sha256').update(src).digest('hex')},source.credentialRevision);
  if(!observed||observed.digest!==observationHash||source.hostId!==install.hostId||source.generation!==install.generation)return refuse();
  const cfg=await readFleetProvisionPlatformConfiguration(),platform=openFleetProvisionPlatform(cfg,signal);
  let expires=Number.POSITIVE_INFINITY,bootExpires=Number.POSITIVE_INFINITY;
  const current=()=>{supervised();if(Date.now()>=expires||diagnosticBootMillis()+10>=bootExpires)refuse();};
  const shorten=(end:string)=>{const boot=diagnosticBootMillis(),wall=Date.now();expires=Math.min(expires,Date.parse(end));bootExpires=Math.min(bootExpires,boot+expires-wall);if(!Number.isSafeInteger(bootExpires)||!Number.isSafeInteger(expires))refuse();current();};
  return withDiagnosticJoin(async()=>{current();const grant=await platform.client.claim(intent.claimId);current();if(grant.status!=='claimed'||grant.claimId!==intent.claimId||grant.jobId!==childId||grant.credentialRevision!==source.credentialRevision||grant.generation!==source.generation)return refuse();
    const registration=encodeFleetRegistration(grant.input);if(!registration||registration.digest!==grant.inputDigest||registration.input.action!=='recover'||registration.input.sourceOperationId!==source.operationId||registration.input.sourceObservationSha256!==observed.digest||registration.input.expectedRevision!==2||registration.input.hostId!==source.hostId||registration.input.workspaceIds.length!==1||registration.input.workspaceIds[0]!==target.workspaceId)return refuse();
    shorten(grant.expiresAt);const seed=await platform.client.deliverRecoverySeed(childId,{claimId:grant.claimId,inputDigest:grant.inputDigest,workspaceId:target.workspaceId,sourceOperationId:source.operationId,sourceObservationSha256:observed.digest},{hostId:source.hostId,generation:source.generation,credentialRevision:source.credentialRevision,sourceClaimId:source.claimId,sourceInputDigest:source.inputDigest,sourceCommandDigest:source.commandDigest,sourcePublicationSha256:observed.input.sourcePublicationSha256,leaseExpiresAt:grant.expiresAt,workspaceSlug:target.workspaceSlug,publicOrigin:target.publicOrigin,createdAt:target.createdAt});shorten(seed.expiresAt);
    if(seed.metadata.provision.bindingId===target.bindingId||seed.metadata.provision.credentialRef===target.credentialRef)return refuse();current();return {grant,seed,expires,bootExpires};
  },()=>platform.close(),current);
}
