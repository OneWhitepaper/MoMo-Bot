import { lookup } from "node:dns";
import type { EventEmitter } from "node:events";
import { Agent, request } from "node:https";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { createFleetPlatformClient } from "./fleet-platform-client.ts";
import type { readFleetProvisionPlatformConfiguration } from "./fleet-provision-assets.ts";

type TransportHandle = Pick<EventEmitter, "once"> & { destroy(): unknown };

class FleetHttpsAgent extends Agent {
  private readonly handles = new Set<TransportHandle>();
  private pendingLookups = 0;
  private closeError: unknown;
  private release!: () => void;
  private idle: Promise<void> | undefined;
  private joined: Promise<void> | undefined;

  private releaseWhenIdle() {
    if (this.handles.size === 0 && this.pendingLookups === 0 && this.idle) {
      this.idle = undefined;
      this.release();
    }
  }

  async issue(signal: AbortSignal, send: () => void) {
    while (this.idle && !this.joined) await this.idle;
    if (this.joined) throw new Error("Fleet platform transport unavailable");
    signal.throwIfAborted();
    this.idle = new Promise<void>(resolve => { this.release = resolve; });
    try { send(); }
    catch (error) { this.destroyActive(); throw error; }
    finally { this.releaseWhenIdle(); }
  }

  track(handle: TransportHandle) {
    this.handles.add(handle);
    handle.once("error", error => { if (this.joined) this.closeError ??= error; });
    handle.once("close", hadError => {
      if (this.joined && hadError === true) this.closeError ??= new Error("Fleet platform transport closed with an error");
      this.handles.delete(handle);
      this.releaseWhenIdle();
    });
    if (this.joined) handle.destroy();
  }

  private readonly lookup: LookupFunction = (hostname, options, callback) => {
    this.pendingLookups++;
    const complete = () => { this.pendingLookups--; this.releaseWhenIdle(); };
    try {
      lookup(hostname, options, (...result) => {
        try { callback(...result); } finally { complete(); }
      });
    } catch (error) { complete(); throw error; }
  };

  override createConnection(...[options, callback]: Parameters<Agent["createConnection"]>) {
    // Node 24 can destroy a request before assigning its socket or emitting the request's socket event.
    const socket = super.createConnection({ ...options, lookup: this.lookup }, callback);
    if (socket) this.track(socket);
    return socket;
  }

  private destroyActive() {
    for (const handle of this.handles) handle.destroy();
  }

  close() {
    if (!this.joined) {
      this.joined = (this.idle ?? Promise.resolve()).then(() => { if (this.closeError !== undefined) throw this.closeError; });
      this.destroyActive();
    }
    return this.joined;
  }
}

export function openFleetProvisionPlatform(configuration: Awaited<ReturnType<typeof readFleetProvisionPlatformConfiguration>>, lifetime: AbortSignal) {
  const agent = new FleetHttpsAgent({ keepAlive: false, maxSockets: 1, ca: configuration.caCertificate });
  const fetchImpl: typeof fetch = (input, init) => new Promise((resolve, reject) => {
    const url = new URL(String(input));
    if (url.origin !== configuration.platformOrigin || init?.method !== "POST" || typeof init.body !== "string") {
      reject(new Error("Fleet platform transport unavailable")); return;
    }
    const body = init.body;
    const signal = init.signal ? AbortSignal.any([lifetime, init.signal]) : lifetime;
    void agent.issue(signal, () => {
      const outgoing = request(url, { method: "POST", headers: Object.fromEntries(new Headers(init.headers)), agent, signal, maxHeaderSize: 16384 }, response => {
        agent.track(response);
        try {
          const headers = new Headers();
          for (let index = 0; index < response.rawHeaders.length; index += 2) headers.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!);
          const status = response.statusCode!;
          const body = status === 204 || status === 205 || status === 304 ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>;
          const result = new Response(body, { status, headers });
          if (body === null) response.destroy();
          resolve(result);
        } catch (error) {
          response.destroy();
          reject(error);
        }
      });
      outgoing.once("error", reject);
      agent.track(outgoing);
      outgoing.end(body);
    }).catch(reject);
  });
  return Object.freeze({ client: createFleetPlatformClient({ ...configuration, fetchImpl }), close: () => agent.close() });
}
