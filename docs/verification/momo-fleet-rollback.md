# Fleet rollback planning

`planFleetRollback` observes an explicitly linked blocked upgrade. It compares the exact source publication digest and binds the original and current registry bytes to that publication. The rollback command retains the original host, generation and ordered target list. The planner derives its own reverse order from confirmed selection checkpoints. When the source did not confirm a selection, the rollback first reads the exact drop-in and records `reconcile_source_selected` or `reconcile_source_previous` in its own publication. No other step may precede that confirmation. After a restart, the planner uses the confirmed entry from the linked publication; the drop-in may already contain the rollback release. A started entry still needs a fresh read. If that read disagrees, the plan stops with `identity_conflict`. An unresolved source restart needs runtime reconciliation. A workspace that was never changed does not receive a rollback step.

The planner calls for a previous installed release and an observed data schema for every affected workspace before any selection. It checks both again before selection and restart, along with the expected drop-in bytes for that phase. Missing or mismatched installed release evidence returns `artifact_invalid`. An unreadable schema returns `operator_required`; a valid schema absent from the old release's `readableSchemas` returns `backup_restore_required`. Failure leaves the current step visible and stops progress to the next workspace. The child publication keeps the source digest; it does not replace the source. An in-flight restart or health checkpoint yields observation only. A successful record in `finalizing` still needs publication reconciliation.

Run with Node 24 and the repository dependencies:

```sh
pnpm exec vitest run server/fleet-rollback.test.ts server/fleet-upgrade.test.ts server/fleet-release-selection.test.ts server/fleet-release.test.ts server/fleet-journal-record.test.ts server/fleet.test.ts server/fleet-cli.test.ts server/request-auth.test.ts
```

To see journal recovery across processes:

```sh
pnpm exec vitest run server/fleet-rollback.test.ts -t 'fresh process' --reporter=verbose
```

The second command writes synthetic source and rollback journal files to a new temporary directory. It starts one bounded Node child for each in-flight checkpoint with that directory as its working directory, home and temporary directory. In both cases the child reconstructs beta’s confirmed source selection from the linked journal, reports that beta needs observation and derives the targets as beta then alpha; gamma is excluded. It checks that the source bytes remain unchanged and the temporary directory is removed. No server, service, or external payment or model provider is contacted.

The [run manifest](../../.superpowers/sdd/2026-11-23-momo-fleet-rollback/verification.json) identifies the source and test inputs of the November 23, 2026 run. These are planner tests with synthetic publication and inspection inputs. They establish neither a durable writer nor an installed artifact or a measured schema on a real workspace. The [systemd selection fixture](momo-fleet-release-selection.md#actual-systemd-selection) independently proved a single instance's actual executable path change and restart. It used one package on both paths. Joining these results does not qualify distinct-version rollback, the host recovery worker, exact authenticated health, revoked-access preservation, A06 or A15.
