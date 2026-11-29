type Entry={phase:string;workspaceId:string|null;sequence:number;outcome:string};
const pairs=['provision_private_assets','startup_fence','diagnostic_network','diagnostic_unit','diagnostic_start','diagnostic_identity'] as const;
export function validDiagnosticRecoveryPrefix(entries:readonly Entry[],workspaceId:string,materialRecovery:boolean){
  return entries.length<=(materialRecovery?12:2)&&entries.every((entry,i)=>entry.workspaceId===workspaceId&&entry.sequence===i+1&&entry.phase===pairs[Math.floor(i/2)]&&(i%2===0?entry.outcome==='started':entry.outcome==='confirmed'||i===entries.length-1&&entry.outcome==='unknown'));
}
