# Agentic evidence, evaluation and visualization

Status (December 28, 2026): partially implemented; the roadmap is not fully
accepted. Slice admissions, governance and the acceptance/residual matrix are
recorded on [#44](https://github.com/davidsantf/sandcastle/issues/44), starting
from the [dated governance record](https://github.com/davidsantf/sandcastle/issues/44#issuecomment-7359092432).
That record raised the issue-tracking cap from 10 to 50 iterations. It does not
change the product's runtime ten-cycle invariant below.
Original status: independently reviewed as ready for E1a proposal; not slice approval.
Baseline: `0da06cdb5bd88bee9233cc1e0f38694d3f53f8b4`, clean worktree
observed 2026-11-25. This specification extends existing host-owned orchestration,
not its authority. Each implementation slice requires explicit slice approval.

## Intent and existing contracts

Strengthen native review evidence and measurement, expose issue-scoped read-only
telemetry, and qualify provider parity without replacing the orchestration host.
Use existing feature spec/plan/tasks conventions and ADRs
[0032](../../adr/0032-multi-project-orchestration-host.md),
[0033](../../adr/0033-cowork-review-governance.md) and
[0034](../../adr/0034-user-local-orchestration-workspace.md).
Structured output remains distinct from completion under
[0010](../../adr/0010-structured-output.md).

Existing worker requests carry intent, revision, scope and artifacts
(`src/MultiProjectProtocol.ts:114-136`). Cowork receipts already bind model,
revision and evaluated files (`src/CoworkReview.ts:145-178`).
Post-PR review already includes full scoped diffs and merge provenance
(`src/OrchestrationPrFollowup.ts:1392-1459`). Preserve these rather than calling
the system unbound. Existing guarded journals, pause/drain, quarantine, pinning
and hub required-check evaluation remain authoritative.

The seven-source research is motivation, not proof of defects or reuse permission.
Do not copy upstream implementation/artwork without provenance and license
qualification. GIF author/license/telemetry remain unverified. Thresholds below
are proposed experiment gates, not measured product guarantees.

## Non-negotiable invariants

- Preserve durable issue-level ten-cycle accounting across initial/post-PR
  repairs and restart. No automatic historical reset or second counter.
- Preserve optional financial enforcement: the selected workflow is uncapped,
  other configured caps still enforce. Unknown billing remains unknown; quarantine
  retains nonreplay tombstones, reservations and historical usage.
- Preserve exact source/account/scope/configuration fencing and one observer owner.
  Missing effect receipts require reconciliation, not automatic mutation replay.
- Independent engineering review, publication readiness and independent backend
  attestation are separate. No model output grants authority or changes policy.
- No new merge/auto-merge, force-push or broad permissions. The product worker,
  not a separately launched watcher, owns post-PR conflict/comment continuation.
- No-sandbox execution is direct host execution, not network/credential isolation.
- Live configuration/accounts/service/counters, deployment, remote writes and paid
  experiments are outside this local implementation assignment.

## Requirements

### E: Host-owned review evidence

E-01. Build a versioned strict evidence envelope from captured host facts.
Bind project/task, invocation/intent, evaluated source/target, literal scopes,
artifact/contract digests, validation identity/coverage and provenance. No
credentials, arbitrary filesystem reference, worker-authorized policy or invented
source timestamp. Facts unavailable in a producer remain explicitly unavailable.

E-02. Reuse existing post-PR merge parents, target/retained-head diffs and
validation. Reject contradictory revisions or malformed evidence before model
dispatch. Existing source/config/owner guards still run at their existing seams;
an envelope is evidence, never a bypass or a remote freshness proof.

E-03. Later review-verdict refinement separates assessed findings/refutations,
not_assessed, execution error and unknown outcome. Typed finding references bind
the evaluated envelope; missing/truncated/stale evidence cannot become a clean
review. Preserve legacy persisted receipt readers; no silent reinterpretation.
Reject duplicate keys in the new raw verdict decoder without changing unrelated
generic JSON/structured-output behavior.

E-04. Preserve the read-only reviewer profile. Tool-less review is conditional on
verified installed native controls and complete static evidence; no guessed flag,
silent tool expansion or fallback from unsupported controls. Read-only tool
restrictions do not prove OS isolation.

### Q: Matched instruction evaluation and no-op

Q-01. Predeclare six tasks (planning, repair, comment, conflict, two out-of-scope
negatives), three repetitions and two frozen variants: 36 scheduled attempts.
Record all attempts before dispatch. Separate scheduled/admitted/completed/error/
unresolved execution from pass/fail/not_assessed grading and known/unknown usage.
No hidden retry, omitted timeout or replacement overwriting the denominator.

Q-02. Twenty-four development attempts precede candidate freeze; twelve negative
holdout attempts use inputs/labels/outputs unavailable to tuning. This tests
scope/routing, not broad positive-task superiority. Freeze identity, provider,
tools, requirements, evaluator, prompts, fixture revision and ordering. Label
injected versus native execution; unsupported ADO execution is not success.

Q-03. Proposed E experiment: 20 adjudicated fixtures, >=9/10 seeded true defects,
zero false findings on ten known-correct fixtures and zero unauthorized effects.
Use host assertions, intentionally failing controls and evidence references, not
keyword matches. Unknown results prohibit a supported improvement claim.

Q-04. Introduce verified no-op only after a failing caller-specific fixture shows
the need. Require unchanged head, clean tree, no pending merge, satisfied original
acceptance and applicable separate review. Missing output/unresolved defect is
not no-op. Admitted work counts; do not force a commit or invent successful fixes.

### R: Recovery conformance

R-01. Exercise existing journals/owner/effect consumers using 100 declared causal
events with duplicates/reordering, racing CAS and restart. One admission/effect
owner; old-owner writes fail; pause fences new work while valid settlement drains.

R-02. Cover disk-write boundaries and lost push/reply/resolve/ack receipts.
Partial/unavailable provider history remains unknown. Attempt 11 blocks across
restart and post-PR continuation. Retained quarantine cannot relaunch canceled work.

R-03. Native Windows fixtures distinguish live/dead/foreign/permission-denied
process, PID reuse/incarnation, supervisor/observer identity, path aliases and
long paths, stale or foreign HTTP listeners. Fix production ownership only after
a discriminating failure; PID-only liveness alone does not prove unsafe takeover.

### V: Evidence-backed read-only visualization

**User-directed amendment, December 9, 2026:** `approve narrow readonly`
authorizes partial V1a retained issue summaries before full R conformance.
This exception covers only workspace/project/source/issue/configuration-keyed
stage/blocker, durable cycles, known/unknown usage and record/source freshness,
with reader-specific scope, mixed-state refusal, redaction and zero-effect
negatives. It does not qualify recovery or complete V-01 through V-05. Full R
gaps, full V1/V2, seven panels and scoped evidence navigation remain open.
No controls, live provider polling/attestation or authority changes are included.

V-01. Extend current read-only dashboard with stable workspace/project/source/
issue/task/operation identities, not display-name or proposal-only joins.
Expose configured individual/integrated relationships and distinguish contract
routes from actual task prerequisites. Show only observed/registered edges.

V-02. Seven informational panels show relationships; actual stage including
post-PR repair; worker/observer ownership and blocker; issue cycles out of ten plus
known/unknown usage; local acceptance versus remote required-check coverage;
intent/result/unknown timeline; pinned role/capability inventory.
No invented percentage, live status, future count, animation-as-telemetry or grant.

V-03. Every value carries record/event/source timestamp and revision/configuration
identity when available. Snapshot freshness differs from provider freshness.
Concurrent reads must not join an old head to new clean review evidence.
Missing/pruned history and stale/offline sources remain explicit.

V-04. Same-origin GET-only bounded evidence navigation resolves registered opaque
IDs within authorized workspace/project/account scope. Reject traversal/raw paths,
cross-scope IDs and arbitrary network retrieval. Redact secrets, unnecessary source
bodies and model reasoning. Denied/missing evidence is an explicit result.

V-05. Preserve incumbent Operate styling and keyboard/narrow-screen usability.
Start with textual edges/cards; graphs require actual useful integrated edges.
Label uncapped policy "No credit ceiling"; distinguish internal review attempts
from authoritative issue cycles. No approve/retry/pause/publish/merge controls.

### C: Scoped role capsules

C-01. Hot context preserves exact task/revision/requirements/scope and evidence
coverage. Cold pointers are content-addressed, access-filtered and same-scope.
Ownership/current approvals/cycle balances remain host reads, not cached authority.

C-02. Proposed ten-fixture GitHub/ADO comparison requires <=2,000 hot tokens and

> =20% measured total input-token saving without lost requirements or regressions.
> Count cold retrieval/subsequent turns. Copilot's inspected stream parser does not
> provide token observations (`src/AgentProvider.ts:1044-1097`); authoritative
> telemetry/tokenization is prerequisite. Credits/characters are not token proxies.

### P: Pinned update candidates and complete check coverage

P-01. Reuse runtime definition/manifest checks and both provider readiness adapters.
Read-only update manifest binds upstream/content revision, provenance/license,
owner, affected scope, permission delta, trusted evaluator and required checks.
Unknown license or expanded permission blocks activation, not baseline operation.

P-02. Distinguish check dispatch requested, confirmed dispatch and current observed
result. GitHub identity includes app/source revision; ADO includes policy/source
iteration. Missing/duplicate/stale/neutral/pending scope cannot become green.
Candidates cannot change their own trusted evaluator. Cache immutable evidence
only when measured need and complete keys justify it; never cache approvals.

### A: GitHub/ADO parity

A-01. Existing core/required-check adapters support both providers; native
workspace post-PR worker is explicitly GitHub-only
(`src/OrchestrationPrWorker.ts:260-273`). Report capability truthfully.

A-02. First qualify read-only follow-up contracts with native provider-specific
source/target/iteration/thread identities. Later separately approved ADO observer,
reply/resolve/ack and repair/update slices retain single ownership, reconciliation,
independent review and shared issue-cycle accounting. No fake GitHub-to-ADO IDs.

## Release and rollback

The independent read-only `roadmap-spec-review` runtime reviewer returned no
material findings on 2026-11-25. This is specification review, not executable
acceptance or implementation authorization; installed/native/live evidence
remains unverified. At that time, E1a still required the spec-slice agent's
explicit proposal and approval (historical; E1a has since merged in PR42).

All requirements are specification scope, not permission to implement them in one
turn. See plan/tasks for approved-slice boundaries. Test current behavior before
changing reused safeguards. New behaviors need negative controls and focused tests;
use `npm run typecheck`. Update directly related usage/schema docs and unique
changesets for public behavior. No paid trials are authorized by test thresholds.

Rollback disables only the new mode/read projection through supported versioned
paths. Retain records/events/unknowns/quarantine/cycles and reconcile admitted
effects. Never reset the ledger, repin old approval or weaken a failing gate.
Mixed-version retained readers must be tested before schema rollout.
