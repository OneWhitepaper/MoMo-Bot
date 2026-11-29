# Spend cap and sell prices

On local, self-hosted, and managed desktop workspaces, administrators can set
**Monthly spend limit** and **Sell prices** under **Settings → Usage**. The
limit uses the workspace's running cost. Usage history shows a separate selling
price estimate based on the operator's current price list. Changing the price
list recalculates that estimate for earlier turns without changing running cost.
Prices are tried in `driver/model`, model, then `default` order. Missing prices
remain unknown, and CSV exports use `billable_usd` for the estimate.

Once running cost reaches the monthly limit, new model calls are refused.
Manual sends, **Compact now** in a direct chat, and inbound webhooks return
HTTP 409 with `code: "spend_cap"`. Scheduled runs and teammate handoffs report
the refusal in their run state.
Memory upkeep checks the limit before each model call; deterministic tidy steps
can still run. An in-flight turn can finish above the cap and counts as soon as
it settles. Raising the cap or entering a new UTC month can admit new calls.

Admins receive one warning and one limit notice per month. Client sessions do
not receive those spend notices. The server keeps the notice state in
`<data>/usage/alerts.json` across restarts and retries failed writes.

Run the isolated fixture checks from the project directory:

```sh
pnpm exec vitest run --disableConsoleIntercept --no-file-parallelism \
  server/platform/runtime-features.e2e.test.ts \
  server/spend-cap-api.test.ts server/spend-cap-goal.e2e.test.ts
```

The fixtures use temporary homes and fake engines. They send real turns through
the server and inspect the resulting usage, refusal, and CSV. The restart check
keeps the same temporary data directory, then verifies that scheduled and
incoming webhook work is refused and that alerts are not repeated. The goal
checks cover queued work in a team room and continuation in a one-on-one chat.
Keep the command output and printed log paths; teardown stops the fixture
processes and removes their homes.

```sh
pnpm exec vitest run server/spend.test.ts server/spend-alert-write-failure.test.ts \
  server/model-prices.test.ts server/prices.test.ts server/usage-ledger.test.ts \
  src/components/UsageBudget.test.ts
```

These checks cover month rollover, alert write recovery, pricing precedence,
cached token rates, unknown costs, and what the Usage cards display. For the
capability boundary and branding checks, see the [runtime fixture](momo-runtime-platform.md).

A provider-reported cost can count against the cap even when the provider uses a
personal subscription and charges no separate bill for that turn. The cap also
counts estimates when an engine reports token usage for a model with a known
rate. Without provider cost or enough information to estimate it, the ledger
keeps cost unknown. Older rows with unknown cost are not backfilled by these
estimates.

## Installed candidate: personal keys and UTC month changes

The self-hosted OpenAI-compatible driver honors `usage.cost` in USD, including an explicit zero. Cumulative usage frames update the same model request. When a turn dispatches multiple requests, all must return a valid cost before their sum is used as the provider price. A missing quote or failed request leaves the whole-turn quote unknown; the existing ledger may still estimate cost from known tokens. This amount is for the workspace cap. New API separately owns its native wallet debits; the local estimate does not debit it.

Run both tests against an explicitly chosen immutable private candidate. `MOMO_NPM_CANDIDATE`, `MOMO_NPM_TREE` and `MOMO_SERVER_ENTRY_SHA` below stand for its absolute directory, inspected tree digest and `dist-server/index.js` digest respectively.

```sh
MOMO_VERIFY_BYOK_CANDIDATE="$MOMO_NPM_CANDIDATE" \
  node --experimental-strip-types --test scripts/platform-release/byok-budget.node-test.ts
MOMO_VERIFY_WARNING_CANDIDATE="$MOMO_NPM_CANDIDATE" \
MOMO_VERIFY_WARNING_EXPECTED_TREE_SHA256="$MOMO_NPM_TREE" \
MOMO_VERIFY_WARNING_EXPECTED_ENTRY_SHA256="$MOMO_SERVER_ENTRY_SHA" \
  node --experimental-strip-types --test scripts/platform-release/budget-warning-rollover.node-test.ts
```

On the November 23 private candidates the first response reported $0.018 at a $0.018 limit. A second request already in flight settled at an estimated $0.0048. New attempts returned `409 spend_cap` before and after restart and never reached the synthetic provider. Raising the cap admitted a third, explicitly free call. Only three provider requests occurred.

For the reminder case, seven real fixture calls used two UTC months and a $1 limit with a 50% warning. Each month produced exactly one notification, on the first call taking spend to $0.60. Spending more and restarting the runtime in each month did not re-emit it. The new month initially showed $0; the previous month's ledger and notification were still present. Only the candidate process used a test clock; no host clock or calendar was changed. Memory upkeep was off for this seven-call fixture and is tested separately. See the [release record](momo-release.md) for package identities and scope.


## Installed candidate: memory upkeep

Reaching the cap now reports that model calls for memory upkeep are paused, in
English and Simplified Chinese according to the runtime language. A timed-out
request and another provider failure have distinct messages. A structured
`spend_cap` error drives the budget message; text in a provider error does not.
Expired and duplicate notes can still be cleaned without a model call.

Run against the frozen [v4 runtime candidate](momo-release.md#11-月-23-日v4-记忆预算提示与安装):

```sh
MOMO_VERIFY_MEMORY_CANDIDATE="$MOMO_NPM_CANDIDATE" \
MOMO_VERIFY_MEMORY_EXPECTED_TREE_SHA256="$MOMO_NPM_TREE" \
MOMO_VERIFY_MEMORY_EXPECTED_ENTRY_SHA256="$MOMO_SERVER_ENTRY_SHA" \
  node --experimental-strip-types --test scripts/platform-release/budget-memory-helper.node-test.ts
```

The test uses normal memory APIs and an automatic post-chat capture timer with
a synthetic loopback model. At the limit an attempted follow-up model call did
not reach the provider. It stayed blocked after restarting, then resumed after
a limit increase. The provider received exactly five calls, including two
chat turns; five reported entries totalled $0.05. Both localized budget
messages were observed through the runtime. The fixture covers the engine's own
background text calls. The configurable cross-engine helper has its own test
below; other autonomous jobs and other run modes are outside this package test.

## Installed candidate: a separate configured helper

Use the same frozen v4 candidate for the cross-engine check:

```sh
MOMO_VERIFY_CROSS_HELPER_CANDIDATE="$MOMO_NPM_CANDIDATE" \
MOMO_VERIFY_CROSS_HELPER_EXPECTED_TREE_SHA256="$MOMO_NPM_TREE" \
MOMO_VERIFY_CROSS_HELPER_EXPECTED_ENTRY_SHA256="$MOMO_SERVER_ENTRY_SHA" \
  node --experimental-strip-types --test scripts/platform-release/budget-cross-engine-helper.node-test.ts
```

The owner uses the packaged Pi driver with a synthetic CLI that only answers
version and model-catalog requests. Its public capability reports no background
text support. With `helperModel: false`, memory upkeep has no model steps and
sends no request. Enabling the helper selects the separate OpenAI-compatible
instance named by `config.helper`; its explicit helper model overrides that
instance's default model. Requests have one user message, no tools and no stream.

The organization call costs $0.01 and reaches the $0.01 limit, so the next
contradiction call never reaches the synthetic provider. Expired and duplicate
notes still clear. The refusal survives a runtime restart. Raising the limit to
$0.02 admits one contradiction call, then stops further requests again. Exactly
two ledger entries name the helper instance and model, the owner bot, and
`trigger: { kind: "helper", botId, job: "memory" }`.

This fixture uses temporary homes and disables automatic local-provider discovery
with `VITEST=true` and `OPENMAUSBOT_PROBE_LOCAL_INJECT=0`. It checks the real
candidate's driver selection and budget accounting, while the CLI and HTTP
provider are synthetic. It does not exercise a Pi conversation, automatic
cross-engine capture, skill review or compaction. Teardown confirms the owned
runtime and catalog processes have exited, their ports are closed and the
fixture data was removed. Candidate bytes must match before and after the run.

## Installed candidate: automatic capture through a separate helper

Run the post-chat workflow against the same frozen v4 artifact:

```sh
MOMO_VERIFY_CROSS_HELPER_CANDIDATE="$MOMO_NPM_CANDIDATE" \
MOMO_VERIFY_CROSS_HELPER_EXPECTED_TREE_SHA256="$MOMO_NPM_TREE" \
MOMO_VERIFY_CROSS_HELPER_EXPECTED_ENTRY_SHA256="$MOMO_SERVER_ENTRY_SHA" \
  node --experimental-strip-types --test scripts/platform-release/budget-cross-engine-capture.node-test.ts
```

On November 23, 2026, the packaged Pi driver completed three chats with the
repository's synthetic Pi RPC engine. On the first chat's automatic quiet
timer, the separately configured OpenAI-compatible helper received the user
message and Pi reply in a single non-streaming capture request without tools.
The runtime wrote one fact to the bot's topic file. The second Pi chat brought usage to
the $0.016 limit; the subsequent capture reported the limit, made no request,
and left the memory file unchanged. After restart, a new chat still returned
`409 spend_cap`. Raising the limit to $0.03 restored the chat and capture, which
appended one different fact. The skipped fact stayed out of the file.

The five ledger rows contain three estimated Pi charges of $0.003 and exactly
two reported helper charges of $0.01 each, for $0.029 total. Each helper row
names the configured helper instance and model, with `kind: "helper"` and
`job: "memory"` for the Pi bot. The fixture used temporary homes and synthetic
model outputs. Both runtime PIDs and six Pi CLI PIDs exited, all three fixture
ports closed, and the temporary data was removed. The candidate inventory
matched before and after. See the [budget and cleanup receipt](evidence/momo-release-2026-11-23/cross-engine-capture-v4.json).
This is a separate self-hosted run from the tidy fixture; compaction, skill
review and the other runtime modes still need their own checks.

## Installed candidate: automatic skill review through a separate helper

Run against the same frozen v4 artifact:

```sh
MOMO_VERIFY_SKILL_REVIEW_CANDIDATE="$MOMO_NPM_CANDIDATE" \
MOMO_VERIFY_SKILL_REVIEW_EXPECTED_TREE_SHA256="$MOMO_NPM_TREE" \
MOMO_VERIFY_SKILL_REVIEW_EXPECTED_ENTRY_SHA256="$MOMO_SERVER_ENTRY_SHA" \
  node --experimental-strip-types --test scripts/platform-release/budget-skill-review.node-test.ts
```

On November 23, 2026, the packaged Pi driver ran six chats with the repository's
fake Pi CLI. Two tool events per chat counted toward a threshold of three. The
second chat triggered an automatic review through the configured helper and the
bot gained one enabled skill with an application card. The fourth chat reached
exactly $0.022. The runtime recorded the eligible review as failed because of
the cap, made no helper request, created no skill, and left the existing skill
unchanged. After restarting, a new chat returned `409 spend_cap` and the review
counter and ledger matched their pre-restart values.

Raising the limit to $0.04 allowed the fifth chat. The review kept its existing
15-minute retry delay. After advancing only the fixture process clock by 16
minutes, the sixth chat triggered a fresh review, enabled a second skill, and
cleared the failure and step counters. The synthetic helper saw exactly two
non-streaming requests, each with one user message and no tools. The ledger
contains six estimated Pi charges of $0.003 and two reported $0.01 charges, for
$0.038 total. Both helper rows name the configured instance and model, the Pi
bot, and `trigger: { kind: "helper", botId, job: "skill-review" }`.

The [budget and cleanup receipt](evidence/momo-release-2026-11-23/skill-review-v4.json)
records the package hashes and the checks for two exited runtimes, nine exited
Pi CLI processes, three closed ports, and removal of the temporary data. The
candidate inventory was unchanged. This covers self-hosted cross-engine skill
review with synthetic models; compaction and other runtime modes are outside
this run.

## Installed candidate: automatic context compaction through a separate helper

Run against the same frozen v4 artifact:

```sh
MOMO_VERIFY_COMPACTION_CANDIDATE="$MOMO_NPM_CANDIDATE" \
MOMO_VERIFY_COMPACTION_EXPECTED_TREE_SHA256="$MOMO_NPM_TREE" \
MOMO_VERIFY_COMPACTION_EXPECTED_ENTRY_SHA256="$MOMO_SERVER_ENTRY_SHA" \
  node --experimental-strip-types --test scripts/platform-release/budget-context-compaction.node-test.ts
```

On November 23, 2026, three turns on the packaged Codex driver booked $0.009
with a $0.015 limit. The fixture set a low `context.compactAt` and shortened the
idle timer. Lowering the cap to $0.009 before that timer fired let the pending
fold save deterministic excerpts without a helper request or a new ledger
row. Chat returned `409 spend_cap`; **Compact now** returned HTTP 409 with the
same spend-limit message and no `code` field. The original transcript, the
fold, and the cap survived restart. Raising the limit to $0.04 admitted the
next turn, which replayed the excerpts before the more recent corrections.

On a second direct chat below the cap, the fourth turn sent one summary
request to the configured helper model before starting Codex. That turn's
prompt contained the summary, the two retained exchanges and the incoming
message. The ledger contained eight estimated Codex charges of $0.003 and one
reported helper charge of $0.01, for $0.034 total. The helper entry identified
the bot, helper instance and model,
with `trigger: { kind: "helper", botId, job: "compaction" }`.

The [budget and cleanup receipt](evidence/momo-release-2026-11-23/context-compaction-v4.json)
records the closed ports, exited processes, removal of the temporary data and
unchanged package inventory. This run covers OpenMausBot's own fold on direct
self-hosted chats with a fake Codex CLI and loopback helper. Engine-native
compaction, rooms and other runtime modes are outside its scope.

The source fixtures separately verify the follow-up fixes:

```sh
pnpm exec vitest run --disableConsoleIntercept --no-file-parallelism \
  server/spend-cap-api.test.ts server/warm-summary.e2e.test.ts \
  -t 'refuses the next turn once the month reaches the cap|refuses a scheduled native summary'
```

The first test checks that chat and **Compact now** return the same structured
refusal. The second lowers the cap after three synthetic Claude turns and before
an idle native summary is due. The runtime refuses the fork and keeps the
original session and three ledger entries. This source verification is separate
from the frozen v4 result above.

## Source fixture: room capture reaches the cap and resumes

```sh
pnpm exec vitest run --disableConsoleIntercept --no-file-parallelism \
  server/memory-room-capture.e2e.test.ts -t 'blocks a room'
```

On November 23, 2026, an isolated self-hosted room turn booked an estimated
$0.003, exactly its monthly limit. Automatic memory capture reported the
spend limit, made no helper request, added no capture record and preserved
the initialized notes. Raising the limit to $0.03 allowed the next room turn
and exactly one tool-free helper request. The new fact reached the topic note
and room-linked capture journal; the skipped older fact was absent from both
the helper prompt and notes. Two estimated $0.003 room turns and one reported
$0.01 helper charge produced $0.016 in the ledger.

The [source, workflow and cleanup evidence](../../.superpowers/sdd/2026-11-23-momo-room-capture-budget/verification.json)
and [independent review](../../.superpowers/sdd/2026-11-23-momo-room-capture-budget/independent-review.md)
bind this result to the fake Pi engine and synthetic loopback helper. The
owned runtime, three ports and temporary data were independently confirmed
cleaned. No runtime product change was required. This does not qualify an
installed candidate, other runtime modes or engine-owned in-flight compaction.


## Source fixture: native compaction already in flight

```sh
pnpm exec vitest run --disableConsoleIntercept --no-file-parallelism \
  server/spend-cap-native-compaction.e2e.test.ts
```

On November 23, 2026, two synthetic Claude turns reported $0.02 with a $0.03
limit. A third admitted turn paused in its native PreCompact hook. Lowering the
limit to $0.02 while it was paused refused a new turn and **Compact now** with
`409 spend_cap`; memory tidy made no helper request. The in-flight turn then
completed with exactly one further reported $0.01 row. Restart preserved the
same session, one engine compaction event and the three original ledger rows.
Raising the limit to $0.05 allowed another turn; four distinct reported turn
rows totaled $0.04, with the original compaction event unchanged.

The [workflow manifest](../../.superpowers/sdd/2026-11-23-momo-budget-native-compaction/verification.json)
and [independent review](../../.superpowers/sdd/2026-11-23-momo-budget-native-compaction/independent-review.md)
bind the result to the isolated source self-hosted runtime and fake Claude CLI
2.1.312. The reviewer checked 14 source hashes, the original logs and 43 control
receipts, and independently confirmed eight exact PIDs absent, two closed
ports and removed temporary data. No product runtime change was required.

The hook protocol cannot separately admit or cancel a third-party CLI's
internal provider request after its turn has started. This evidence proves
application-controlled dispatch refusal and aggregate turn accounting; it does
not split native-compaction cost, qualify live provider semantics, or establish
an installed candidate or another runtime mode. The review's server typecheck
also recorded a concurrent Fleet worker draft error, to be closed separately.

## Source fixture: a room context reset waits for an admitted turn

```sh
OMB_ROOM_CONTEXT_BUDGET_EVIDENCE="$PWD/.superpowers/sdd/2026-11-23-momo-room-budget-followup/verification.json" \
  pnpm exec vitest run --disableConsoleIntercept --no-file-parallelism \
  server/spend-cap-room-context.e2e.test.ts
```

On November 23, 2026, an isolated self-hosted room with `roomSessions: true`
recorded its first turn and measured the member's context. A second turn was
admitted below the original $0.03 cap and held on the fake engine's gate while
another message entered the normal room queue. Lowering the limit to the
current $0.01 spend still allowed the member's **Compact now** request to return
202: it only marked the context reset. A new message returned `409 spend_cap`
and never entered the room. No helper, native summary or fresh session started.

After the held turn settled, spend reached $0.02. The already accepted queued
message remained in the transcript, but its model dispatch was refused and the
context reset stayed pending. Raising the limit to $0.05 allowed the next turn
to consume the reset once. Its new native session received the accepted room
history, including the queued message, and excluded the HTTP-refused text. The
following turn reused that session with only the new lines. Exactly four
distinct turn rows booked $0.01 each, all estimated from the fixture's explicit
operator prices and the fake engine's 10 input and 5 output tokens, for $0.04.

The [workflow manifest and raw receipts](../../.superpowers/sdd/2026-11-23-momo-room-budget-followup/verification.json)
bind the result to 19 unchanged source files and the fake Claude CLI 2.1.312;
the [review entry](../../.superpowers/sdd/2026-11-23-momo-room-budget-followup/README.md)
lists the frozen sources and original logs. The runtime and three fake CLI PIDs
exited, both fixture ports closed, and the temporary home and scratch directory
were removed. The isolated workflow and [independent review](../../.superpowers/sdd/2026-11-23-momo-room-budget-followup/independent-review.md) passed for this source scope. No
product runtime change was required. This does not qualify an installed
candidate, real provider behavior or other runtime modes.

## Cloud home source budget lifecycle

On November 23, 2026, an isolated personal Cloud home source runtime exposed
a saved-but-ignored budget: two sequential $0.01 turns were admitted against
a $0.01 cap because Cloud budget support was unavailable. The
[original failure](../../.superpowers/sdd/2026-11-23-momo-cloud-budget-flow/report.md)
and cleanup remain separate. The reviewed two-file correction enables the
local spend restriction in this mode while preserving model, hosted-access,
branding, pricing and Fleet permissions. Invalid or absent limits remain
inactive. The source SHA-256 is
`8f3cd878101bd900c824bc065eeaf8b55f06cb6b639577c33f52273223cd4b60`;
the [source review](../../.superpowers/sdd/2026-11-23-momo-cloud-budget-review/source-review.md)
approved the exact patch before application.

The [fixed source workflow](../../.superpowers/sdd/2026-11-23-momo-cloud-budget-flow/lifecycle/report.md)
uses normal signed Cloud owner pairing, an enrolled synthetic OpenRouter
model, fresh HOME/data/ports and actual API/SSE traffic. Only run-04 is
qualified. At a $0.02 cap, the first $0.01 charge produced the saved 50%
warning. Two more requests were genuinely pending before the cap closed;
one settled at the cap, while new manual sends and Compact now returned
409 with `code: spend_cap`. The other already-admitted request then finished
with a $0.004 token-based estimate. It was not a new capped request.

An actual one-shot scheduled run failed at the cap. Memory tidy still
removed expired data but returned its normal HTTP 200 report saying model
steps were paused. An inbound webhook returned 409/spend_cap. None caused
another provider request. A normal same-data process restart preserved
the exact ledger and monthly-alert bytes, saved threshold and refusals.
After raising the cap to $0.10, no request appeared during the bounded
idle window; one explicit new call brought the total to four requests and
$0.034, comprising $0.03 reported and $0.004 estimated. The estimate is
already included in the API total and must not be added twice.

The [independent actual review](../../.superpowers/sdd/2026-11-23-momo-cloud-budget-review/actual-review.md),
SHA-256 `cd2ee64323d4f3b165199f7679dcfa2f5e1119660030ab8b824e766cc695ebfb`,
accepted this source workflow, including raw requests, usage, real pending
provider responses and exact cleanup. Both runtime processes exited normally;
the three listeners and owned temporary data were removed. The 19 unchanged
focused source tests were reused, and no H5 matrix was rerun.

With the recorded source pins, a fresh isolated reproduction is:

```sh
node --experimental-strip-types .superpowers/sdd/2026-11-23-momo-cloud-budget-flow/lifecycle/driver.ts \
  "$PWD/.superpowers/sdd/2026-11-23-momo-cloud-budget-flow/lifecycle/run-independent"
```

The observed notice result covers persisted marks and silence during the
reopened-stream refusal/raise interval. By itself it does not prove charged
warning re-evaluation at the unchanged cap after restart, Cloud month
rollover, or Team Cloud non-admin notice exclusion. The separate follow-up
below records those conditions. Nominal BYOK/subscription combinations, every helper,
native-wallet settlement, installed-package/Linux behavior and the final
candidate are also outside this source result. No actual model provider,
payment or hosted-workspace authorization was exercised.

## Cloud charged restart, month rollover and Team warning delivery

The [separate boundary follow-up](../../.superpowers/sdd/2026-11-23-momo-cloud-budget-followup/report.md)
uses the unchanged reviewed executable/rate tuple. Personal Cloud performs
four normal provider calls: $0.06 then $0.01 in each of two months against
the same $0.10/50% settings. Each first charge produces one warning; each
normal same-data restart followed by another charge preserves exact alert
bytes and emits no repeated warning in the captured settlement interval.
Current-month spend resets to zero at UTC rollover; the previous month's
two-row ledger stays byte-identical afterward.

The rollover uses the existing process-local Date fixture in the runtime
and its synthetic peer/signer. It advances 27 seconds across historical
October 31 to November 1 within a normal valid 60-second lease. Real host
execution was November 23, 2026; host time and TLS validation are unchanged.
This qualifies the exercised source accounting boundary, not a production
clock transition or recovery from an exceeded cap across rollover.

The independent Team run exposed the pre-fix defect recorded here; the corrected source qualification is below. Normal signed owner and
member sessions, authenticated roster and ordinary bot access produce a
real member-private $0.06 charge. The saved warning mark becomes true, but
the active owner stream receives no spend notice because the notification
carries a private thread that the admin cannot view. The member also gets
none and its budget-write attempt correctly returns403. A scoped correction
must deliver workspace warnings to admins without revealing private
conversation identifiers or changing general visibility. Team delivery
failed in that frozen pre-fix run; it is not the current corrected-source verdict.

The [original reviewer's follow-up](../../.superpowers/sdd/2026-11-23-momo-cloud-budget-review/followup-review.md),
SHA-256 `ae1de857b3b159546c36882fdce38c6088d7f3bf568cb926d72f0798e28c9618`,
accepted the personal conditions and the reproducible Team failure evidence,
with one P2 product finding. It verified53 frozen files,49 source pins,
both driver diffs and exact cleanup of ten recorded processes, twelve port
entries and four temporary roots. No personal lifecycle or H5 suite was
rerun. The failed Team attempt cannot count as admin-only delivery passing.

With the recorded source pins and a fresh output path, reproduce either
flow through the normal isolated driver:

```sh
node --experimental-strip-types .superpowers/sdd/2026-11-23-momo-cloud-budget-followup/driver.ts personal-clock \
  "$PWD/.superpowers/sdd/2026-11-23-momo-cloud-budget-followup/personal-independent"
node --experimental-strip-types .superpowers/sdd/2026-11-23-momo-cloud-budget-followup/driver.ts team \
  "$PWD/.superpowers/sdd/2026-11-23-momo-cloud-budget-followup/team-independent"
```

The personal command passes the exercised conditions; the Team command
reproduces the missing admin warning on this frozen source. Installed/Linux
and final-candidate acceptance, other budget modes, offline delivery and
native wallet settlement remain separate requirements.


## Cloud Team workspace warning correction

The correction introduces a strict workspace spending notice containing only
`id, at, read, kind, scope, title, body`. Aggregate monthly warnings reach
workspace administrators without carrying the charged private conversation's
bot/thread/person/content metadata. Existing per-thread notices retain their
visibility rules. The additive nullable database scope preserves legacy rows.
Web and native navigation contracts select the existing Usage settings target.

The exact25-file application receipt is
`9ea2ae5fb08ccb69b3ea8a422dd5665b23012ed0107810946ebf53132ca9f05e`;
combined after-manifest is
`65f1368c49c1ab25cde1d9924843d81c71b06aa9b8fbe60097de27da3974d6fc`.
The original source review and test-helper fix review approved those bytes;
full server/renderer types, focused lint and the191+16 affected tests are
retained source evidence. They do not replace the actual workflows below.

[Backend candidate01](../../.superpowers/sdd/2026-11-23-momo-cloud-team-spend/actual/report.md)
uses normal signed owner/member pairing, an authenticated roster and four
ordinary member-private provider calls: `.06`, `.01`, normal same-data restart,
`.01`, `.03`. With a `.10` cap and50% warning, the administrator receives one
warning and one cap notice through live SSE, history and authenticated resumed
replay. The member receives neither notice; individual reads return404,
read-all does not mark the administrator's copy, and budget writes return403.
Private conversation reads remain owner404/member200. Both notices have the
strict seven-field workspace shape. Real charged settlements before and after
restart do not repeat the warning. The next request returns409/spend_cap and
the provider count stays four. This restart precedes the cap; it is not a
post-cap restart test.

The [independent backend review](../../.superpowers/sdd/2026-11-23-momo-cloud-budget-review/team-actual-backend-review.md)
`54984b9b8ad37c492464a78d369ce1b4222868c2e972c6b5bfe295538d1e7dac`
accepted the78 API receipts,10 streams, ledger/alert stages and exact cleanup.
Evidence archive:
`a158497a9949f7a5a636b5aae49b8a3bdf125c995f8a130adf8c6756cf5b0728`.
All80 source/fixture pins matched before/after. A fresh isolated backend run,
with those exact current pins and an unused output directory, is:

```sh
node --experimental-strip-types .superpowers/sdd/2026-11-23-momo-cloud-team-spend/actual/candidate-01/driver.ts \
  "$PWD/.superpowers/sdd/2026-11-23-momo-cloud-team-spend/actual/backend-independent"
```

The separate [rendered candidate02](../../.superpowers/sdd/2026-11-23-momo-cloud-team-spend/actual/cua-report.md)
uses the same80 source pins with fresh normal pairing and one`.06` charge.
The real App initially has its notification feed disabled; it was enabled
through Settings/General. A visibly labeled Notification API double captures
the production callback, and its fixture button invokes only that callback.
Clicking it and then the actual bell row both opened Spending with`.06` and
one turn, while the visible Conversation with MoMo bot remained selected.
Midnight1440×900, Daylight1440×900 and Daylight390×900 retained readable
Spending content, no horizontal document overflow and no framework overlay;
browser warning/error and Vite error collections were empty. The viewport
override was reset and the owned IAB tab closed before teardown.

[Independent rendered review](../../.superpowers/sdd/2026-11-23-momo-cloud-budget-review/team-actual-rendered-review.md)
`80eba63681dd78dcc38268d1ee2639b76c3df578316caa1152c1042610e8dc0c`
accepted these recorded CUA observations and inspected all four screenshots.
Evidence archive:
`68c987798bc693cbc847bc63638a63f4dfa793bdb8ebe1fe5340d9ac2976448b`.
There is no frozen step-by-step CUA transcript or standalone pre-action snapshot;
action order and browser closure rely on the operator's first-hand record.
Conversation preservation means the same visible log identity, not every
immutable thread ID, draft or read-state field. Browser Notification delivery
was doubled; OS delivery and packaged native clicks remain untested.

The two scopes are accepted against the same source graph, with separate
candidate/run evidence. Both runtimes and all owned backend/Vite listeners
were closed and only their exact temporary roots removed. These source runs
are not the unrelated Linux diagnostic package or a final release candidate.
Other credential/mode combinations, installed-package behavior and complete
E4/A07 acceptance remain open. The original failed Team evidence remains intact.
