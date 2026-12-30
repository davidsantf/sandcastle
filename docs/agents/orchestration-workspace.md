# User-local orchestration workspace

Requires Node 22.13+ and Git. The local SQLite file is the configuration source
of truth and also holds service, discovery and proposal records. Use the same
absolute file for every command and the core journal; do not copy it while a
service owns it. GitHub sources can explicitly link an allowed named `gh` account;
legacy unbound sources retain the current native account. The CLI's ADO read
transport uses an existing host-only `AZURE_DEVOPS_EXT_PAT`; embedded trusted
hosts may instead inject a bearer/PAT transport. Never put credentials in
configuration or generated prompts. This command does not log in or install tools.
For a consolidated operator runbook with diagnostics and supported profiles, see
[local Copilot lifecycle operations](local-copilot-operations.md).

## Onboarding

### Publishing a retained reviewed implementation

`workspace publish-reviewed --database <absolute-db> --file <authority.json>`
handles the explicit publication-only handoff after a reviewed implementation
stopped for missing publication policy. Stop/release the service first. Apply
one supported configuration revision adding only the exact project's
`publish-pr` grant and source's `runtime.changeRequests` target/draft and
`publicationReadiness: "trusted-local-reviewed"` rule. This is explicit host
authorization, not an unattended policy escalation.

The trusted local authority JSON contains `proposalId`, current
`configurationRevision`, the complete canonical `previousConfiguration`,
exact candidate `revision`, parsed native `reviewDigest` and `validationDigest`,
and a nonempty authorization `reason`. Digests use the repository's SHA256 JSON
digest. The command verifies historical configuration provenance and permits no
execution/source/scope/accounting change. Existing plan approval remains bound
to its original configuration; the new authority record grants only publication
of the exact reviewed candidate, never new model execution.

The host rechecks original approval, source, clean exact head, separate review and
completed execution, then reruns registered acceptance under current policy.
For marked initial reviews, it also revalidates the retained raw typed assessment
against the reserved envelope digest and stored verdict, just as automatic
publication readiness does. The caller must supply the actual retained review
digest; matching that digest alone does not make invalid review evidence clean.
It uses the stock lease-fenced registrar and concrete identity-bound publisher
for create-only branch publication, linked PR creation and remote readback.
Unknown publication is never replayed; a completed receipt can only be reread
and reattested. The retained task stays held for independent final proof and
remote checks. Trusted-local publication is not backend-attested or finished.

### Initial-review evidence binding and typed verdict

Each newly admitted initial-loop `review` request embeds a strict version-1
`evidenceBinding` with `producer: "initial-review"` in its existing `artifacts.verify`
wrapper, before reserving review history. This also applies after a scoped repair.
The original wrapper's validation, approved artifacts and original implementation
identity remain intact. Failed-validation `plan` and `fix` requests are unchanged.

The binding captures the actual invocation and unchanged intent, project/task/
branch, evaluated commit, captured optional baseline commit and literal scopes.
The task's symbolic base branch stays symbolic. It retains the existing host run
binding and digest, initial revision/current attempt, approved-artifacts digest,
and original implementation invocation/request digest. The complete supplied
validation is hashed; available revision/configuration/command identity and check
names, states, exit codes, coverage and output digests are normalized separately.
Absent optional metadata or baseline is explicitly `null`, not fabricated.
Minimal positive validation with nonempty passed checks remains supported;
partial per-check coverage stays partial. Unknown validation extensions remain
in the hashed wrapper, not additional envelope authority.

Malformed supplied metadata, revision/configuration disagreement, nonzero passing
exit codes or inconsistent complete per-check coverage stop before review
reservation/execution. `artifactsDigest` and `preBindingRequestDigest` hash the
complete artifacts/request **before** embedding either `evidenceBinding` or
`reviewContract`; `contractsDigest`
hashes the captured contract map. All use SHA256 of `JSON.stringify`, including
property order. History and the local launch recorder separately hash the final
dispatched request, including both attached fields. Initial-specific typed
instructions are included before envelope construction; the intent construction
is unchanged. There is no self-referential request hash.

Every newly dispatched initial or repaired review also receives
`artifacts.verify.reviewContract`:

```json
{ "schemaVersion": 1, "envelopeDigest": "<digest(evidenceBinding)>" }
```

The host reserves that exact contract in existing review history before dispatch.
The completed outer receipt's `artifact` must be one raw JSON object:

```json
{
  "schemaVersion": 1,
  "outcome": "assessed",
  "envelopeDigest": "<host digest>",
  "coverage": "complete",
  "summary": "<nonempty assessment>",
  "findings": [],
  "refutations": []
}
```

Each finding/refutation is exactly
`{"text":"<concrete evidence>","envelopeDigest":"<same host digest>"}`.
Outer findings must equal the typed findings' text array, in order. Refutations
alone do not request repair. The raw artifact is bounded to 64,000 characters;
each array is bounded to 100 items. Text must be nonempty and bounded. Unsupported
versions/fields, duplicate keys (including nested and escape-equivalent keys),
missing/truncated/fenced/trailing output, incomplete coverage, stale envelope/item
references and contradictory findings cannot become clean.

Instead of assessed fields, a non-assessed object contains exactly
`schemaVersion`, `outcome`, `envelopeDigest` and nonempty `reason`.
`outcome: "not_assessed"` or `"execution_error"` blocks as `failed`;
`"unknown"` or invalid/missing/stale evidence holds as `unknown`.
Known outer failure remains failed; interruption, timeout, malformed outer
receipt, head/request drift or unacknowledged persistence remains unknown/nonreplay.
The history transport state remains distinct from the typed assessment outcome.
Amendments and `APPROVAL_REQUIRED:` findings still require new approval.
Only assessed in-scope findings enter existing bounded repair, host revalidation
and fresh exact-envelope review.

The loop retains the raw review receipt it receives and its classified
`reviewVerdict` before downstream notifications or decisions. This is not a claim
to retain raw provider-stream/outer JSON bytes: the generic worker still parses
its outer receipt. Marked retained clean evidence must have a terminal completed
review on the exact binding/revision, matching resulting revision, no actionable
findings/amendments and a valid contract/raw assessment/retained-verdict pair.
Clean reuse and both publication consumers recheck that evidence without rewriting
or regrading it. Partial/malformed metadata or an unmarked terminal review after
marked history fails closed.

Initial review does not acquire post-PR merge parents, remote/retained heads or
full static diffs. `sourceTimestamp: null`, `trust: "trusted-local"` and
`backendAttested: false` describe its limits. The binding is not a verdict,
tool-less capability, remote freshness proof, independent attestation or
publication authority. Records with neither typed history field anywhere retain
their historical mode without backfill or relabeling; reserved/unknown records
never replay to obtain a binding or contract. Removing all additive metadata
cannot be distinguished from an unmarked historical record; this is trusted-local
compatibility, not cryptographic tamper attestation.
Source/configuration/account/owner guards, read-only controls, issue cycle/credit
accounting and independent publication gates remain unchanged.

### Post-publication conflict and feedback handoff

The published task is not terminal. To enable the **installed worker** loop, add
an exact PR allowlist to its existing source publication rule through revisioned
configuration:

```json
{
  "sourceId": "my-source",
  "targetBranch": "main",
  "draft": true,
  "publicationReadiness": "trusted-local-reviewed",
  "followup": { "pullRequests": [123], "reviewComments": "fix" }
}
```

The stock workspace tick selects this published lifecycle before new intake.
It owns one native Agency finish-pr process under the workspace service owner.
The observer runs outside a Git checkout, so its mechanical target merge/push
path is unavailable. The host merges the exact reported conflicting target into
the source (never rebase/force-push), permits model edits only in original scopes,
and verifies any imported out-of-scope files exactly match the target. Clean
target advancement alone never authorizes a merge.

Each captured batch reserves one cycle in the original issue ledger, shared by
its native plan/fix/separate-review calls. Registered acceptance must pass with
nonzero scope. Known actionable acceptance/review failures start a new counted
repair from the retained failed candidate; repeated normalized failures and the
existing ten-cycle ceiling stop the loop. Financial caps, if configured for
another workflow, remain enforced.

After review, the worker checks the original native snapshot, ordinarily updates
the same source branch, posts attributed per-thread responses, checks freshness
again before resolving review threads, and resumes native observation with exact
thread-qualified reply IDs. Out-of-scope work is explained/deferred rather than
implemented. No ready transition, PR merge, auto-merge or final attestation is
granted.

The rule's `draft` flag controls creation, not a later human readiness choice.
Follow-up preserves the PR's current draft/ready state, binds it at admission,
and stops if that state changes during a repair. The current native follow-up
transport is GitHub-only.

CAS-protected cursors persist admission, child PID/host, exact pending
acknowledgment and each reply/resolution reservation. Restart refuses a second
observer when the old process may survive. Reserved model phases never replay.
A lost push response is recovered only by exact same-PR/head readback, without
another push; uncertain replies require an exact unique account/body/marker
match, and uncertain resolutions are reread. Unknown evidence stops. A worker
pass deadline interrupts observation; only a verified running process is a live
watch, not its saved journal.

Pause fences new native admission while an already-admitted model phase drains
under its original owner/configuration and exact phase reservation. Its usage
and terminal receipt can settle without the superseded pause-control guard.
The controller then returns paused before another phase, push or observation.
Stop, deadline and narrowed focus still cancel native settlement. Ordinary
operation cancellation semantics are unchanged.

Separate reviewers receive the current fix receipt and revision-bound parent,
scope and full literal-scoped diffs against the exact target and retained local
head. These are host observations, not backend attestations; passing acceptance
alone never substitutes for review of merge provenance.

The post-PR implementation artifact additionally contains `evidenceBinding`, a
strict version-1 host-captured binding. It identifies the actual invocation and
unchanged intent, project/task/branch, candidate/base revisions and literal
scopes. It retains the full provenance (remote/retained heads, merge parents,
changed paths and both scoped diffs), plus registered validation configuration
revision, commands digest, check identities/output digests and positive coverage.
Contradictory revisions/scopes, missing provenance or inconsistent passing-check
coverage prevent review reservation and model dispatch. An empty retained-head
diff is valid when reusing an unchanged candidate; the target diff remains required.

`artifactsDigest` hashes the complete request artifact map **before** adding
`evidenceBinding`: this includes the original post-PR `implement` artifact
(retained implementation, fix receipt and provenance), `verify`, and every other
retained stage artifact. `contractsDigest` hashes that request's contract map;
`preBindingRequestDigest` hashes the complete pre-binding request. These use the
existing SHA256 of `JSON.stringify` convention (including property order), not a
self-referential hash. The launch recorder independently hashes the final request
with the binding embedded. Captured nested evidence is detached from input
references. `sourceTimestamp: null` explicitly means the producer has no
authoritative source timestamp; local capture does not establish remote freshness.
No request/receipt format, persisted legacy review, read-only profile, ownership,
accounting or publication authority is replaced by this evidence.

#### Exact-head readiness (opt-in)

Add `"readiness": { "comment": true }` to the same `followup` object to make the
worker observe exact-head readiness once native observation reports nothing to
fix. A handoff is still repaired first, and a merged PR is not observed. Enabling
it changes the configuration digest, so an already-retained worker cursor needs
the usual explicit reconciliation.

For the current PR head, the worker:

- runs the registered `runtime.localValidation` checks once per head and reuses
  the retained result for that head (no registered checks means never ready);
- reads any agent evidence retained for that exact head;
- reads the PR, repository policy, required checks and reviews twice, read-only.

The result is `ready` only with an authorized human approval (a non-bot,
non-author reviewer with write, maintain or admin access) on that exact head,
passed local validation for it, and no pending, failed or ambiguous required
check. Any change between the two reads makes it `stale`. The worker returns
`state: "ready"` with the readiness record; otherwise it keeps the native outcome
and attaches the record.

**Risk-evidence lane (#91).** On GitHub follow-ups with `readiness` configured,
the workspace tick runs a separate risk-evidence lane beside the PR worker unless
`readiness.risk` is `false`. ADO follow-ups reject `risk: true`. The lane is the
only writer of risk records. Each run has its own 60-second budget and repeats
every 30 seconds while the worker runs. A run reads the PR head and base with
GET, fetches missing commits locally without writing `FETCH_HEAD` or running
auto-gc, classifies them with `readGitPrRisk` and re-reads the PR. It records
one write-once tier per PR, head and base. It never writes to GitHub. A moved
head, unfetchable commit, failed run, or a Git read that is unbound to the exact
head and base or fails (for example a timeout or local Git override) records
nothing and only adds a tick diagnostic; the next run retries it. The worker,
native observer, credential setup and readiness never
await the lane. After the worker settles, no new run starts and an in-flight run
is aborted after a 5-second grace, so the lane cannot hold the tick for a full
run budget. Readiness reads
the record locally and attaches it as `risk` only when it matches the exact
observed head and PR base. It renders one `Risk tier` line, so the sticky
comment shows it when `comment` is `true`. The tier refreshes after the next
readiness observation, never changes the readiness `state` and is never
agent evidence. It does not skip or weaken approval, review or validation.

**Own readiness comment (#120).** The sticky readiness comment is never
reviewer feedback. The worker records its GitHub node ID with the comment and
passes it as `--ignored-thread` to every native watch. If a create receipt was
lost or an older record lacks the node ID, the next handoff settles it with
GitHub GETs only. The match is on the comment's marker, author and body digest.
A handoff that references only that comment is not admitted. It starts no
repair and spends no cycle, and the watch is re-observed on the next pass. In a
mixed handoff the comment is listed in `hostOwnedThreadIds` and left out of the
repair plan. Other comments by the same account are handled as before. If later
writes stop because a write's evidence mismatches, the verified node ID stays
ignored. A comment deleted on GitHub, or one whose create could not be confirmed
(`unknown` without a recorded ID), cannot be ignored. If its identity cannot be
settled, the handoff stays unadmitted, with a diagnostic, until a later pass
settles it.

When the base branch requires approval of the most recent push, readiness reads
the latest push to the PR head ref from the head repository's GitHub activity.
That push must land exactly on the head, and an authorized human other than the
pusher must approve the head after that push; the pusher's own approval and an
earlier approval of the same commit never count. Missing,
inaccessible or mismatched push activity keeps readiness `unknown`.

When the base branch requires code-owner review, readiness reads the
CODEOWNERS file at the base branch's current tip commit (`.github/`, then the
root, then `docs/`), GitHub's CODEOWNERS error list and up to 1000 changed files, all
read-only. Every changed path (renames under both names) whose last matching
line names owners needs an authorized human approval of the head from one of
those owners. The PR author's approval never counts. Paths owned by a team or
an email address, unsupported pattern syntax (`!`, `[ ]`, `?`, `\`, or `**`
mixed with other characters in one segment), an unreadable base branch tip, any
reported CODEOWNERS error, a missing or unreadable file, or 1000 or more
changed files keep readiness `unknown`. Team membership is not read, so no
`read:org` scope is needed. Repository policies readiness does not evaluate,
such as conversation resolution, linear history or unrecognized ruleset types,
keep it `unknown` and are named in its reasons.

ADO pull requests use a readiness-only follow-up. On an ADO source with
`azure-cli` authentication, set `"reviewComments": "none"` and
`"readiness": { "comment": false, "ado": { "authorizedApprovers": ["<identity GUID>"], "deadlineMs": 60000 } }`.
The worker then runs the registered local validation once per head and reads
the PR, policies and iterations twice through the identity-bound Azure CLI
transport, GET-only. It retains the record and returns `ready` only when
readiness is ready. It does not fix review comments, push, write a comment or
thread, vote, set auto-complete, complete or abandon the PR. Missing local head
commits are not fetched, so validation is not passed and readiness is not
ready. `deadlineMs` (5000-300000, default 60000) bounds each observation; when
it expires, readiness is `unknown`. ADO follow-up rejects `reviewComments: "fix"`,
`comment: true` and `failBeforeFix`, and GitHub follow-up rejects `readiness.ado`.

ADO votes carry no commit, so they count only when every blocking
minimum-reviewer policy resets votes on push and the latest iteration is the
head; "require a vote on the last iteration" alone does not bind them. Only
votes from identities listed in `authorizedApprovers` count. Group, creator,
service-identity and declined votes, and the last pusher's vote when the policy
blocks it, never count. A -10 or -5 vote blocks. Required reviewers must each
approve, and group required-reviewer policies are `unknown`.
The ADO hub names reviewer policies `ado-human-gate:<id>` so readiness judges
them only through this human gate.

A required-reviewer policy with path filters is judged against the head
iteration's changed paths (renames under both names), read with one GET of up
to 2000 changes, and only when such a policy exists. ADO does not document its
filter semantics exactly, so the matcher over-matches: `*` crosses `/`, case
is ignored, a pattern without a leading `/` matches at any depth and every
pattern covers its descendants. A matching policy's reviewers are required. A
policy that matches no changed path is skipped only when ADO's own evaluation
of it is `notApplicable`; the evaluation alone never skips a policy. `!`
exclusions, `?`, `[ ]` or `\` in a filter, 2000 or more changes, a list ADO
reports as incomplete, or any disagreement keep readiness `unknown`.

With `comment: true`, the host maintains one marked PR comment and edits it in
place when the result changes, including naming the superseded head after a push.
An uncertain comment creation is accepted only when exactly one marked comment
from the source account matches. Otherwise it is recorded as unknown and never
posted again. A creation that GitHub answers with an HTTP error, including a
rate limit, and a failed edit are retried on the next pass without failing the
worker. A deleted comment stops further writes. The comment is evidence only: human approval remains the only merge
gate, and the worker makes no approval, merge, auto-merge, ready-for-review or
close call.

Producers such as fail-before-fix proof and reviewer model-family evidence
attach through `writePrReadinessEvidence`, one item per head and kind. The
reviewer/implementer relationship comes from the terminal initial-loop review
bound to the completed publication and its exact head, or, for a later head,
from the single pushed post-PR follow-up whose typed clean review covered that
exact revision. That follow-up review is paired only with the completed fix of
the reviewed revision: the same operation's fix or, for a `reuseCandidateFrom`
candidate, the source operation's fix while its retained record still matches the
digest bound at `begin`. Any other pairing is recorded as `unknown`. Readiness
shows that recorded relationship for a reused-candidate head only while the
source record still names the same key, proposal, candidate revision and fix;
otherwise it shows `unknown`.
Missing or ambiguous model telemetry is shown in the optional comment as
`unknown` without retaining a readiness evidence item. Heads without a host
review omit the line.
Model-family evidence is informational and never changes readiness or satisfies
the human gate.

To have the host produce fail-before-fix proof, add `failBeforeFix` to the same
`readiness` object. This declares the followed PRs as bug fixes:

```json
"readiness": {
  "comment": true,
  "failBeforeFix": {
    "testFileSuffixes": [".test.ts"],
    "targetChecks": ["unit"],
    "protectedChecks": ["typecheck"]
  }
}
```

Check names must be labels of the source project's `runtime.localValidation`
entries, so no new commands are introduced. Once per PR head, the host:

- selects the proof tests itself: files added or modified between the merge-base
  and the head whose paths end with a listed suffix;
- runs the target checks on a detached merge-base worktree with those files
  copied in, then runs the target and protected checks on the exact head;
- records `proved`, `refused:passes-on-base`, `refused:fails-on-head`,
  `refused:broke-protected-checks` or `unknown` as one readiness line.

No matching test files, or an unregistered check, missing base or failed run, is
`unknown`, never `proved`. If the PR's exact base or head commit is not in the
local clone, the host fetches it with the source account first. If that fetch
fails, nothing is recorded and the next pass retries. A head that already has a
proof is not rerun, so an `unknown` stays retained until a new push. A head that
moves during the run discards the proof. The line is display-only: it does not
change the readiness state, and `proved` is evidence, not approval. Refusals are
not yet routed to repair.

To classify tasks instead of treating every followed PR as a bug fix, add
`kindLabels`. Each kind lists issue labels (1–20 per kind, and a label may
belong to only one kind):

```json
"failBeforeFix": {
  "testFileSuffixes": [".test.ts"],
  "targetChecks": ["unit"],
  "protectedChecks": ["typecheck"],
  "kindLabels": {
    "bugFix": ["bug"],
    "feature": ["enhancement"],
    "documentation": ["docs"],
    "refactor": ["refactor"]
  }
}
```

The host reads only the labels in the human-approved proposal snapshot. If
exactly one kind matches:

- **bug fix**: the proof above runs.
- **feature**: records `not-assessed` with the matching label.
- **documentation**: the host checks the merge-base-to-head diff itself. A diff
  that only touches documentation files is `not-assessed`. Any other change is
  `unknown`.
- **refactor**: no line may be removed from a test file
  (`refused:removed-test-lines`, with no checks run). The protected checks then
  run on the exact head: if all pass, the result is `not-assessed`; if one fails,
  it is `refused:broke-protected-checks`. With no protected checks configured,
  the result is `unknown`.

No matching label, labels from more than one kind, or an oversized diff records
`unknown`, never a guess. Without `kindLabels`, behavior is unchanged.

`workspace pr-followup --database <db> --file <operation.json>` exposes the same
trusted host primitives for a **stopped/released** service. Do not start a second
watcher beside the worker:

1. `{"action":"begin","proposalId":"<digest>","operationId":"<fresh UUID>","expectedHead":"<remote SHA>","targetRevision":"<reported conflicting target SHA>","handoff":{},"plan":"<scoped repair plan>"}` reserves one cycle in the original issue ledger. Replace `handoff` with the actual complete structured native result, including its opaque feedback token and thread-qualified IDs. The operator supplies this trusted-local input, never a worker or review comment.
2. Resolve only the reported conflict by merging the target into the source, never rebasing or force-pushing. Preserve original commits. Commit the candidate and call `{"action":"review","proposalId":"...","operationId":"...","revision":"<candidate SHA>"}`. Registered host acceptance must pass with nonzero scope before a fresh, read-only native reviewer launches. Reviewer usage settles in the original issue ledger.
3. Call `{"action":"push","proposalId":"...","operationId":"...","revision":"<same reviewed SHA>"}`. The command checks exact branch, target, original ancestry, approved scopes and a separate clean review before an ordinary fast-forward push and remote readback. Thread-bound work also invokes the installed Agency native read-only snapshot comparison with the exact captured token/account; conflicts or an unavailable checker stop publication. This does not start a second watch. A target move is not permission to merge again.
4. Resume the same native finish-pr owner. Persist the actual returned result using `{"action":"acknowledge","proposalId":"...","operationId":"...","receipt":{}}`. For thread-bound work, include the exact original acknowledgment as `acknowledgment` and the native receipt confirming its committed token. Conflict-only handoffs have no token: record the actual resumed observation without inventing one.

If host preparation fails before fix admission, a stopped/released operator can
call `{"action":"rearm-preparation","proposalId":"...","operationId":"...","reason":"<verified recovery evidence>"}` once. It requires an unchanged local head,
no dirty worktree or pending merge, no fix execution history (including
tombstones), and no fix accounting admission. Atomic absence/ledger guards
reject racing admissions. The completed plan, old request/deadline and recovery
audit remain; the worker continues the same operation/cycle with one new bounded
fix window. Admitted or ambiguous work cannot be rearmed. Preparation errors
persist their step and error code without storing credential-bearing output.

For an interrupted **read-only plan**, a stopped/released operator can use
`{"action":"quarantine-plan","proposalId":"...","operationId":"...","sessionId":"<native UUID>","sessionDigest":"<events.jsonl SHA256>","reason":"<verified stop evidence>"}`.
The prior local owner must be proven dead; independently verify its native children
are stopped before recovery. Exact model/session/request/worktree binding and an
unchanged clean candidate are required. This is available only with
`creditEnforcement:"none"`: billing stays unknown, history and the admitted request
remain, and the invocation cannot replay. Partial quarantine writes resume
idempotently; no zero settlement or successful phase is invented.

An explicit new `begin` can include `localHead` and `reuseCandidateFrom` (the
previous operation UUID) to reuse its actual completed fix and passing,
revision-bound acceptance. It requires the existing worker cursor to identify the
closed interrupted plan and the same retained handoff/candidate. This reserves a
**new** shared issue cycle and rearms that single worker cursor. The worker reruns
acceptance and separate review with original merge provenance before ordinary
same-PR publication; it does not replay the canceled plan or old implementation.
No automatic deadline extension, cycle reset, merge or spending-policy change
is implied.

These are trusted-local observations, not backend attestations. No command marks
the PR ready, merges it, enables auto-merge, relaxes remote checks, or grants final
proof. A saved observation is not a live watcher. Review-reserved outcomes never
automatically replay after a crash; push recovery reads back without repushing.
A known blocked review may
start a fresh counted repair with `begin.localHead` bound to that exact blocked
candidate; history and credits remain intact. Check again immediately before
each remote thread resolution through native finish-pr, registering exact
thread-qualified reply IDs. Checks and remote mutations are separate,
non-atomic requests; preserve the original token and exact acknowledgment
payload until the native receipt confirms it. Never manufacture a handled
baseline from a fresh comments listing.

```powershell
sandcastle orchestrate workspace init --database C:\work\orchestration.sqlite --id my-work
sandcastle orchestrate workspace add --database C:\work\orchestration.sqlite --id api --repository-root C:\work\api --github my-org/api --mode integrated
sandcastle orchestrate workspace add --database C:\work\orchestration.sqlite --id app --repository-root C:\work\app --ado-organization my-org --ado-project Apps --ado-repository app --mode integrated
sandcastle orchestrate workspace list --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace validate --database C:\work\orchestration.sqlite
```

Registration requires an existing exact Git checkout root, not a subdirectory.
It does not clone, change remotes, create a PR, or grant any effect permission.
Validation checks checkout roots/origins, native command flags, exact installed
phase definitions, focus and discovery registration. Its readiness output
separates `missingConfiguration` from `missingCapabilities`; unavailable executed
identity remains blocked in the default strict mode even when every local file
and flag is valid. Trusted-local mode is a separate explicit trust policy, not
backend attestation. Add
`validate --live` only to perform explicitly granted repository read-access
preflights. Item-level team/iteration/query membership is independently checked
during intake and refresh, not established by that preflight. It never launches a worker or performs hub writes, and zero evaluated
sources is not live verification.

`remove --id api` removes local registration only. It refuses to remove a project
referenced by a contract route; first use `route-remove`. It never removes the
repository or a remote item. Associated focus grants, priorities, discovery
sources and task templates are removed from configuration. Retained evidence is
not deleted. `--revision N` on edits rejects stale intent; every edit also uses
an atomic version comparison against its initial read.

## Trusted JSON setup

Pass plain local JSON files with `--file`. These files are host configuration,
not work-item instructions. Unknown fields in focus/routes/runtime/sources fail
validation. No executable authority module is loaded by workspace onboarding.

## Linked allowed accounts

For GitHub sources, configure a specific existing account and its allowlist:

```json
{
  "kind": "github-cli",
  "account": "configured_user",
  "allowedAccounts": ["configured_user"]
}
```

Save this credential-free JSON locally and apply it with the current exact
configuration revision and source ID:

```powershell
sandcastle orchestrate workspace discovery-authentication --database C:\work\orchestration.sqlite --revision 4 --id github-source --file C:\work\github-account.json
```

This updates only the source authentication through the existing revision fence;
it does not remove/recreate the source, change focus or grant permissions.
All sources for the same GitHub repository must agree on their selected account.
The selected account must be in the nonempty allowlist; duplicates, unregistered
source IDs, stale revisions and provider mismatches fail validation.
Configuration changes invalidate old approval bindings, never migrate approval or
clear unknown invocations. Do not edit active unknown evidence to force recovery.

## Advancing from investigation to execution

Plan publication preserves complete investigation, specification and plan
artifacts. Workflow comment bodies are limited to62,000 characters before the
binding marker, leaving headroom below GitHub's issue-comment limit. Oversized
or unsafe content is rejected before the comment write, never truncated.

An investigation-only override is a temporary scope fence, not the complete
coding workflow. Approval of that investigative plan cannot authorize code edits.
Once the local implementation scope is established, replace the override with a
real executable task template, literal code/test scopes and matching trusted local
validation. Unverified remote API details can remain an explicit upload gate while
the offline interaction, approval and adapter-boundary code is implemented and tested.
Never equate implementing that boundary with permission to upload an actual report.

Use a revisioned, atomic configuration replacement when task scopes and validation
must change together:

```powershell
sandcastle orchestrate workspace list --database C:\work\orchestration.sqlite > C:\work\configuration.json
# Edit the exported trusted JSON; retain its current revision and workspace ID.
sandcastle orchestrate workspace configure --database C:\work\orchestration.sqlite --revision 24 --file C:\work\configuration.json
```

`configure` validates the complete replacement before one configuration CAS; it
rejects stale revisions, changed workspace identity and mismatched acceptance argv.
It never imports, resets or modifies execution/proposal evidence. For installed
workers, use the existing cooperative exclusive-maintenance path before changing
scope, then restart the same canonical worker. Do not edit the live database directly.

The new configuration requires a genuinely new executable plan and fresh approval
after its publication; old plan approval is not carried forward. On approval,
the ordinary workflow proceeds through implementation-ready, implementing,
separate review and finished only after trusted checks and review pass. The default
cap remains ten implementation/review pairs. PR publication, pushes, merge,
deployment and each exact report/destination upload retain their separate grants.

Native discovery and workflow reads/writes retrieve only the selected account's
existing `gh` credential and verify its actual `/user` identity before repository
requests. Ambient tokens cannot override this selection. Credentials stay in
process memory, not configuration, prompts, logs or journals; no global
`gh auth switch`, login, installation or account fallback is performed.
Missing credentials, identity mismatch and repository403 are genuine blockers,
even if another installed account is an administrator. An approver is a workflow
role, not an automatic choice of execution credential.

Legacy sources without a binding preserve their existing ambient-account behavior
for compatibility; they do not claim account enforcement. Azure DevOps retains
its separate `azure-cli`/`expectedIdentity` authentication and Observe/write gates.
This GitHub binding does not select or repair the inference provider's account,
and does not change the Copilot app's own PR-tool account selection.

## GitHub label workflow

Opt a GitHub issue source into `workflow: {"kind":"github-labels","approver":"exact-login"}`
with `includeReviewFeedback:false`. Native source refresh excludes host stage/comment
churn from the approval revision, but changes to title/body/assignment/unrelated
labels invalidate it. Initial admission still requires assignment OR the exact
configured opt-in label. Each verified host stage transition adds the next stage
and removes all previous workflow stages, including `orchestration-ready`, while
preserving unrelated labels. The intermediate add/remove sequence is journaled;
only an exclusive, remotely verified stage is confirmed.

Before removing ready, the host journals admission for that exact issue, source
configuration and configuration revision. Retained label-only work is refreshed
directly even when it no longer appears in the ready discovery lane. Continuity
requires that journal evidence and a remaining workflow stage; a stage label
alone never admits new work. Fresh open-issue, native scope, content revision,
approval and unresolved-execution checks still apply. Configuration changes
require fresh assignment/opt-in admission; continuity is not approval.

| Label                                | Owner/action                                                                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orchestration-ready`                | User makes an issue eligible; host removes it on the next verified stage transition; assignment also remains valid eligibility                                      |
| `orchestration-planning`             | Agent begins actual named investigation/specification/planning                                                                                                      |
| `orchestration-user-approval`        | User reviews the published exact source/configuration/plan digest                                                                                                   |
| `orchestration-implementation-ready` | Configured GitHub user adds this label after that plan comment, or host adds it after verifying that user's exact new approval comment; previous stages are removed |
| `orchestration-implementing`         | Host validates approval and dispatches implementation or an approved-scope fix                                                                                      |
| `orchestration-reviewing`            | Separate read-only reviewer examines the exact implementation commit, approved artifacts and actual local validation                                                |
| `orchestration-finished`             | Reserved for genuine implementation, validation and required review/proof completion; not admission, merge or deployment                                            |

This source does **not** use automatic bounded-local policy approval. Pre-existing,
third-party or stale labels cannot approve. Approval is bound to the exact
published comment and attributed immutable label event, or the exact provider
approval comment. Removing/replacing label approval before dispatch blocks it;
host stage cleanup is journaled separately.

The configured approver may instead post a **new issue comment containing only
`plan approved`** (case-insensitive; surrounding whitespace is allowed).
Its provider-created timestamp must be strictly later than the current published
plan's timestamp, and its provider-updated timestamp must equal its creation
timestamp. Missing timestamps, quoted/negated/incidental phrases, extra text,
other authors, edits, equal/older comments and stale source/configuration/plan
bindings cannot approve. Approval is journaled against that exact publication
and comment ID, never reused for another plan. The host then adds
`orchestration-implementation-ready` and removes previous stages. It rereads
both comments before granting approval and before dispatch; editing/deleting
the approval comment invalidates its proof. A label added by this host transition
cannot be reinterpreted as independent user approval after comment revocation.
Investigation-only restrictions still block implementation, regardless of either
approval form. Comments never execute commands or widen scope.

For retained older plans whose source hash included `orchestration-ready`, fresh
GitHub facts must reproduce that exact legacy hash before preserving the binding.
Recovery of a superseded published plan additionally verifies its journaled
comment ID, body digest and provider creation timestamp, unchanged configuration
and artifacts, and proven nonexecuted replacements. This preserves the original
plan and approval requirement rather than publishing a replacement plan for
stage-only churn. Changed content, assignment or unrelated labels and unresolved
invocations remain blocked; uncertain provider reservations are never cleared.
Unknown prior invocations across issue revisions block duplicate launch.
The host may create only the seven workflow labels and post necessary plan,
status and actionable findings comments. Issue text never grants write authority.
Remote effects reserve before mutation; exact retained remote evidence can
confirm an uncertain write, otherwise it is held rather than blindly retried.
Existing stale stage combinations are cleaned only by a supported, freshly
verified transition, not by guessing approval or replaying old effects. Provider
stage/comment mutations require execute mode and an exact `publish-item` grant
inside the current focus. Observe mode grants no board writes or execution;
this GitHub workflow does not add Azure DevOps tag mutation or comment-approval
support. An Azure DevOps Observe source remains discover-only.

Findings produce one deduplicated issue comment tied to reviewed commit/plan and
local validation, then automatically return to implementing and a fresh review.
Reviewer findings prefixed `APPROVAL_REQUIRED:` or any artifact amendments stop
automatic fixes and return to user approval; they never widen approved scope.
Separate invocation means actual read-only tool enforcement, **not** independent
backend identity attestation. Missing critical/independent evidence still blocks
completion, so this native host does not currently set `orchestration-finished`.
Failed/unknown reviewers, synchronization failures and exhausted limits are
visible blocked outcomes, not successful reviews.

### Native publication handoff

The generic orchestration core already registers a source-linked PR in `verify`
before checking its remote CI/policies. Native workspace hosts can now reach that
existing durable protocol through the optional `lifecycleHost` passed to
`createWorkspaceNativeTick` or `createWorkspaceNativeDispatcher`. Independent
policy remains a trusted JavaScript host integration, **not** JSON worker
authority. The stock workspace tick/CLI now selects the real host-owned
`createNativeChangeRequestPublisher` unless a trusted host overrides it.

```mermaid
flowchart LR
  A[Fresh approved plan] --> B[Scoped implementation]
  B --> C[Actual local validation]
  C --> D[Separate read-only review]
  D -->|Scoped findings| E[Bounded repair]
  E --> C
  D -->|Clean| F[Independent phase policy]
  F --> G[Publication authorization]
  G --> H[Publish branch and linked PR]
  H --> I[Remote acceptance and checks]
  I --> J[Final review and independent policy]
  J --> K[Finished, not merged]
```

In addition to existing plan, source, model/account, issue-budget and scope gates:

- Grant `publish-pr` explicitly inside the current project/team/iteration focus.
  Plan approval or `implement`/`publish-item` permission does not grant it.
- Bind the discovery source to an allowlisted GitHub CLI account or an Azure CLI
  `expectedIdentity`. An unbound account/PAT is not publication authority.
- Set a revisioned `runtime.changeRequests` entry such as
  `{"sourceId":"assigned-api","targetBranch":"main","draft":true}`. The source must
  have one matching task template. A retained implementation base commit is not
  inferred to be a PR destination; duplicate sources, commit destinations and
  omitted draft choices are rejected.
- For the unchanged strict path, supply `WorkspaceNativeLifecycleHost`: trusted `authorize`, `assessPhase`,
  `afterTask`, `validate` and `observe` implementations. Optional
  `publisher(target)` overrides the built-in adapter.
  The existing Cowork change-request publisher contract remains: `authorize`
  decides the exact operation, `create` publishes the branch and linked PR,
  and `attest` independently confirms the actual account/repository, head,
  target, linked source and revision. A model-generated receipt is not evidence.

The stock CLI also supports an explicitly opt-in **publication-only** policy.
Set `publicationReadiness: "trusted-local-reviewed"` on the exact source's
`runtime.changeRequests` entry through normal revisioned configuration. Omission
keeps the strict behavior; merely installing the capability does not enable it.
Changing this policy invalidates old configuration/plan approval bindings.

This mode requires trusted-local execution, a fresh human-approved proposal,
passing host-run nonzero acceptance and a clean **separate** read-only CLI
review on the exact current head. Review repairs are revalidated. It uses the
stock concrete GitHub/ADO publisher without injecting a lifecycle host.
All existing budget, account, grant, source/configuration, branch/target,
reservation, ownership and per-effect fences still apply. It cannot override
a supplied lifecycle host's independent policy decision.

A source that also has an
[automatic bounded-local policy](orchestration-intake.md#automatic-bounded-local-policy)
rule can additionally opt in with `publicationAuthority: "bounded-local-policy"`
on the same `runtime.changeRequests` entry. Configuration rejects it unless the
entry uses `publicationReadiness: "trusted-local-reviewed"`, `draft: true` and
trusted-local execution, and a `proposalPolicy` rule exists for the same
source. With it, the current revision-bound `policyDecision` stands in for the
human proposal approval for **draft** publication only; omission keeps the
human-approval requirement. A stale policy/template or configuration revision
still blocks. The readiness record states `authority: "bounded-local-policy"`
with `approvalDigest` bound to that decision; it is never described as a human
approval. Exact-head human PR approval remains the only gate before a PR becomes
ready or is merged, and the explicit `publish-reviewed` command still requires
a human-approved proposal.

Publication readiness is a separate durable record: `trust: "trusted-local"`,
`backendAttested: false`, exact request/revision, approval/validation/review
digests, and the unchanged `needs-human` independent phase policy. It is **not**
a manufactured passing phase-critic or backend attestation. The core permits
only PR registration, records the linked PR on the task, then holds it
`needs-input`. Independent phase/final proof and required remote checks remain
mandatory; remote CI has not been declared green or even observed by this mode.
It does not autonomously resume the strict lifecycle after publication.

```mermaid
flowchart LR
  A[Fresh human approval] --> B[Scoped implementation]
  B --> C[Host validation]
  C --> D[Separate clean review]
  D --> E{Explicit publication policy}
  E -->|Absent| F[Independent phase proof required]
  E -->|Trusted local opt-in| G[Fenced branch and linked PR]
  G --> H[Hold for independent proof and remote checks]
```

Missing publication prerequisites name the project, hub, account, head, target,
draft choice and precise missing grant/integration in the durable needs-input
reason. Passing validation or local review does not satisfy independent backend,
critical approval or final completion proof.

Before publication, the native host rechecks current approval/source/config,
the exact clean review binding, revision-bound passing nonzero validation and
the actual Git head. On the strict lifecycle path, a scoped review repair must
be revalidated and independently assessed on its new head. The host explicitly
records `supersedesRevision` for that repair; the core independently resolves the
new head, requires current nonvacuous policy proof and preserves the original
implementation checkpoint. Publication-only readiness instead requires the
revalidated head and separate clean review, retaining the independent-policy hold.
Ordinary critics still cannot silently change source, and verification/review
stages cannot use this amendment path.

Publication reserves an immutable intent before effects and re-fences ownership
after asynchronous authorization and immediately before each branch/PR effect.
Each native transport effect rechecks exact current approval, validation/review
binding and source head, then fences the original journal lease/reservation.
Unknown/reserved outcomes cannot be retried
automatically, including after restart; completed registration is independently
reattested. For GitHub only, rerunning `publish-reviewed` with the same authority
can register an already-created PR from a retained PR-create fence. It reads
the exact branch pair across all PR states and requires one result, an open PR
with the expected author, title, body, draft status and commit, the issue
timeline link, and the same remote branch head. The lookup never pushes or
creates. A retained GitHub `branch-push` fence written by this version can
continue when no PR exists in any state for the branch pair. If the remote
branch is absent, it re-takes the `branch-push` fence and repeats only the
create-only push (`--force-with-lease=<ref>:`) of the approved revision. Git
creates an absent ref, reports an already-equal ref as up to date, and rejects
any other value. A stranded push from the crashed attempt and the replay can
therefore cause at most one change, absent → approved revision. The branch must
then read back exactly, and the PR-create fence precedes a single POST. A
different branch, any existing PR, or changed authority stays held. A lost lease
stops only that attempt before any POST; a later run that holds the lease may
resume the same record. A stranded push that lands after an operator later
deletes the branch can still recreate it. Missing or
ambiguous PR evidence and legacy unnamed effect reservations remain blocked;
ADO behavior is unchanged.

`src/OrchestrationNativePublisher.live.test.ts` is an opt-in live probe of these
GitHub recovery paths. It is skipped unless `SANDCASTLE_LIVE_GITHUB_REPO`,
`SANDCASTLE_LIVE_GITHUB_ACCOUNT`, `SANDCASTLE_LIVE_GITHUB_ISSUE` and
`SANDCASTLE_LIVE_GITHUB_TOKEN` are set. It drives the real publisher, registrar
and file journal against that repository, simulates a host crash before and
after the provider stores the branch or PR, then reopens the journal and
recovers. Each case pushes a throwaway branch and may open a draft PR that
references the issue; every probe PR is closed unmerged and every probe branch
deleted, even on failure. Use it only against a repository where throwaway PRs
are acceptable.

`src/OrchestrationNativeLifecycle.live.test.ts` uses the same variables to run
the serial lifecycle live. It observes the issue through real GET-only reads,
plans, implements and reviews through **injected** model calls (no Copilot
runs), runs host validation, and lets the stock publisher push a probe branch
and open a real **draft** PR under the opt-in bounded-local publication
authority. It then reads PR readiness live, which stays not ready because no
human has approved the exact head. Without the opt-in, the same setup publishes
nothing. A guard aborts any other provider write before it is sent; only its
cleanup closes probe PRs unmerged and deletes probe branches. On a base branch
without protection, live readiness reports human approval and required checks
as `unknown` rather than `pending`, because the review policy cannot be read.

PR registration precedes remote checks, so there is no
finished-before-PR circular gate. Pending/missing/failed checks, final review or
final policy still prevent completion. Publication does not authorize merge,
deployment, uploads or broader edits.

Host integrations can call `readGitPrRisk(repositoryRoot, targetRevision,
headRevision, signal)` with exact revisions to collect an **informational risk
tier** and reason. The result includes the verified head, pinned target and
merge base when available, or a conservative high tier when the inventory
cannot be verified. Native GitHub readiness records this tier automatically
(see the risk-evidence lane under exact-head readiness); integrations should
likewise collect and record risk separately from mandatory
readiness, validation and PR observation. Sandcastle reads Git numstat using
the installed host's policy and merge-base attributes, not rules or attributes
from the candidate checkout. Sensitive paths (including substring matches),
classifier/rule or attribute changes, test line removals, renames,
binary or unavailable diffs, changes of at least 500 lines, and more than 500
file entries are high risk.
Other documentation-only changes are low; for remaining changes 100 to 499
changed lines are medium, and smaller changes are low. The tier does not change
approval, review, validation, or merge policy. An embedding Cowork host
can supply `createGitCoworkClassifier(identifyAuthor)` to its existing `classify`
callback: high maps to `critical`, low and medium to `ordinary`. This is not
enabled by default for Cowork.

The built-in publisher uses installed Git plus the existing named `gh` account
selection or Azure CLI identity-bound ADO credential. GitHub/ADO REST calls create
the PR and independently read its repository, author, branches, draft status,
intent marker, source issue/work-item link and current commit. GitHub linkage must
also appear in the issue timeline (bounded to eight pages of 100 events); ADO must
return the work-item association. Exhausted/unavailable evidence never passes.
Readback is not a model's success claim and is distinct from mandatory independent
execution/critic proof.

Git pushes use the literal authorized HTTPS URL, verify fetch URL expansion and
reject any applicable `pushInsteadOf` rewrite before effects. They disable
redirects/prompts/pre-push hooks
and clear inherited Git credential overrides. No remote or credential is saved
to repository configuration. A create-only empty branch lease prevents overwriting
a racing branch. An already-published **identical** head can be used without
another push; a differing branch or pre-existing PR requires reconciliation,
not automatic adoption/update. Tokens stay in subprocess memory/environment or
HTTP headers, never arguments, prompts, receipts or logs. This is still
**trusted-local** execution, not credential/network isolation.

Transport failures identify the publication phase and preserve an unknown
outcome without retry. A pushed branch followed by a failed PR write, delayed
link visibility or unavailable readback is not success and cannot be blindly
replayed. Publication proof never authorizes merges, uploads or completion.

The stock native CLI still has **no real independent execution attestor/critic
or final lifecycle integration**. Missing independent proof is separate from
publisher availability: adding target/draft policy alone does not activate
publication. The additional trusted-local publication-only opt-in is a deliberate
user policy choice, not authorization inferred from plan approval.
Regressions exercise the real adapter's Git/HTTP/authentication
boundaries with mocked network effects, installed Git's credential/destination
configuration, and injected lifecycle proof fixtures; they are not live remote
writes or independent backend attestation. Existing stopped live issues remain
stopped until their actual authorization/accounting requirements are met. The
publication-only option is not activated by installing this capability.

Optional strict `runtime.reviewLoop: {"maxIterations":10}` accepts integers1-100;
omitting it uses10 for workflow sources. One iteration is one implementation
attempt followed by review. Initial implementation counts1; at most9 further
fix/review pairs are allowed by default. Counts/deadlines bind to the issue run,
persist across restart and source/configuration revision changes, and cannot reset
an exhausted run implicitly. Remaining findings at10 block an11th implementation
and emit one limit-reached status comment. Existing per-call credits, deadlines,
concurrency, validation and unknown-outcome guards are unchanged.

An explicit `runtime.reviewLoop` also repairs known failed host acceptance with
nonzero evaluated scope and actionable diagnostics. The host retains bounded
failure-output tails, requests a subordinate repair plan when issue-cycle
accounting is configured, applies only the approved scope, and reruns the actual
registered checks. Separate read-only review starts only after passing acceptance.
Unknown, missing or zero-scope checks and repeated normalized acceptance failures
stop without another repair. The final summary follows the repaired revision,
not the initial failing receipt.

For pre-upgrade completed implementations held on failed acceptance, the stock
worker can resume phase assessment under the existing lease and scope/concurrency
fences. It requires the exact reserved request, recorded implementation outcome,
completed trusted-local launch and unchanged approval/configuration/source/head,
with no previous review-loop reservation. It reserves reassessment durably before
effects and never reruns the initial implementation or fabricates its receipt.
Interrupted reassessment remains unknown; clean local review still holds for
independent critical/final proof and separately authorized publication.

An expired unknown loop may resume **only its reserved, proven-unadmitted fix**.
The stock host requires the exact completed subordinate plan and current binding,
settled complete issue accounting, exclusive fenced ownership, and no budget
invocation or local execution record (including tombstones) for the old fix.
An atomic one-time window records the expired deadline, old invocation and
evidence digests before a distinct fix invocation. Attempts/cycles and the old
plan/reservation remain; a crash after rearm does not grant another window.
Admitted or ambiguous work stays unknown. Pure Git/receipt checks reuse the same
pass's fenced approval observation; actual model admission, host validation and
remote effects still perform their fresh authority checks.

Host-only `runtime.planningOverrides` can select an exact source/item
`investigationOnly:true` template with literal files and pinned base. This does
not grant implementation even if an approval label is later added. Broader work
requires a genuinely new scoped plan/configuration and user decision.

### Evidence-specific planning recovery

`workspace reconcile-planning --database <canonical-db> --file <evidence.json>`
settles the supported Windows `Filename too long` checkout failure before
model launch. Evidence names `proposalId`, `launchKey`, exact retained `logDigest`
and `baseRevision`. The owner must be released with no reserved operations.
The host verifies exact log format, branch/task binding, creation-only reflog,
unchanged base and absence of retained worktree/model output. It appends a
`not-started` settlement without deleting/resetting the original unknown launch.
Changed code, model output or uncertain retained work still fails closed.

An explicit `"kind":"read-only-invalid-receipt"` instead supports the narrow
settled specify failure where the worker returned findings as severity/evidence
objects rather than required strings. Exact single-receipt framing and normal
host process-settlement footer, schema failure limited to findings, an absent
worktree and unchanged creation-only branch are required. The settlement records
the raw receipt digest and **does not accept its artifact as a successful plan**.
It preserves the original unknown launch, does not reopen that proposal, and
permits a newly revisioned corrected planning configuration only after the
effect-free failure is independently established. Other malformed receipts,
missing settlement evidence or retained changes still block.

`"kind":"pre-model-catalog-authentication"` supports the exact Copilot CLI
1.0.109 Microsoft 365 catalog credential-resolution failure, not arbitrary
authentication errors. Supply `catalogLog: {"path":"<absolute original
process-TIMESTAMP-PID.log>","digest":"<sha256>"}` alongside the original host-log
evidence. Both log digests use the protocol's `digest(text)` convention:
SHA-256 of `JSON.stringify` of the complete original UTF-8 text, not a raw
file-byte hash. The verifier requires the original process to be absent, complete
timestamped CLI diagnostics bound to the task branch/repository and launch time,
`no_inference_bearer`, prompt failure, exit1 and completed shutdown. The host log
must contain only the known startup/failed-catalog output, with no receipt or
model/tool activity. Existing released-owner, zero-reservation, exact
configuration/launch and unchanged creation-only branch/worktree gates still
apply. Truncated, mixed, active, stale or ambiguous evidence remains held.

Settlement preserves the unknown launch and does not retry it, create a plan,
grant approval or change accounts/providers. Repair the actual catalog access
first; any fresh planning requires a separately revisioned host configuration
and fresh approval of its newly published plan. Microsoft 365 inference
authentication is distinct from GitHub `gh` and ADO authentication. A present
account is not proof of catalog access: inspect `/user` and `/model` in the
installed CLI without sending a prompt; use its offered Microsoft Entra sign-in
surface if interactive recovery is needed. Bare `/login` can select an existing
GitHub account instead; verify the effective account/provider with `/user` and
require the user's choice before accepting a different provider. Never copy host
tokens into startup files or silently switch accounts/models as a workaround.

On Windows, controlled native launches also admit the extended-path namespace
alias of their existing canonical worktree via `--add-dir`. Long file paths can
otherwise appear outside the CLI's ordinary-path working directory and request
unavailable interactive path approval. This adds no different directory, model,
shell, MCP or allow-all permission; literal task file grants are unchanged.
An actual permission or content-exclusion denial still blocks and must not be
bypassed with another tool or broader grants.

Copilot print-mode prompts use the CLI's headless stdin transport, not `-p`
argv. This preserves prompt text without shell interpolation, truncation or a
temporary prompt file and avoids Windows' 32,767-character command-line limit
and Linux's per-argument limit. Agent/model selection, literal scopes, tool
restrictions, deadlines, cancellation and receipt validation remain unchanged.

`"kind":"prelaunch-plan-command-too-long"` supports only the original controlled
Windows **plan** launch that synchronously failed with `spawn ENAMETOOLONG`.
Use the same original `proposalId`, `launchKey`, `logDigest` and `baseRevision`
evidence. The complete log must contain exactly one bound PLAN startup and the
native spawn error; the logged prompt must itself exceed the Windows limit.
The host reconstructs the exact read-only prompt and command, verifies the
request digest, installed phase/model/control bindings and original
reserved/admitted/unknown journal sequence and timestamps. Another unsettled
launch for that task, truncated/mixed output, changed configuration, active
owner/reservation or retained worktree/branch changes blocks settlement. This
does not cover arbitrary CLI errors, partial execution or malformed receipts.
It preserves the original unknown launch, does not accept a plan, and requires
separately revisioned planning after deploying the transport fix; no approval
is transferred.

### Behavioral acceptance

The workflow tests exercise attributed fresh approval versus third-party,
revoked and stale decisions; journaled write uncertainty/deduplication;
cross-revision unknown holds; actual separate read-only review and real host
validation; findings/fix/fresh-review progression; scope expansion and missing
critical proof; and iteration10 versus forbidden11 across reopen. Fixture proof
is not evidence that a live issue was implemented or independently reviewed.

`focus` accepts the full focus object from `list`: `mode` (`observe`, `propose`,
`execute`), `projectIds`, optional `team`/`iteration`/`query`, `priorities`,
`maxConcurrency`, optional `maxActiveDeliveries`, `budgets` (`maxItems`,
`maxAttempts`, `maxRuntimeMs`) and exact
`permissions` (`projectId`, `action`). Actions are `discover`, `investigate`,
`implement`, `publish-item`, `publish-pr`, `downstream`. Initial mode is observe,
with no focused projects and no permissions. Changing the mode does not imply
any permission. Broader focus/grants require a trusted local configuration edit;
the service control channel may only narrow its current focus.

### Active delivery limit

`maxActiveDeliveries` (whole number 1-16; absent means 1) limits native
deliveries across all issues and sources in the workspace. A delivery is active
from native admission (`dispatching`, `dispatched`, or an approved proposal
whose dispatch outcome is `unknown`, including such a proposal later superseded
by an issue edit or configuration change) until a durable
`native-delivery-release/<digest>` record says its PR was merged or closed, or
an operator abandoned it. Awaiting human PR approval still counts as active, and
completing the core lifecycle never releases a slot because it never merges.
Each issue holds at most one slot, through its newest admitted proposal. A
same-issue successor, such as an approved retained-implementation continuation
or a resumable publication re-arm that stays `pending` at `verify`, continues
that delivery under the existing per-issue hold instead of taking a new slot.
`maxConcurrency` is unrelated: it limits tasks inside one admitted catalog.

At the limit, approved proposals stay `approved` in the durable queue with a
`queued: active delivery limit N reached` diagnostic. No reservation, ledger
entry or worker is created for them, and they are never dropped. Planning and
policy decisions for other issues continue, so plans are ready when a slot
frees. Freed slots go to the oldest approval or policy decision within the
existing project priority; a proposal approved by policy in the current pass
waits for older approvals in that pass. The count is recomputed from the store
before every admission and again atomically inside the queue's dispatch
reservation, so restart and replay cannot admit beyond the limit.

While the limit is reached and an approval is waiting, each execute-mode tick
reads (GET only) the PR of each active delivery that recorded one, using the source's exact GitHub account
or ADO read transport. Merged or closed PRs (ADO `completed`/`abandoned`) get a
create-only host release record. Unreadable or ambiguous state keeps the slot
held. A delivery without a PR, such as one blocked before publication, is
released only by the operator:

```powershell
sandcastle orchestrate workspace release-delivery --database C:\work\orchestration.sqlite --proposal <proposal-id> --reason "Abandoned after review; superseded by #123"
```

The command requires a stopped/released service with no reserved operations and
an admitted, unreleased proposal. It records `abandoned` with the operator's
reason. Released lifecycles get no further recovery, advance or PR follow-up
effects (`pr-followup` and `publish-reviewed` refuse them), and summaries show
`released`. It never closes a PR, deletes a branch
or discards retained evidence. Existing workspaces with more active deliveries
than the limit keep them but admit nothing new until enough are released.

`discovery-add` accepts:

```json
{
  "id": "my-assigned-api",
  "projectId": "api",
  "hub": { "kind": "github", "repository": "my-org/api" },
  "selector": { "assignedTo": "my-login" },
  "pageSize": 10,
  "maxPages": 5,
  "includeReviewFeedback": true,
  "includeDependencies": true
}
```

Alternatively use `selector: {"optedInLabel":"agent-ready"}` and the exact
registered ADO hub object. Sources must match a registered project's hub.
Use `discovery-remove --id my-assigned-api` to unregister.

`route-add` accepts a producer-consumer contract route:

```json
{
  "id": "api-client",
  "version": 1,
  "producer": "api",
  "consumer": "app",
  "contract": "api",
  "consumedDigest": "<64 lowercase hex characters>",
  "scopes": ["src/client"],
  "baseBranch": "main",
  "acceptance": [{ "label": "unit", "command": "npm test" }],
  "maxDepth": 3,
  "maxTasks": 10
}
```

Routes require integrated projects and a validated acyclic graph. List with
`routes`; remove with `route-remove --id api-client`. Registration alone does
not authorize downstream work or publishing. The existing Cowork host retains
its verified producer-change and cause-bound task append gates.

`runtime` accepts `framework: "devsquad"`, `command`, `agent`, `model`, and
`phaseDefinitions`, plus optional `executionTrust` (`independent-backend`, the
default when omitted, or `trusted-local`), and optional `executionControls`
described below. Each phase binds `stage`, `agentName`, absolute
`definitionPath`, SHA256 `definitionDigest`, and `model: {id,family,autoTier?}`.
Use `model: { "id": "auto", "family": "auto" }` for Copilot-managed routing.
`autoTier` is optional and accepted only with `auto` or its `fusion` alias:
`efficiency`, `balance`, or `intelligence`. A pinned model remains an exact ID.
Installed definition checks are not backend execution identity evidence.

### Explicit trusted-local mode

This mode trusts the installed CLI to honor the host-selected DevSquad agent and
model. It does not independently observe the loaded definition or resolved model.
The workspace planner uses the existing **no-sandbox host provider**: workers can
access host credentials and network and filesystem scopes are not an OS sandbox.
Use it only for repositories and installed agents you trust. Definition hashes
are checked before admission and after execution; they identify configured local
files, not a backend-attested loaded definition.

After registering installed phase definitions and trusted task templates, opt in
with a normal revision-checked local runtime edit:

```powershell
$configuration = sandcastle orchestrate workspace list --database C:\work\orchestration.sqlite | ConvertFrom-Json
$configuration.runtime | Add-Member -NotePropertyName executionTrust -NotePropertyValue trusted-local -Force
$configuration.runtime | ConvertTo-Json -Depth 20 | Set-Content C:\work\runtime.json
sandcastle orchestrate workspace runtime --database C:\work\orchestration.sqlite --revision $configuration.revision --file C:\work\runtime.json
```

Stop an active service before editing its configuration, then restart it.
Set the property to `independent-backend` (or omit it) to restore strict policy.
The edit does not change focus, grant investigate/implement permissions, approve
a proposal, or authorize publishing. `validate` only probes readiness; it never
launches a worker. `executionReady` describes configured planning capability,
not independent backend verification, proposal approval, implementation success or live validation.
Readiness includes `executionTrust`, nonblocking `warnings`, and
`independentBackendVerified: false`.

Each local invocation atomically reserves durable host evidence, rechecks its
capability and fences admission against the captured service/configuration before
launch. Evidence binds invocation, intent, request digest, source revision (through
the request digest for intake), configuration revision, requested agent/model,
configured definition digest and branch. Append-only `trusted-local-launch-reserved`,
`trusted-local-launch-admitted` and `trusted-local-result` events distinguish
reservation/admission from the worker-reported result. They contain no raw worker
output or exception text. `backendAttested` is always false.

A retained reservation, including one left by a crash or failed result write,
prevents automatic relaunch of the same invocation. A successful worker receipt
does not prove acceptance tests passed. Critical human approvals, independent
critics, verification and separately authorized hub publication are unchanged;
local evidence cannot satisfy gates that require independent proof.

`task-template-add` accepts a normal orchestration task with a registered
`projectId`, trusted `branch` prefix, `baseBranch`, literal `scopes` and nonempty
`acceptance` commands. It cannot bind an existing PR or source item. Templates
are configuration, not dispatched work. Discovered work must be separately
bound to its immutable observed identity and revision; untrusted source text
cannot choose commands or broaden scopes. Remove with `task-template-remove`.
Use one template per project; unresolved task/contract prerequisites cannot be
renamed into discovered tasks and require the verified core lifecycle.

### Bounded local-file execution

The optional `runtime.executionControls` is trusted, revision-bound configuration,
never a field inferred from a discovered issue or worker receipt. It applies to
configured proposal phases and approved implementation/repair workers through
the public native run/service paths. Changing it changes the configuration
revision and invalidates earlier proposal approvals. It does not opt into
trusted-local mode, change focus, grant implement permission or authorize
publication. Omitting it preserves the legacy launch; focus runtime limits and
idle timers alone do not provide equivalent execution controls.

After stopping any active service, edit the existing runtime with CAS:

```powershell
$configuration = sandcastle orchestrate workspace list --database C:\work\orchestration.sqlite | ConvertFrom-Json
$configuration.runtime | Add-Member -NotePropertyName executionControls -NotePropertyValue @{
  profile = "local-files"
  maxAiCredits = 30
  maxAutopilotContinues = 0
  timeoutMs = 240000
  disabledMcpServers = @("github", "ado")
} -Force
$configuration.runtime | ConvertTo-Json -Depth 20 | Set-Content C:\work\runtime.json
sandcastle orchestrate workspace runtime --database C:\work\orchestration.sqlite --revision $configuration.revision --file C:\work\runtime.json
```

Replace the example MCP names with **every configured/plugin MCP name to disable
in your installation**. Names are identifiers, not credentials or URLs; builtin
MCPs are disabled separately. The host does not silently infer or rewrite global
MCP configuration. Only the `local-files` profile and its documented fields are
accepted. Credit limits are integers 30-9000000; continuation limits 0-100; process
deadlines 1000-3600000 milliseconds. The optional `maxOutputBytes` (an integer
1024-1073741824) caps the worker's total stdout plus stderr bytes; omitting it
keeps output uncapped, as before. A worker that exceeds the cap is terminated
through the same owned process-tree path as a deadline (on Windows, the
verified Job Object below) and fails with `Direct process output limit exceeded;
outcome is unknown`; it never completes and is never automatically replayed. If
termination cannot be confirmed, `Owned process-tree termination failed` is
reported instead. No default cap is set. Duplicate MCP names, unknown controls and
nonliteral/root/escaping task scopes are rejected. Roots or scopes that cannot
be represented as literal native tool approvals are refused before launch.

The generated process uses shell-free argv with the registered qualified agent
name and model, `--max-ai-credits`, `--max-autopilot-continues`, file-only
`view/read_file/apply_patch`, denied shell/URL/memory, builtin/name-specific MCP
disables, no custom instructions/updates/questions/temp access and session sync
off. Absolute read/write rules are derived from the canonical isolated worktree
and trusted task scopes; symlink scopes are refused. Broad automatic approval
environment switches and LLMLab automatic setup are disabled for this profile.
Unsupported native flags or process facilities fail before worker launch; an
unsupported sandbox cannot silently fall back to a shell. Interactive launches
are unsupported with this profile.

Before every orchestration worker launch, the host inspects the task's managed
worktree (`.sandcastle/worktrees/<branch>`, or any managed worktree holding the
task branch). If none exists, launch proceeds. A retained worktree is reused only
when it is the single candidate, shares the repository's Git directory, is
attached to the task branch, has `HEAD` at the recorded revision, and has no
tracked, staged or non-ignored untracked change. Anything else, including edits
left by a crashed invocation, returns an unknown outcome without launching, and
the edits are not committed. Git failures during the check fail closed. The
check is not a lock: a worker that survives a crash can still write after it,
so stop prior workers before recovering. The PR follow-up conflict fix is the
one exception: the host first requires a clean worktree, then prepares the target
merge itself and pins its provenance, so that launch skips this check. Library
`run()` calls outside
orchestration keep reusing dirty worktrees as before.

The CLI credit limit is **soft**, checked after responses, so a response can
overshoot it. It is not a hard financial ceiling. The separate host deadline
terminates the owned process tree (a POSIX process group, or the Windows Job
Object below); cancellation follows the same cleanup path. Missing termination
support fails closed. A canceled, timed-out or unacknowledged invocation retains
an unknown outcome and cannot be automatically replayed.

On native Windows, each direct worker starts suspended inside a kill-on-close
Job Object that permits no breakaway. The job is created by a launcher that the
built-in Windows PowerShell 5.1 compiles with `Add-Type`; nothing is installed.
The launcher itself runs with the host's environment, and the worker receives
exactly its configured environment as an explicit block. As with Node, required
system variables that are absent are filled in from the host.
Descendants stay in the job even when their own parent has already exited. On
every settlement (normal exit, cancellation or deadline) the host terminates any
remaining job members and confirms that the job has no active process before it
reports a result. A descendant that outlives a normal worker exit is terminated
and the invocation settles as unknown. If termination cannot be confirmed, the
run fails with `Owned process-tree termination failed`. A missing launcher host
blocks launch. The launcher is compiled once per host process and kept in
memory (never cached on disk, where a same-user worker could replace it). One
idle launcher is pre-started for the next launch and discarded after 60 seconds
unused. Launcher startup does not count against the process deadline, which
starts once the worker exists; launcher startup has its own 60-second bound.
Because survivors make the outcome unknown, a worker that deliberately leaves a
background daemon running (for example a Git fsmonitor daemon) settles as unknown. Explicit `.cmd`/`.bat`
targets are refused with `EINVAL`, as Node does. Policies
that block `Add-Type` (for example Constrained Language Mode) fail closed. The
job enforces containment and termination only; it sets no CPU, memory or
process-count limits. POSIX cancellation still signals the process group and
does not confirm that it is empty.

These are CLI/tool approvals, **not an OS sandbox, revocation of previously
saved permissions, credential isolation or network isolation**. Installed plugin
hooks remain active even with custom instructions and MCPs disabled, may execute
their own host processes and can add diagnostics to the model context. Trust the
installed CLI/plugins; do not assume this profile disables hooks. Unmet runtime
setup requires separate authorized setup, not an automatic installation. The
local verification below did not install Python or other runtimes.

Because file-only workers cannot run Git, after a completed implement/fix receipt
the host may commit actual scoped edits on the exact owned repository/worktree/
branch. It verifies all changed paths (including both sides of renames) and
symlink ancestry, uses per-command
empty-hook/signing/author overrides, and requires a clean result. This runs no
repository commit hooks and is **not proof that those checks passed**. It changes
no persistent Git/permission settings and grants no remote publication.
Acceptance and independent review remain separate host gates. Out-of-scope
changes or uncertain commits retain an unknown outcome rather than success.

See [actual default Windows launch and fixture boundaries](orchestration-intake.md#shipped-default-launch-validation-with-explicit-controls).

### Cumulative issue credits and cycles

To explicitly select **cycle-only** control through revisioned configuration:

```json
{
  "account": "configured-copilot-account",
  "creditEnforcement": "none",
  "acceptResponseOvershoot": false,
  "maxCycles": 10
}
```

Also omit `runtime.executionControls.maxAiCredits` to remove a separately selected
session ceiling. The host then omits `--max-ai-credits`, requires no allowance,
and does not consult the overshoot opt-in. Spending is financially uncapped.
Native usage and exact settlement remain mandatory; outstanding/unknown billing
still holds new inference and atomic reservations still exclude concurrent work.
Six audited historical cycles leave four, not ten fresh cycles. Switching policy
does not reset historical charges, old invocation outcomes or cycle counts.
Retained old allowance metadata is audit history, not an active limit. Configured
caps remain enforced for workflows not selecting `creditEnforcement: "none"`;
omitting this selector preserves the existing monthly-allowance behavior.
Identity, file/tool scopes, deadlines, fresh approval, review, publication and
independent completion requirements are unchanged.

An explicit operator-authorized historical-cycle reset is available only while
the service is stopped/released with no reserved operations, new cycles or new
invocations. Run `workspace reset-historical-issue-cycles --database <db> --file
<evidence.json>`. Evidence binds `projectId`, `itemId`, current
`configurationRevision`, exact issue ledger `recordVersion`/`recordDigest`,
`excludedCycles` (the complete audited historical count), and a substantive
authorization `reason`. It appends a one-time `cycleBaseline` to that issue's
record; original historical charges/count/launch events remain unchanged.
Identical retries are idempotent; stale/concurrent changes or a second different
reset are refused. This never resets another issue or automatically renews an
exhausted cycle budget. With six explicitly excluded historical cycles, the next
test gets ten new cycles, not sixteen counted ones.

Optional trusted, revisioned `runtime.issueLimits` applies to the native Copilot
planning, implementation, repair-planning and separate-review invocations:

```json
{
  "account": "configured-copilot-account",
  "monthlyAllowance": {
    "credits": 1000000,
    "evidence": "Verified account UI monthly AI-credit allowance",
    "verifiedAt": "2026-01-01T00:00:00Z"
  },
  "acceptResponseOvershoot": false,
  "maxCycles": 10
}
```

This example deliberately **blocks inference** on the native print runtime,
because that transport cannot establish the requested hard metered ceiling.
This is a runtime-enforcement limitation, not a missing plan approval.
Set the acceptance field to true only if the user instead explicitly permits
the CLI's response-level overshoot; never change it to bypass a hard-cap request.
Its minimum session limit is 30 credits. Missing allowance, unsupported hard-cap
enforcement, unknown or incomplete billing,
an outstanding reservation, or less than 30 remaining credits stops the next
launch. The host never rounds a small remainder up, substitutes premium requests,
or invents an allowance from an Enterprise/Business contribution to a shared pool.
Verify the account and its actual allowance through a supported account surface;
the model name alone does not establish an account's identity or entitlement.

The issue allowance is ten percent of the verified monthly number. A new
process receives the lesser of its configured session ceiling and the remaining
whole-credit issue balance. A large issue balance never raises a configured
30-credit session ceiling. Actual spending, including overshoot, is retained in integer
nano-AIU. A complete, exact native CLI session is required; absent receipts do not
erase charges. Credit-limit diagnostics survive receipt-extraction failures.
Unaccounted external execution backends cannot opt into this native policy.

The documented SDK `models.list` and `models.listTokenPriceUnits` calls can
return model token maxima and account-specific credit prices without creating
an inference session. This enables estimating a bound for one selected-model
call, but is not by itself a bound for the print process: hidden compaction is
billed, can run asynchronously, and may use a runtime-selected model.
The print transport exposes no documented control to disable that work or bound
all outstanding calls. Its post-response limit therefore remains insufficient
for an absolute cumulative spending guarantee, regardless of available headroom.
The SDK offers `infiniteSessions: { enabled: false }`, exact `allowedModels`,
explicit tool/agent selection and empty-mode defaults that disable embeddings,
memory, skills, hooks and session-store integration. These reduce implicit work;
they do not establish an upper bound on **every** billable request. Its
[session-limit contract](https://github.com/github/copilot-sdk/blob/main/docs/features/session-limits.md)
is also post-response. Its public hooks authorize tools, prompts and session or
agent lifecycle events, not each model request before billing. CAPI options
select routing/HTTP versus WebSocket transport; they do not supply a request
admission callback. The generated `session.settings.snapshot` method is explicitly
runtime-internal and unavailable as a supported external enforcement contract.

The missing capability is either atomic admission for every billable request,
or a documented bound on all in-flight/extra billable requests together with
complete model prices/token maxima and settlement. Killing a local process or
observing usage afterward cannot retract an already accepted remote request.
The host therefore does not implement an SDK execution path advertised as
hard-cap-safe; no configuration flag or guessed response multiplier substitutes
for this missing runtime guarantee.

The durable identity uses the GitHub repository/issue or ADO project/work item;
an ADO repository change does not create another allowance. Configuration,
proposal and source aliases do not reset recorded usage or cycles. Changing the
account or allowance evidence requires review rather than silently replacing
the ledger. The original signed-off plan still governs: an in-scope review fix
gets a subordinate repair plan, while requested scope/artifact amendments stop
for fresh approval. A new proposal branch or repair plan following review starts
another cycle; the limit is ten aggregate plan/implement/review cycles, not ten
for every worker. Restart and reconfiguration retain the counter.

When configured, the read-only dashboard shows retained issue-wide credits and
cycles separately from the current review run. Unknown history or outstanding
billing displays only a known-spending subtotal, never an available balance or
an invented zero cycle count. Changed allowance/account evidence suppresses the
available balance until reconciled. The display also states whether the user
has accepted response overshoot; showing a balance does not authorize inference.

For pre-existing work, stop and settle service ownership before using:

```powershell
sandcastle orchestrate workspace reconcile-issue-usage --database C:\work\orchestration.sqlite --file C:\work\issue-usage-evidence.json
```

The evidence JSON contains `projectId`, `itemId`, `configurationRevision` and
`launches`. Each launch supplies the exact `key`, `version` and canonical JSON
`digest`; a native model session also supplies `sessionId` and the raw session
file's SHA256 `sessionDigest`. The bounded audit requires every issue launch
exactly once, its original proposal/configuration binding, exact worktree/model/
branch/session bindings, complete terminal accounting and admitted launch times.
Only existing exact prelaunch-worktree, PLAN command-too-long or pre-model catalog
settlements establish zero usage without a native session; their unchanged logs
are rechecked. A settled read-only invalid receipt is **not** zero-cost evidence.
Historical repair/review requires a separate full-cycle audit and is refused by
this initial verifier. Historical native planning branches consume cycle slots,
including abandoned planning attempts; continuing an already audited
implementation does not itself start an extra cycle.

The immutable accounting proof neither changes the original invocation outcome
nor releases execution holds, supplies a receipt, replays a worker, approves a
plan or proves completion. Post-edit execution recovery and independent
completion remain separate evidence gates. Do not copy/reset the canonical
database to evade a hold or recover an allowance.

## Retained partial implementation and fresh-plan continuation

A credit-limited implementation can make useful edits without producing a
completed receipt. It is not a no-effects planning failure. Do not clear the
journal, reopen the original invocation, or repeat its prompt.

After stopping and settling service ownership, the host can retain exactly
evidenced partial edits:

```powershell
sandcastle orchestrate workspace retain-interrupted-implementation --database C:\work\orchestration.sqlite --file C:\work\implementation-evidence.json
```

The bounded evidence file supplies `proposalId`, `launchKey`, `launchVersion`,
`launchDigest`, `hostLogDigest`, `sessionId`, `sessionDigest`,
`processLogFilename`, `processLogDigest`, `baseRevision` and
`files: [{path, sha256}]`. Launch/host digests use Sandcastle's canonical JSON
digest; session/process/file digests are raw SHA256. Use the existing canonical
database, not a copied or newly initialized ledger.

This narrow recovery requires the unchanged original configuration, human
approval, native catalog/request/launch bindings and unknown implementation
journal; exact charged terminal accounting and credit-limit warning; and a
closed session/process with the original PID absent. Only the original
file-only `view`/`apply_patch` session shape is accepted. Runtime-reported model
metadata is checked, not promoted into account or independent-backend attestation.
Dependencies, contracts, extra changed files, changed evidence or ambiguous
execution remain held.

The host verifies original Git ownership, base, branch, literal file scope and
file bytes; writes durable prepared evidence; then records a local retention
commit with hooks/signing disabled for that command. It verifies the commit and
unchanged worktree before finalizing the proof. A retry recognizes that exact
commit after a host interruption rather than committing or executing twice.
The original invocation, queue approval, launch history and journal stay
unchanged, including their unknown outcome.

Retention alone releases nothing. For an existing GitHub human-approval
workflow, explicitly apply a **new configuration revision** with the same task
template's `baseBranch` pinned to the returned retention commit. Preserve the
project, source/account/approver, template scopes/acceptance, launcher,
agent/model definitions and local tool profile. The host then permits a new
observation and genuine plan, requiring **fresh plan-bound approval** before
implementation on a new branch from that commit. The old approval is stale.
The native scheduler rechecks that exact retention proof, original launch
version/digest and unknown journal state before excluding the old reservation
from the successor's scope/concurrency admission. It appends a fenced
`retained-reservation-continuation` audit record for that successor. The original
unknown state/events remain unchanged, and the reservation still excludes any
unrelated or unproven successor. Missing or changed proof never releases it.
Changed account/model/tools/file scope or a merely prepared retention record
does not qualify.

```mermaid
flowchart LR
  A[Unknown implementation] --> B[Stop owner]
  B --> C[Verify closed credit stop]
  C --> D[Prepare retention proof]
  D --> E[Commit scoped edits]
  E --> F[Verify retained commit]
  F --> G[New revision pins commit]
  G --> H[Publish new plan]
  H --> I[Fresh human approval]
  I --> J[New scoped implementation]
  C --> K[Ambiguous: remain held]
  J --> L[Independent completion gates]
```

Historical usage still needs its separate complete audit. A new planning branch
consumes the next cumulative cycle; retention itself does not spend credits or
reset the ten-cycle counter. Credit/overshoot holds, host acceptance, separate
review and mandatory independent-backend proof remain unchanged. The native
wiring still lacks that final independent proof: this command cannot label an
issue finished, create/register a PR, push, upload, merge or deploy. Those are
separate integration/authorization gates, not consequences of preserving edits.

## Polling and local control

```powershell
sandcastle orchestrate workspace run --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace start --database C:\work\orchestration.sqlite
```

`run` performs one bounded native pass. `start` stays attached and polls until
stopped; run the following in another terminal. Use the same database and
optional `--control-directory` for every control command:

```powershell
sandcastle orchestrate workspace status --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace pause --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace narrow-focus --database C:\work\orchestration.sqlite --file C:\work\narrowed-focus.json
sandcastle orchestrate workspace resume --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace restart --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace stop --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace startup --database C:\work\orchestration.sqlite
```

`restart` is a new attached service process: it first authenticates and drains the
previous same-host owner, then starts. It does not kill a noncooperative worker.
The default control directory is `.<workspace-id>-control` beside the database;
it must be private to the current user. Missing Windows control paths are created
with current-user ownership and a protected user-only DACL; existing unsafe
paths are rejected, not repaired. Control descriptors contain a secret:
do not print, share or commit them. Startup returns OS-specific artifact content
only; it does not write or register startup.

`start` emits JSONL `workspace-pass` notifications after durable pass evidence
changes; identical repeated projections are not re-announced. It emits a final
status on shutdown. `service-ready` means the control endpoint is live, not that worker execution is
available. `status` distinguishes authenticated process state from released/dead
ownership and retained evidence. `lastPass.result` includes explicit evaluated
scope, proposal statuses and diagnostics. Empty/ungranted setups produce blocked
pass evidence; the service stays controllable while awaiting configuration.
Supported ADO sources continue when an optional focus selector is unsupported
for another source. Such a pass reports `partial` with per-source diagnostics,
not global authorization or fabricated matching facts.
`run` exits nonzero for blocked or partial passes. Immediate service failures do not advertise
a ghost endpoint. Retained `lastFailure` is allowlisted phase/cause evidence;
historical failures keep their original owner ID across healthy restarts.

Use `focus --file` for a new trusted configuration revision, including expansion
or reprioritization. `narrow-focus` is an authenticated live control that cannot
grant new authority. Configuration/focus changes fence old admissions; already
started effects may need independent reconciliation. Item/attempt/runtime and
concurrency limits are not token-price or currency spending limits.

Older records may omit newly defaulted fields. Stop the service and run
`migrate` to append a normalized configuration revision before restarting.
Migration preserves prior event bytes and IDs; it never rewrites history or
weakens ownership/configuration guards.

## Proposal queue and execution readiness

```powershell
sandcastle orchestrate workspace proposals --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace proposal --database C:\work\orchestration.sqlite --id <proposal-id>
sandcastle orchestrate workspace review --database C:\work\orchestration.sqlite --id <proposal-id> --proposal-digest <digest> --source-revision <revision-digest> --revision <configuration-revision> --decision approve
```

Review is a trusted local action requiring the current proposal digest, source
revision and configuration revision. Use `--decision reject` to reject. Stop the
service before reviewing: review acquires the same exclusive owner as manual
passes and cannot race live planning. Then restart to observe the new decision.
Approval alone is not authority to implement, publish, push, merge or deploy.

Observe performs native read-only intake without model reservations. Propose and
Execute additionally configure the real named DevSquad planner and inspect its
preflight before reserving work. The currently installed Copilot backend does not
supply independently bound execution identity, so strict mode remains blocked
before effects. Explicit trusted-local mode can run the three proposal phases
(investigation, specification, plan) through the named CLI worker and persist
their results for review. With Execute mode, an exact implement grant and one
trusted template per project, `workspace run/start/restart` automatically binds
an approved issue/work-item proposal to the existing core lifecycle. No executable
host module or dispatch callback is needed. Observe/Propose never admit or recover
implementation workers. Pull requests are not accepted as implementation sources.
An explicitly configured [bounded-local policy](./orchestration-intake.md#automatic-bounded-local-policy)
can authorize that exact trusted template automatically instead of requiring
manual per-stage proposal approval. It records distinct host policy authority,
not a human approval or independent review, and retains the same needs-input,
scope, current-source and publication boundaries.
A separately configured trusted host can also use the existing core lifecycle through the compatible
`orchestrate --config` path, which now shares service/manual exclusion and retains
workspace worker-dispatch gates after host run binding.

### Built-in implementation and recovery

The host retains proposal digest, approval or policy decision, exact native source/revision, original
configuration, trusted template, approved artifacts and immutable single-task
catalog in one atomic bounded `native-dispatch-index/<workspace-digest>` record.
Admission is all-or-nothing, including its recovery index. The core cause is
`native-proposal:<binding-digest>`; deterministic run/task identities prevent
duplicate admission. Source text cannot choose scopes, commands, branch bases,
permissions or publication callbacks. Installed plugin definitions can use the
registered name `devsquad:devsquad.implement` while declaring `devsquad.implement`.

The same SQLite file holds workspace and core events. Every core transaction
checks the captured workspace owner, control and configuration guards inside
its write transaction, in addition to the existing core lease. Binding and approved
artifact seeding are idempotent. Current approval, actual source scope/labels,
Git root/origin, trust policy and implementation permission are rechecked before
launch. `needs-human`/`do-not-autofix` labels block work.

### Trusted local code validation

The public native lifecycle can run optional `runtime.localValidation` after
the actual local implementation commit, before retaining its independent-proof
gate. Register through the existing revision-checked `workspace runtime` CLI:

```json
"localValidation": [{
  "projectId": "api",
  "label": "offline-regression",
  "executable": "C:\\trusted-tools\\python.exe",
  "args": ["-I", "-B", "C:\\trusted-tools\\check-offline.py"],
  "timeoutMs": 120000
}]
```

The project's sole trusted template must cover every registered check and have
exact matching acceptance `command: JSON.stringify([executable,...args])`.
Executables are absolute; argv is data, never shell text or issue/model commands.
Explicit bounded execution controls are required. Omitting this registry
preserves the legacy independent-proof stop without claiming tests ran.

Checks run shell-free on a host-created detached snapshot of the exact verified
implementation SHA. Source revision, configuration, current permission and
exclusive owner are checked around execution. Hard deadlines/cancellation use
the existing owned-process-tree runner. Credential environment variables are
not inherited; only OS/path/temp environment plus offline/no-bytecode settings
are forwarded. This reduces exposure, **not** filesystem/network isolation:
tests execute code on the trusted host and must be appropriate for this lane.
Keep the checker and pinned baseline test bodies outside worker-editable scope.
Do not grant credential, security, infrastructure, deployment or destructive
work merely because it fits a file path; configure conservative request
exclusions and require trusted decisions for unsupported intent.

The check's last stdout line must be JSON exactly shaped as:

```json
{ "schemaVersion": 1, "state": "passed", "evaluatedScope": 45 }
```

Scope is a positive actual evaluated-test count, not the number of configured
commands. `passed` requires exit zero; `failed` requires nonzero. Empty, malformed,
inconsistent or zero-scope receipts cannot be green. A failing check records
failure and stops the lane. Timeout, interruption, lost binding, or a mutated
snapshot records unknown evidence. Each proposal gets a same-journal admission
before execution plus exact configuration/revision/command bindings, bounded
output digests, exit codes and counts in its lifecycle summary. New records also
retain provenance for reruns: the host OS/release/architecture and Node version,
a human-readable rendering of each run check's registered argv (withheld when it
looks secret-shaped; the command digest stays the binding) and limitations such
as host-run execution, checks not run and unknown outcomes. No environment
values are recorded. Older records without these fields still read unchanged. A reserved crash
outcome is held, never automatically rerun. Checks cannot edit their snapshot,
grant implementation/review/publication authority or claim independent evidence.
Passing local tests still leaves needs-input for unavailable independent
phase-critic/critical proof; no CI, remote policy or publication is fabricated.

### Retained lifecycle recovery

`lastPass.result.lifecycles` retains old configurations and actual core task
states even when discovery/focus is removed. An admission receipt is not a
completion receipt. After local implementation the built-in host records
`needs-input`: independent critic/critical-change proof is unavailable, so it
does not claim acceptance, review, CI, publication or completion.
The host supplies no native push/PR/merge/deployment authority. The no-sandbox
worker still has host access: prompt restrictions are not network or credential
enforcement.

Restart resumes known pre-invocation checkpoints, but a reserved/running
invocation becomes unknown and is never automatically repeated. Native GitHub
change-request registration interrupted after its `branch-push` or `pr-create`
fence never re-runs a worker either; it can only finish to exactly one PR while a
read-only probe proves no overwrite, and a cancelled one stays unknown (see
[interrupted GitHub publication](local-copilot-operations.md#workflow-recovery-vs-conversation-resume)). Stale retained
lanes report reconciliation diagnostics without preventing other ready lanes
from recovery. Queue status, workspace operation reservations and core lifecycle
state are separate evidence: recovering the core does not rewrite an old
`dispatching`/`unknown` queue entry or erase its operation reservation.
Inspect `events`, operation summaries and core events together.
Use `reconcileOrchestrationOperation` only after releasing the workspace owner
and obtaining independent evidence; it never retries the same operation ID.

Native unknown and implemented-but-unverified tasks retain file-scope holds,
including across runs. A trusted host may use `MultiProjectJournal.reconcile`
only with independent evidence. To abandon a native hold, first establish that
the worker has settled and that retained branch/worktree changes have been safely
settled or cleaned up; record that evidence with outcome `abandon`. Worker prose
or process termination alone is insufficient. Reconciliation does not grant
publication authority or prove acceptance.
The admission index is bounded at 200 entries and the store's 1 MiB JSON limit;
capacity failure is explicit and does not authorize deleting unresolved history.

See [native intake](orchestration-intake.md) for precise supported selector forms,
provider/version evidence, missing backend fields, verified factory seams,
bounded queue capacity and recovery. No injected fixture proves live execution.

## Evidence and limits

`events --after 0` returns retained append-only workspace evidence, up to 10,000
per page. Continue with the last sequence. Configuration, discovery cursors,
proposal revisions and service fences survive process restart. Unknown external
outcomes must be reconciled from independent evidence, never retried as success.

See [service and controls](local-orchestration-service.md) for user-local
ownership, cooperative cancellation and startup-artifact boundaries. Existing
trusted-host and offline Cowork paths remain available; a fixture does not
prove live identity, hub writes, performance or deployment.

## Windows dashboard sign-in startup

The read-only phase history includes sanitized retained worker diagnostics,
including credit-limit stops, without exposing raw logs. A diagnostic does not
settle an unknown outcome, release its execution hold or authorize a retry.

The execution service's `workspace startup` command remains preview-only.
The separate opt-in installer below registers **only the read-only dashboard**:

```powershell
node scripts\dashboard-startup\build.mjs
.\scripts\dashboard-startup\Install-Dashboard.ps1 -Configuration C:\work\dashboard.json
Start-ScheduledTask -TaskName 'Sandcastle Read-only Dashboard'
```

Use the existing project dependencies to build; no installation is performed.
The standalone Node22+ bundle, launcher, configuration and logs live under
`$env:LOCALAPPDATA\Sandcastle\Dashboard`, with access limited to the current user,
SYSTEM and Administrators. No worktree or `node_modules` is needed at sign-in.
The installed Node executable must remain available. The copied dashboard
configuration still references the **original canonical ledgers**: those files
must remain available; databases and credential/control files are never copied.
Rebuild and reinstall explicitly to update the pinned runtime, after stopping it.

The task uses the current user's interactive logon, Limited privileges,
IgnoreNew instance policy, no password, and no maximum execution time. It does
not start LLMLab/LLMAPI workers, poll hubs or grant execution rights. The fixed
installation binds `127.0.0.1:4318` with the dashboard's existing read-only and
same-origin checks. If task registration is unavailable, the installer prints
the reason and creates only `Sandcastle Dashboard.lnk` in the current-user
Startup folder. Invoke that shortcut instead of `Start-ScheduledTask` in that case.
This is sign-in startup, not a pre-logon Windows service.

An exclusive OS file handle prevents duplicate supervisors, including repeated
task/shortcut/manual launches; an unrelated port listener is reported, not killed
or adopted. Each supervisor allows at most **three total child launches**, with
5s and15s backoff. Exit/readiness failures exhaust that allowance rather than
looping indefinitely. Stop requests are honored during readiness/backoff.
`logs\supervisor.jsonl` records PID, readiness, exit, retry and exhaustion;
separate timestamped stdout/stderr logs retain startup errors. The supervisor log
rotates at1MB; each new owner retains the20 most recent child log files before
creating its own. Logs are local diagnostics, not agent reasoning or completion
evidence. Agent offline/unknown states remain visible without repair.

```powershell
$homeDir = Join-Path $env:LOCALAPPDATA 'Sandcastle\Dashboard'
Get-ScheduledTask -TaskName 'Sandcastle Read-only Dashboard'
Get-ScheduledTaskInfo -TaskName 'Sandcastle Read-only Dashboard'
Get-Content "$homeDir\logs\supervisor.jsonl" -Tail 20
Invoke-RestMethod http://127.0.0.1:4318/api/state

# Stop this dashboard and its supervised child, not any agent:
Set-Content "$homeDir\stop.request" 'stop'
# Wait for the task to become Ready before restarting:
Start-ScheduledTask -TaskName 'Sandcastle Read-only Dashboard'

# Disable future sign-in startup (does not itself stop an existing process):
Disable-ScheduledTask -TaskName 'Sandcastle Read-only Dashboard'
# Re-enable:
Enable-ScheduledTask -TaskName 'Sandcastle Read-only Dashboard'
# Uninstall only this startup registration, after stopping:
Unregister-ScheduledTask -TaskName 'Sandcastle Read-only Dashboard' -Confirm:$false
```

The Startup-folder fallback can be disabled by renaming that exact shortcut to
`Sandcastle Dashboard.lnk.disabled`, re-enabled by restoring `.lnk`, and
uninstalled by deleting only that shortcut. Keep the local runtime/config/logs
for diagnosis or remove their specific files after confirming the supervisor
stopped. Do not remove canonical ledgers. A successful current invocation
verifies the registered action; the next actual sign-in is not tested by
simulating reboot or signing the user out.

## Windows worker sign-in startup

Worker startup is separate from dashboard startup and requires an explicit opt-in
for each existing canonical workspace. It does not initialize/copy a ledger,
change configuration, grant permissions, approve a plan or enable ADO execution.

```powershell
node scripts\worker-startup\build.mjs
.\scripts\worker-startup\Install-Worker.ps1 -Name MyProject -Database C:\work\orchestration.sqlite
Start-ScheduledTask -TaskName 'Sandcastle Worker MyProject'
```

The standalone bundle reuses the public native workspace CLI, service, authenticated
control channel and journal. It lives with its supervisor/settings/private logs in
`$env:LOCALAPPDATA\Sandcastle\Workers\MyProject`, without a worktree or `node_modules`
dependency. Existing canonical DBs, repositories, installed agents, selected
executables and validation resources must remain available. Registered command
directories are added only to this process's PATH. No credentials or global
configuration are copied or changed; current-user hub sign-in is reused, and an
expired/incorrect identity remains a real authentication blocker.

For an already configured Python-backed local lane, pass `-PythonExe` with the
existing installed interpreter and `-GitConfig` with its existing process-local
Git configuration. The optional `-PythonVersion` defaults to `3.14.3`. Startup
verifies that exact version, sets `LLMLAB_PYTHON_EXE` and disables automatic/offline
dependency setup only inside that worker process. It never installs/upgrades
Python or dependencies.

Each task is interactive current-user, Limited, password-free, IgnoreNew, and has
no execution limit. An exclusive OS handle protects its supervisor; public
canonical status must prove the previous owner released or dead before launch.
Unreachable/unconfirmed owners fail closed, and native acquisition also protects
against races with other launchers. At most three unexpected crash launches are
allowed per invocation, with5s/15s delays. A normal stop or durable blocked exit2
is **not** retried. Unknown model outcomes retain their journal holds across
restart; this limit does not reset implementation/review budgets.

```powershell
$homeDir = Join-Path $env:LOCALAPPDATA 'Sandcastle\Workers\MyProject'
$node = (Get-Content "$homeDir\launcher.json" -Raw | ConvertFrom-Json).nodeExe
$db = 'C:\work\orchestration.sqlite'
Get-ScheduledTask -TaskName 'Sandcastle Worker MyProject'
Get-Content "$homeDir\logs\supervisor.jsonl" -Tail 20
& $node "$homeDir\worker.mjs" orchestrate workspace status --database $db

# Supported intentional stop; no crash-restart:
Set-Content "$homeDir\stop.request" 'stop'
# Wait for task Ready and canonical owner released before starting again.
Start-ScheduledTask -TaskName 'Sandcastle Worker MyProject'
Disable-ScheduledTask -TaskName 'Sandcastle Worker MyProject'
Enable-ScheduledTask -TaskName 'Sandcastle Worker MyProject'
# After stopping, remove only startup registration:
Unregister-ScheduledTask -TaskName 'Sandcastle Worker MyProject' -Confirm:$false
```

The stop marker invokes cooperative canonical stop. A control/settlement timeout
is logged and the existing child is retained, never forcibly killed/replayed.
Inspect canonical status and outstanding operations in that case. Disabling a
task alone does not stop its current process; use stop first. Direct canonical
`workspace stop` also exits normally without supervisor restart. Paused state is
preserved, not automatically resumed. Runtime updates require stopped ownership,
rebuild and explicit reinstallation. A verified task invocation/poll is not proof
that a future real Windows sign-in has happened.

### Optional dashboard-owned worker watchdog

After installing the desired worker tasks, stop the dashboard supervisor and run:

```powershell
.\scripts\worker-startup\Install-WorkerWatchdog.ps1 -Names LLMLab,LLMAPI
Start-ScheduledTask -TaskName 'Sandcastle Read-only Dashboard'
```

This adds supervision to the **trusted local dashboard launcher**, not its HTTP
API. Browser routes remain read-only. Every 30 seconds it checks canonical public
worker status and the registered task action. Only a **proven dead owner** whose
worker supervisor is not running can trigger the existing task. It rechecks at
the start boundary; native journal ownership remains the final dispatch fence.
Healthy/paused workers, released owners, unreachable controls, unknown outcomes,
normal stops, durable blocks and exhausted worker supervisors are not restarted.
Approval waits and retained model holds are not crashes.

The watchdog permits at most three task restarts in its persisted installation
state, with 30/60/120-second backoff. Each task still has its own three-child
crash cap; the watchdog never overrides an exhausted or blocked child supervisor.
Counts survive dashboard restarts. Inspect the cause before an explicit operator
recovery; reinstalling does not reset the watchdog state or any journal budget.

Health and bounded restart counts are in
`Dashboard\worker-watchdog-state.json`; sanitized events are in
`Dashboard\logs\worker-watchdog.jsonl`. Set `Dashboard\worker-watchdog.disabled`
to disable all recovery without stopping the read-only UI, or set
`Workers\<Name>\watchdog.disabled` for one worker. Remove that exact marker to
re-enable. A disabled worker task or its `stop.request` also prevents recovery.
Canonical `workspace stop` releases ownership and is respected without automatic
resume. Explicitly starting a worker task clears its stop marker. Stopping the
dashboard stops its watchdog, **not** the workers. No additional scheduled task,
credentials, hub authority, ledger copy, push or merge permission is introduced.
