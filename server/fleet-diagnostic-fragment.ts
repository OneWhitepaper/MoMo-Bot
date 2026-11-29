import { createHash } from 'node:crypto';
import { serviceIsolation } from './fleet-diagnostic-network.ts';

type R=Parameters<typeof serviceIsolation>[0];
const digest=(bytes:string)=>createHash('sha256').update(bytes).digest('hex');
export const gateInstallPath='/usr/libexec/momo-fleet/diagnostic-gate-v1';
export const gateExecutable='/opt/openmausbot/fleet/server/native/fleet-systemd/linux-arm64-gnu/fleet-diagnostic-gate';
export const diagnosticDropIns=['90-momo-release.conf','95-momo-diagnostic.conf','99-momo-exec-gate.conf'] as const;
const fail=():never=>{throw Error('diagnostic_fragment_conflict');};
export function deriveDiagnosticFragment(r:R,staged:{unit:string;selection:string},expected:{unit:string;selection:string}) {
  if(staged.unit!==expected.unit||staged.selection!==expected.selection)fail();
  const lines=staged.unit.split('\n');
  const legacy=['After=network-online.target openmausbot-fence.service','Requires=openmausbot-fence.service'];
  if(lines[0]!=='[Unit]'||lines[1]!=='Description=MoMo workspace %i'||lines[2]!==legacy[0]||lines[3]!==legacy[1]||lines[4]!==''||lines[5]!=='[Service]'||lines.slice(6).some(line=>line.startsWith('[')||line.includes('openmausbot-fence.service')))fail();
  const unit=[...lines.slice(0,2),...lines.slice(4)].join('\n'),selection=staged.selection,isolation=serviceIsolation(r);
  const gate=['[Service]','ExecStart=',`ExecStart=${gateInstallPath} ${r.slug}`,'OpenFile=',`OpenFile=/run/momo-fleet-diagnostic/${r.slug}.sock:momo-launch-v1`,'Restart=no',''].join('\n');
  return {unit,selection,isolation,gate,gateSha256:digest(gate),sourceUnitSha256:digest(staged.unit),unitSha256:digest(unit),selectionSha256:digest(selection),isolationSha256:digest(isolation)};
}
