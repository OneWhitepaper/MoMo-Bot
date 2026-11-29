# Fleet: many workspaces on one server

MoMo now reuses the original Fleet planner, CLI executor and root Unix-socket
agent for isolated learning and integration. Original create, member,
suspend/resume, explicit delete and list entry points are restored. The HTTP
bridge requires both admin session scope and the original live `admin`
entitlement. No valid licence has been supplied, so enterprise UI and hosted
sign-in remain unavailable. `fleet upgrade` refuses until an explicit fixed
MoMo release is connected; it does not install the upstream latest package.

See [original enterprise reuse](momo-original-enterprise-reuse.md) for the
current scope, configuration, evidence and outstanding full-flow conditions.
The original executor accepts only its v1 layout and refuses MoMo v2 registry
and installation markers. Preserve those existing installations separately.

The separate `fleet inspect-store` entry accepts no options and only observes
fixed host state. Its result is `unavailable/reason` or
`observed/bootstrap/content`; `closed` describes content, not readiness to
write, recover or start services. See [MoMo Fleet store observation](momo-fleet-store.md)
for its exact artifact requirements, evidence and remaining qualification.

## Sub-features

The restored implementation contains the following inherited operations.
Code and fixture coverage do not establish full Linux deployment acceptance:

- Initialisation: template unit, loopback fence and its unit, workspace
  folders, registry and Caddy import, once per server.
- Creation: a workspace with its own OS user and private data, seeded sign-in
  list, brand, provider credential and cap, fenced ports, service enablement,
  site block and health wait.
- Membership and provider changes, suspension, resumption, listing, explicit
  deletion with optional data retention, and listing live service state.
  Fixed MoMo upgrades remain disconnected.
- Plans represented as fixed argument lists rather than shell strings, with
  tenant file steps executed after dropping privileges. Retained plan data
  is not a root-shell recipe. Dry-run prints plans with private file contents
  omitted.

## User path

The intended hosted path is an operator provisioning a workspace and giving
its admin `https://<name>.<domain>` for sign-in. The full hosted path remains
unverified and blocked by the missing licence and compatible identity service.
For a single MoMo server, use the separately documented
[private-tarball installation](../self-hosting.md#with-node-a-private-tarball)
or [reviewed source checkout](../self-hosting.md#from-source). Those instructions
do not imply that a public MoMo package or a qualified Fleet release exists.

## Driving it

The following explicit selection covers the reused planners, executor and
agent with temporary homes, recorded OS dependencies and Unix sockets:

```sh
pnpm exec vitest run server/fleet.test.ts server/fleet-cli.test.ts server/fleet-cli-filesystem.test.ts server/fleet-agent.test.ts server/cli.test.ts
```

`server/fleet.test.ts` checks rendered units, fences, Caddy blocks, environment
and configuration data, name/port rules and plan argument ordering. These are
pure planning assertions, not executions of the resulting service operations.

The CLI suites cover root and dry-run boundaries, original execution order,
private output handling, tenant I/O and failed-create reservation. The agent
suite covers finite operations, socket mode, queued mutations and v2 layout
refusal. The original restored tests were preserved alongside byte backups of
the earlier unavailable-entry tests. The inspector's existing evidence remains
separate; its tests do not qualify the executor's Linux operations.

## Recovery and boundaries

Writable-store, lifecycle and recovery qualification remain open. In
particular, existing and queued writers must be retired, parent/install state
must be durably established, and predecessor termination must be demonstrated;
acquiring a lock does not prove another process has exited. The read-only
inspector does not install a missing layout or lock and cannot establish
quiescence after its native read interval.

The inherited operational requirements below remain outstanding acceptance
criteria for later production qualification; they are not guarantees of the
restored implementation. They do not require resuming the paused replacement
infrastructure before the isolated learning demonstration:

- Coordinate agent and direct CLI mutations across processes, reserve names
  and ports before account creation, and persist each transition before its
  external effects. `provisioning` and `error` require explicit recovery and
  do not establish that a service stopped.
- Retention must preserve the nologin account, home, name, ports and fence
  while removing the site, environment and service enablement. Prevent UID or
  retained-home reuse; require explicit destructive deletion.
- Refuse residual home, environment, site and unit-limit paths, including
  broken symlinks. Reinitialisation must preserve allocation, operator
  identity and existing fences unless explicitly changed.
- Drop supplementary groups, gid and uid before tenant file access; use
  bounded children and descriptor validation. The inherited usage contract
  reads only the current UTC month's regular, single-link ledger, bounded to
  4 MiB and five seconds, returning only aggregates. Unsafe reads must produce
  unavailable/null totals rather than a false zero. Tenant ledgers remain
  self-reported and cannot serve as trusted model billing.
- Seed only an HTTPS portal origin and its exact per-workspace gateway, with
  a scoped credential. A root-owned environment file does not conceal its
  values from the tenant process that receives them.

Offline planner/refusal tests and separate read-only Linux diagnostics do not
qualify tenant isolation, privilege transitions, durable writing, rolling
upgrades, power-loss recovery or cleanup after interrupted lifecycle changes.

## A real server

Use a disposable Linux guest and an explicit current MoMo build. The acceptance
outline below is still not a claim that every flow has passed.
Do not substitute the upstream npm package for that artifact.

1. Record the exact Linux, systemd, nftables and Caddy environment, artifact
   digest and synthetic DNS/credentials used for the isolated run.
2. Verify initialisation, fence activation and the intended service ordering.
3. Provision synthetic `alpha` and `beta` workspaces and verify their HTTPS
   entry, sign-in and cap configuration.
4. Verify that `omb-alpha` cannot reach beta's loopback ports or read
   `/var/lib/openmausbot/beta`, while the intended operator can perform its
   permitted checks. These legacy names are compatibility identifiers.
5. Verify member addition, chat-only scope and subsequent revocation.
6. Verify suspension stops access and resumption restores it.
7. Verify an explicitly selected MoMo version rolls out in the intended order,
   including failure/rollback, then verify retention and full deletion.

Keep dated evidence of actual execution and cleanup. None of these lifecycle
acceptance steps follows from successful store observation.
