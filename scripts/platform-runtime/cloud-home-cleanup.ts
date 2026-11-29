import { connect } from "node:net";

export function cloudPidAbsent(pid: number, probe = process.kill): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { probe(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException)?.code === "ESRCH"; }
}

export function cloudPortClosed(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (closed: boolean) => { socket.destroy(); resolve(closed); };
    socket.once("connect", () => finish(false));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
    socket.setTimeout(1000, () => finish(false));
  });
}
