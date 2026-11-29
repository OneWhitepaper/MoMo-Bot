# Workspaces screen and the fleet agent

MoMo's Fleet backend is currently unavailable. Requests that reach the
`/api/fleet` handler receive HTTP 503; authentication and admin-scope checks
still apply before that handler. The agent refuses startup. The retained
Installations UI and its fixture data do not demonstrate a running Fleet.
See [MoMo Fleet store observation](momo-fleet-store.md) for the separate,
read-only inspector and its limits.

## Sub-features

The inherited scope includes a root agent on an operator-only Unix socket,
audit records, and Settings → Installations with state, monthly usage,
creation, members, pause/resume, retained/full deletion and rolling upgrades.
These remain replacement acceptance targets; the current agent does not bind
a socket or execute operations.

The renderer requires both an active Fleet runtime capability and
`config.fleet.available === true`. Its source retains forms and action
handlers, but those do not make the backend available. Where rendered, the
list refreshes on mount or a changed load callback, an explicit Refresh
click, and a successful action callback. There is no periodic polling timer.
Refresh reads the list; it does not install a software update. The retained
Upgrade all handler calls the currently unavailable Fleet endpoint.

## Driving it

The explicit offline test selection for these boundaries is:

```sh
pnpm exec vitest run server/fleet-agent.test.ts server/fleet-cli.test.ts server/fleet-cli-filesystem.test.ts server/fleet.test.ts src/components/WorkspacesSection.test.ts server/request-auth.test.ts
```

The agent and CLI tests check refusal before dependencies, secrets, socket
creation, child processes or audit writes. Owned temporary filesystem fixtures
check unchanged sentinel files and preserved/absent socket paths. They do not
start a working agent or drive a successful workspace lifecycle.

The planner tests inspect generated data. The renderer tests use static
markup and synthetic capability/workspace values to check visibility, state,
usage and permitted action buttons. The auth tests check the admin scope for
Fleet requests. These checks do not demonstrate successful HTTP Fleet writes,
browser-driven forms or deployment. The current HTTP 503 behavior is defined
in `server/routes/status.ts`.

## Not proven here

A future lifecycle acceptance run must use a qualified MoMo artifact and a
disposable Linux environment with real service identities, systemd, nftables
and Caddy. The inherited targets include an operator-only socket (historically
`/run/openmausbot/fleet.sock`, `root:<operator>`, mode 660), member changes,
pause/resume and per-action audit records (historically
`/var/log/openmausbot/fleet.jsonl`). Verify non-operator access refusal without
assuming a particular status from an unavailable socket implementation.
These compatibility paths are not instructions to create or start a service.

Tenant isolation, root-to-tenant transitions, durable writes, recovery,
retention and rolling upgrades remain unqualified. The retained forms have
not been driven against a working replacement Fleet backend. Follow the
[fleet acceptance boundaries](fleet.md#recovery-and-boundaries) before treating
any later lifecycle result as deployment evidence.
