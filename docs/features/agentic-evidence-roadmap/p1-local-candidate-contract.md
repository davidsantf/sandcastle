# P1 local candidate qualification fixture

This is an executable **synthetic qualification artifact**, consumed by
`src/OrchestrationUpdateCoverage.test.ts`, not a production updater or activation
gate. The adjacent JSON predeclares a positive and negative comparison matrix.
No command from that JSON is executed by its consumer.

The plan's Q1 prerequisite is the deterministic accounting contract, not a real
model experiment (`plan.md`, Q1/P1 rows). S9 provides that contract; this fixture
reuses its scheduling/identity semantics without claiming completed experiments.
This is only the local-evidence subset of P-01/P-02.

## Trust and comparison

The fixture's policy, baseline and expected candidate pins are host-declared
anchors. Candidates and receipts cannot rewrite them. A comparison binds exact
account/project/repository/scopes, source/upstream/content revisions, policy and
trusted evaluator, runtime definition and plugin manifest. Changes to candidate
pins remain visible against the baseline. A candidate cannot select a different
evaluator even by rebinding all its receipts.

Owner, provenance/license and permission delta explicitly distinguish declared
known from unknown. Unknown declarations or any added permission block the
candidate advisory. A declared license is not legal verification; digest matches
are not provenance attestation. Baseline operation and records remain unchanged.

Required **local** checks and exact argv are enumerated in the JSON: this
candidate-contract test, the E/Q1/provider regression selectors and typecheck.
Candidate-declared requirements must match the host list exactly. Each required
check has exactly one synthetic receipt, exact identity/argv, passed outcome,
nonzero known coverage and stdout/stderr digests. Missing, duplicate, stale,
mismatched, failed, pending, neutral or unknown evidence cannot qualify.

The only positive advisory is `eligible-for-human-review`, **never permission to
activate**. The test-local function performs no dispatch, installation, write,
grant or activation and is not exported. A fixture result is not a native
validation receipt, a check of this commit, or an external provider result.

## Reused seams and limits

The consumer uses the existing E post-PR evidence schema for captured revision,
scope and positive local validation coverage; the workspace phase-definition
schema for runtime pin shape; and S9 for a frozen 36-slot schedule with all usage
unknown and zero admitted attempts. None proves installed runtime content.

Injected GitHub/ADO adapter fixtures preserve raw app/run and policy/revision/
build/iteration identities. Tests explicitly expose that incumbent normalization
can accept neutral or newest duplicate GitHub signals; that result cannot
substitute for exact local evidence in this fixture. Incumbent adapter behavior
is unchanged. No provider is contacted, no remote check is required, and no CI
dispatch/state machine is added.

## Reproduction

```powershell
npx --no-install vitest run src/OrchestrationUpdateCoverage.test.ts src/InstructionEvaluation.test.ts src/OrchestrationReviewEvidence.test.ts src/MultiProjectHubs.test.ts
npm run typecheck
```

Tests consume the frozen expectations rather than generating expected decisions
from the comparator. Behavioral negatives and independent review qualify the
final source; local command results belong in delivery evidence, not in the
synthetic receipt data.

Full P1 integration, provenance/license verification, provider-qualified coverage,
native runtime revalidation, activation and the rest of issue44 remain separate.
This final cycle does not complete the roadmap or authorize another cycle.
