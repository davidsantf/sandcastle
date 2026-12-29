# Agentic evidence implementation plan

Status (December 28, 2026): partially implemented; the roadmap is not fully
accepted. Implements [specification](spec.md) in small independently
reviewable slices, under existing ADR authority. No deployment/remote effects.
Slice admissions, issue-cycle governance and the acceptance/residual matrix
are recorded on [#44](https://github.com/davidsantf/sandcastle/issues/44),
starting from the
[dated governance record](https://github.com/davidsantf/sandcastle/issues/44#issuecomment-7359092432).
That record raised the issue-tracking cap from 10 to 50 iterations. It does
not change the product's runtime ten-cycle accounting in the specification.
The E1a candidate section and the cycle counts below are historical.
The original status was "proposed".

## First candidate: E1a, host-owned post-PR envelope binding

Smallest dependency-ready slice, subject to independent specification review and
the spec-slice agent's explicit approval prompt.

Targets: proposed `src/OrchestrationReviewEvidence.ts` and `.test.ts`;
`src/OrchestrationPrFollowup.ts:1392-1459`; focused coverage in
`src/OrchestrationNativeDispatch.test.ts`; related docs/changeset only as required.
Use existing Zod/digest conventions. No new dependency/public export is required.

Build a strict version-1 **host evidence binding**, not the entire E verdict
pipeline. It records request invocation/intent/project/task/head/base/literal scopes,
digests of captured artifacts/contracts and host validation/provenance already
available to the post-PR producer. Hash using existing repository canonical digest
behavior; do not hash unchecked mutable inputs or invent unavailable metadata.
Require matching candidate/validation/provenance revisions and positive actual
validation scope using the existing validation contract. Preserve explicit
trusted-local/backendAttested:false. Missing/contradictory evidence throws before
worker dispatch through existing error handling.

Embed binding as an additive field in the existing host-owned review artifact.
Keep all current retained implementation/fix/provenance/diffs/verify data and
request/receipt schema semantics intact. Avoid a digest that includes itself:
capture/validate binding inputs before embedding. Keep captured request identity
consistent with actual dispatched artifacts; document exactly which source
artifacts are hashed. Do not repin retained reviews or replay pending requests.

Acceptance:

1. Current post-PR review receives versioned host binding matching its actual
   invocation/intent, candidate/base, scopes and validation/provenance.
2. Host binding is deterministic and sensitive to source artifact/contract/scope/
   revision changes. Input references cannot mutate captured evidence after build.
3. Missing/mismatched validation/revision/scope/provenance fails before dispatch.
4. Existing full diff/merge provenance remains, including candidate reuse.
5. Unknown review/receipt, owner/config fences, original accounting and publication
   predicates retain behavior. Binding is neither clean verdict nor authorization.
6. Focused helper negatives plus an actual native-dispatch fixture prove wiring;
   tests fail if the producer omits binding or accepts contradictory validation.

Out of E1a: initial-review rollout, typed finding/not_assessed decoder, raw JSON
duplicate-key parser, tool-less controls, evaluator trials, capsules, dashboard,
ADO writable follow-up, new grants, production schema migration or deployment.
If existing producer inputs lack necessary fact shape, expose that prerequisite
in the slice proposal rather than inserting placeholders or weakening validation.

## Subsequent dependency order

### Partial V1a prerequisite amendment - December 9, 2026

The user's `approve narrow readonly` explicitly permits one retained issue-summary
projection before full R conformance, under the exact S8 proposal and concrete
approval. Reuse the Dashboard reader/page/tests. Bind selection and joins to
registered workspace/project/source/issue/configuration; show retained stage,
blocker, cycles, known/unknown usage and source/record freshness. Reject collection
if the append-only journal watermark changes, rather than returning mixed values.
Missing or mismatched workflow/accounting evidence remains explicit.

Local reader/API/UI negatives and independent review qualify only this bounded
view. Full R, full V1/V2 and recovery/owner/effect qualification remain separate.
No seven-panel completion, evidence-body navigation, redesign, controls, provider
polling, live attestation or authority expansion. This exception does not amend
other prerequisites in the table. Issue44 admits cycle8/10, preserving all prior
history and two remaining cycles; no automatic continuation. (Historical count
as of December 9; see #44 for the current governance count.)

| Slice                      | Prerequisites                        | Targets / expected evidence                                                                                         |
| -------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| E1b initial-review binding | E1a                                  | NativeReview/Dispatch producers, identity/validation drift tests; same captured contract                            |
| E2 typed verdict           | E1 bindings                          | Review-specific result/decoder, legacy compatibility, not_assessed/duplicate/truncated negatives                    |
| R1 conformance tests       | None                                 | Existing journal/service/native dispatch/feedback/startup tests; 100-event typed oracle and native Windows fixtures |
| R2 conditional repairs     | Failing R1 fixture                   | Existing fault consumer only; crash/restart/unknown regression, no duplicate journal                                |
| Q1 evaluator contract      | Reviewed E contracts                 | InstructionEvaluation helper/fixtures; 36 accounted scheduled attempts, frozen variants/holdout, no model execution |
| Q2 verified no-op          | Caller-specific failure + Q1         | Worker commit helper/call sites, host unchanged-source/acceptance tests                                             |
| V1 scoped read model       | E IDs + R conformance                | Dashboard reader/tests, canonical joins, consistent snapshot and bounded scoped evidence endpoint                   |
| Partial V1a issue summary  | Dec 9 exception + reader negatives   | Existing Dashboard reader/page/tests; scoped retained summary only, not full V1/R                                   |
| V2 presentation            | V1                                   | DashboardPage/tests, seven panels, keyboard/narrow viewport, stale/unknown displays                                 |
| C1 measurement/capsule     | E access + Q1 + authoritative tokens | RoleCapsule/usage/provider fixtures; separate approved trials for proposed thresholds                               |
| P1 update coverage         | E + Q1                               | Read-only update manifest; existing pinning/hub tests, provider-specific required check identity                    |
| A1 parity qualification    | E + R                                | Read-only provider follow-up/capability fixtures before any ADO observer/effect implementation                      |
| G rollout                  | Relevant approved slices passed      | Separate authorized current-state canary/guarded maintenance, no implied rollout now                                |

Tool-less capability is optional and unsupported until proven using native argv/
negative fixtures; full evidence remains available through current read-only mode.
ADO writable stages and paid experiments are separate approvals, not prerequisites
to a useful read-only dashboard. Existing controls remain reuse/no-change unless
a discriminating conformance fixture fails.

## Validation and retained evidence

Run smallest relevant existing Vitest selectors and `npm run typecheck` only for
the approved implementation. Do not run all paid trial cases or live service
scripts. Preserve test command/results, base/head/diff and independent review
findings in publishable session evidence; repository task state reflects observed
implementation, not promised outcomes.

Review existing `.changeset` entries before public changes; use package name and
minor features/patch fixes under repository conventions. Read README for related
public docs. Compatibility includes retained legacy receipts and unchanged
approval/accounting/quarantine. Rollback must preserve all historical records;
an admitted unknown effect cannot be deleted to permit rollback.
