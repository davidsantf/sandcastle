# DevSquad/ADO comment feedback loop (slice 17)

## Problem and authority boundary

After a bounded slice-16 phase reaches a verified terminal receipt, the host may
observe comments or review feedback and choose another phase occurrence.
Sandcastle core needs an offline, restart-observable composition that preserves
that provenance without interpreting comments as permission or taking ownership
of DevSquad lifecycle policy.

The host owns provider APIs, comment identity and authentication, immutable
evidence, phase vocabulary and ordering, legal transitions, artifact
persistence, and authorization policy. Slice 16 remains the only
reservation/execution protocol. Comments, reactions, watcher notifications, and
normalizer output are data only.

## Requirements

| ID     | Requirement                                                                                                                                                                                                                                                                                                                                     |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-001 | Accept exactly one prior slice-16 terminal phase receipt and require trusted read-only recovery to match its work item, occurrence, intent, state, reservation revision, terminal revision, and receipt digest.                                                                                                                                 |
| FR-002 | Accept 1-64 host-observed comment/review evidence items in strictly increasing authoritative ordinal order. Bind provider, container, event/version, timestamp, immutable evidence ID, kind, and exact body. Reject duplicates, malformed timestamps, accessors, cycles, custom prototypes, and excess input before host seams run.             |
| FR-003 | Treat bodies, reactions, identifiers, notification presence, and normalization output as non-authorizing evidence. Core may apply a deterministic route selector (default or host-injected override) to map feedback text into typed phase intent, but text alone never grants merge/close authority, actor approval, or autonomous completion. |
| FR-004 | Invoke one injected normalizer with an immutable bounded request. Require an exact echoed request, bounded normalized content, normalizer identity, and immutable evidence identity. Commit both identities into the normalized digest. Dependency mutation or malformed output fails closed.                                                   |
| FR-005 | Require a fresh exact host route grant for the source receipt, evidence digest, normalizer/output identities, normalized digest/content, selected phase, occurrence, owner/fence, and random challenge. The grant expires within five seconds and remains fresh through the slice-16 reservation only; later phase policy is independent.       |
| FR-006 | Let the host explicitly select one distinct new occurrence, plugin identity/version, expected state/revision, success/failure states, and either feedback preparation or an exact phase re-entry. Core uses a deterministic default phase vocabulary and transition table for route selection, and hosts may inject their own selector.         |
| FR-007 | Add a fixed feedback binding to the selected phase intent: source occurrence/intent/state/revisions/receipt, evidence digest, and normalized digest. Raw comment bodies and dependency diagnostics never enter the ledger or result.                                                                                                            |
| FR-008 | Delegate all durable reservation, phase policy, design/target checks, execution, validation, terminal recording, concurrency, replay handling, and effect uncertainty to `runDevSquadAdoPhase`. Do not add a ledger namespace, sidecar, outbox, schema migration, or duplicate CAS/protocol logic.                                              |
| FR-009 | Exact replay of a selected occurrence never repeats its effect. A different occurrence is a new explicit host selection and requires a new route grant. Pending/uncertain slice-16 results remain consumed.                                                                                                                                     |
| FR-010 | Provide read-only recovery that verifies the source binding and invokes `recoverDevSquadAdoPhase` for the selected input. Recovery never normalizes, authorizes, writes, dispatches, or reconstructs raw evidence.                                                                                                                              |
| FR-011 | Snapshot selected seams before awaits. Bound total input, output, calls, wall/monotonic time, and cancellation, including both reads in recovery under one deadline. Timeout/cancel retires continuations but does not claim an in-process dependency or external effect stopped. Late settlement cannot authorize or dispatch later work.      |
| FR-012 | Preserve slice12-16 APIs and Proposed ADR status. Export an Effect-free public API, README example/runbook, deterministic fake tests, and a minor changeset.                                                                                                                                                                                    |

## Conformance and threat cases

An exact phase command in the original or normalized feedback outside the
phase selector's supported phase/status vocabulary requires human clarification
before route authorization or phase reservation. A host override is not invoked
for that command. Legacy non-command re-entry is unchanged.

The same selector may nominate exact `/devsquad pause` or `/devsquad cancel`
from one original work-item or associated PR comment. The host resolves the
immutable event, author, and target association. Core invokes human control,
not the phase runner, with the current workflow revision and claim; human
verification and policy are independently required. A normalized command not
present in the original evidence cannot execute a control.

For a fresh routed decision, `design`, `spec`, `plan`, `review`, and `finalize`
use content-only `prepare`. `finalize` never updates the work item or pull
request. `implement` requires the existing host-supplied implementation
effect and its design and target authorization. A route may assign a phase
to `feedback-prepare`; an exact `phase-reentry` must already name the same
phase and effect. Incompatible selections require clarification before the
route grant or any dispatch. This rule also applies to host selectors but
does not reinterpret historical inputs during read-only recovery. An explicit
phase command that a selector ignores requires clarification rather than
falling through to non-command re-entry.

An explicit `continue-rework` selection is a one-iteration implementation
effect, not a phase label or ordinary re-entry. Read the branch, current
session and opaque PR reference at the selected ledger revision. The host
verifies association for the exact feedback evidence and approved execution
target; the proof supplies the PR display number rather than parsing the
ledger ID. A selector may only route this request to implementation with that
same context. The exact route grant carries the source proof and phase input.

The versioned phase intent binds the retained references and a commitment to
the source proof. Check the current references before reservation, and preserve
them through the existing guarded checkpoints and dispatch. A resume-capable
execution seam must use the existing branch and session without forking or
mutating the PR. The default seam uses a resumable profile in head mode and
requires the existing checkout and host session. It checks the actual mounted
worktree, its Git metadata, and branch before session transfer, before
dispatch, and before reporting success. It rejects Git context overrides and
a mismatched session before capturing it.
Verify reported branch and session before recording a terminal outcome;
mismatched output leaves the occurrence consumed. Recovery verifies the original intent and receipt without
requiring current references to match a completed attempt. No ledger schema
change or new semantics for ordinary pre-PR phase selection.

Tests cover:

- exact source receipt and ledger correlation;
- ordered comment/review provenance and bounded normalization;
- comments, reactions, and command-like text as non-authorizing;
- exact, denied, stale, and mutated host route grants;
- preparation and implementation re-entry through slice 16;
- stale revision, fence, lease, and source evidence;
- same/different-occurrence concurrency, exact replay, and read-only recovery;
- malformed or mutated normalizer/phase dependency output;
- settled failure, timeout, cancellation, late settlement, and restart;
- no live ADO, GitHub, MCP, network, board, shell, git, daemon, publication,
  comment-resolution, PR-finalization, or merge operation.

## Explicit deferrals

Slice 18 owns human finalization, pause/resume/cancel/status/audit UX, and
uncertain-effect adjudication. Slice 19 owns the live host-side ADO MCP adapter.
Single-call cancellation and read-only recovery are substrate safety, not those
future control-plane workflows.
