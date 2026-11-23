---
status: proposed
---

# Add an owned JEV inference Provider below MCPorter

## Context

Calling skills need one generic TypeSafe connection with existing 1Password
custody. TypeSafe supplies HTTP APIs, without an official MCP server in the
reviewed research. A paid inference can be billed even when its reply is lost;
the existing provider-write recovery vocabulary does not describe that fact.

## Decision drivers

Keep custody below MCPorter, retain the packaged CLI seam, preserve typed
choice/noul responses and prevent automatic replay of uncertain paid requests.
Keep caller-specific policy outside the connector.

## Proposed decision

Use one dispatcher-owned registry with `imports: []`, precisely `list_models`
and `system_one`, and an owned internal stdio Provider. Use fixed-origin fetch
with redirect refusal, a bounded timeout and no HTTP retries. Persist a private
request-key digest reservation before transport and an atomic one-use send
claim before fetch. Completed repeats return a no-call receipt. Unknown repeats
refuse; recovery inspects local receipts without adjudication or unlock.

Accept bounded private JSON through the front door's ordinary run file/stdin
input. Stage a `0600` file in a `0700` Connectors directory and use pinned
MCPorter's `requestJson=@path --no-coerce` to carry it into stdio. Keep public
file injection refused. Admit only the exact private dispatcher argument for
an owned, bounded staging file. Remove it on normal completion; forced
termination may leave a private orphan, which never authorizes replay.

Add inference-completed and inference-unknown executions and matching public
stations. They name `inference-receipt` and `paid-inference`, preserving the
existing write stations. The user's bounded implementation request authorizes
this candidate; this record remains proposed pending architecture acceptance.

## Alternatives and consequences

The vendor SDK reduces HTTP work but its default retries and environment host
and debug settings conflict with this route's custody and replay drivers.
A third-party MCP server adds an unqualified credential and retry owner.
Direct HTTP keeps two endpoint contracts local with no new runtime dependency,
but requires owned schema validation and hosted qualification. Conservative
unknown handling can block requests that were never processed; it prevents a
silent second paid attempt and does not claim billing reconciliation.

## Confirmation

Packaged-process fixtures must prove exact tools, refusal before capability,
custody isolation, bounded private input without payload argv/logs, typed
answers and usage, preservation of NotebookLM reads, and one HTTP call for an unknown
attempt followed by replay refusal. Foreground live model discovery and a
separately authorized synthetic inference remain distinct qualification steps.
See [research and limits](../../skills/jev/references/research.md).

## Amendment: batch inference tool (23 November 2026)

This amendment extends the still-proposed decision without changing its `proposed`
status.

### Context

Callers classifying many items (such as a 400-request trial) pay roughly 3 s of
cold start per `system_one` invocation (1Password key read, MCPorter launch and
owned Provider startup) when TypeSafe's own answer takes under a second.

### Proposed batch addition

Admit one additional exact tool, `system_one_batch`, in the JEV registry
(`allowedTools: ["list_models", "system_one", "system_one_batch"]`), keeping
`list_models` and `system_one` unchanged and adding no new front-door command
or station.

- **Shape**: private JSON object `{"requests": [ ... ]}` of 1 to 500 items, each
  matching `system_one`'s exact schema (256 KiB per item, 64 nesting levels,
  pinned versioned model, choice/noul only). Duplicate `requestKey` values inside
  one batch refuse before custody, dependency selection or state creation.
- **Input bound**: enforce an 8 MiB batch ceiling before JSON parsing and
  custody via an adapter-declared per-operation private-input bound, while
  keeping `system_one` and all other operations capped at 256 KiB. Stage only
  the items that have no receipt yet in one `0600` file via `requestJson=@path
  --no-coerce` and remove it on normal completion. Staging precedes
  reservation: the Provider reads the key once, then reserves each staged item
  before any send.
- **Custody and concurrency**: read the key once per Provider run and hold it
  only for the batch. Execute pending requests with fixed concurrency 4 (preserving
  input order in `result.data.results`), fixed origin, redirect refusal, per-request
  bounded timeout (`HTTP_TIMEOUT_MS`), bounded batch MCPorter timeout and zero HTTP
  retries. Because TypeSafe sets per-organization RPS/TPS limits and returns HTTP
  `429`/`529` (with optional `Retry-After`), observing `429` or `529` never retries
  that request (its receipt becomes `unknown`) and switches subsequent *unsent*
  items in the batch to serialized dispatch after a bounded cooldown (honoring
  `Retry-After` clamped to 10 s, or 500 ms when absent) before they claim a send.
- **Per-request ledger and partial outcomes**: every request keeps its own
  `requestKey`, its own pre-transport `reserved` receipt and its own atomic
  one-use `.sent` claim before `fetch`. On reruns, completed keys return
  `no-call` receipts and uncertain/blocked keys refuse individually without
  blocking unrelated requests or acquiring custody when nothing is pending.
  One item's failure or unknown outcome never hides the answers the connector
  received for other items. A crash or `SIGKILL` partway through leaves
  `answered`, `sending` (unknown) and `reserved` (never started, no `.sent`
  file) receipts inspectable via `connectors recover jev`.
- **Lost batch reply**: receipts stay metadata only (digest, model, status,
  `requestId`, usage), as for `system_one`, so no model answer is stored at
  rest. If the batch reply is lost after a request completed, that request is
  reported as `answered-not-retained` (`resultNotRetained: true`, a
  `repairAction`, no `answers`) and the run ends `DOMAIN_INFERENCE_UNKNOWN`.
  The caller has paid for an answer it cannot get; a rerun of the same key
  returns a `no-call` receipt without it. The caller's recovery is to resend
  that one item under a new `requestKey` as a deliberate second paid request.
  Keeping answers at rest would avoid the second charge but puts private model
  output on disk under a new retention duty; that remains an open decision.

### Batch confirmation

Packaged-process fixtures against a loopback fake TypeSafe server must prove:
all-complete batching; middle HTTP failure (500 and 429 with `Retry-After`)
without retries or lost sibling answers; middle unknown (lost reply) followed
by a rerun that refuses only that item and no-calls completed items with zero
HTTP/custody calls; intra-batch duplicate `requestKey` refusal before custody;
oversize batch (>8 MiB), oversize item (>256 KiB) and oversize count (>500)
refusals before custody; a killed mid-flight batch leaving distinct `answered`,
`sending` and `reserved` receipts; a lost batch reply returning
`answered-not-retained` rows without answers, a rerun that sends nothing, and
a resend of one such item under a new key making exactly one HTTP call; and
measured per-request overhead comparing
N single runs against one batch of N. Live hosted batch qualification remains a
separate Nathan-authorized step.
