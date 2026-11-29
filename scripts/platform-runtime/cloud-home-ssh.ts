export function cloudHomeSshArguments(config: string, host: string) {
  const dedicated = ["-F", config, "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ControlPersist=no", "-o", "BatchMode=yes"];
  const short = [...dedicated, "-o", "ClearAllForwardings=yes"];
  return {
    command: (command: string) => [...short, host, command],
    copy: (paths: readonly [string, string]) => [...short, ...paths],
    forward: (kind: "-L" | "-R", forwards: readonly string[], command: string) => [
      ...dedicated, "-o", "ExitOnForwardFailure=yes", ...forwards.flatMap(forward => [kind, forward]), host, command,
    ],
  };
}
