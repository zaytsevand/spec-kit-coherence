---
name: "speckit.coherence.cross-spec"
description: "Check whether the invariants of already-merged sibling specs still hold after this feature's change, and whether the amendment was written where it belongs."
argument-hint: "Optional: a feature dir (defaults to the current feature), or 'draft' to jump straight to the remediation-spec step"
---

## User Input

```text
$ARGUMENTS
```

Consider the user input before proceeding (if not empty).

## Goal

`/speckit-analyze` reads **one** feature directory: its `spec.md`, `plan.md`, `tasks.md`, and the
constitution. It is therefore blind to the failure this command exists for — a feature that is
internally coherent while **invalidating an assumption a different, already-merged spec depends on**.

Nobody notices, because each document passed its own gate.

The concrete shape, stated once so it is not abstract: a merged spec makes a closed per-intent
allowlist its central safety control, which is sound while the intent set is closed and
code-declared. A later spec makes the intent set page-derived and unbounded. The first spec is not
*wrong* — an assumption underneath it moved, and no amendment was ever written. Both specs merged
separately. Nothing diffed them against each other.

This command diffs **document against document**. Not document against code — that is
`spec-walkthrough`'s job. Not coupling inside the running system — that is an architecture review.
If a finding here would still stand with all the code deleted, it belongs to this command.

## Operating Constraints

**READ-ONLY by default.** Do not modify `spec.md`, `plan.md`, `tasks.md`, contracts, or code. The
only writing this command may do is the optional remediation-spec draft in Step 6, and only after
the user explicitly says yes.

**FAIL-OPEN.** If the enumerator script errors, memory recall is unavailable, or a sibling cannot
be read, report what is missing and continue. Never block the SDLC on this check.

**Amendments belong in the sibling.** When this command proposes a fix, the artefact to change is
almost always the *sibling's* — the sibling is the declaring document. "Fix it in the feature" is
usually the wrong answer, and saying so is the point.

## Execution Steps

### 1. Locate the feature

If `$ARGUMENTS` names a spec directory, use it. Otherwise run
`.specify/scripts/bash/check-prerequisites.sh --json` from the repo root and take `FEATURE_DIR`.
If neither resolves, ask the user which spec directory to check and stop until answered.

Read `.specify/extensions/coherence/coherence-config.yml` if present (fall back to the documented
defaults if it is missing or unparseable — do not fail).

### 2. Enumerate the sibling set — deterministically, not by intuition

Run:

```bash
python3 .specify/extensions/coherence/scripts/enumerate_siblings.py \
  --feature-dir <FEATURE_DIR> --format json
```

The script returns the siblings this feature has a **declared** link to — cited by number in its
prose, named in an `# Implements:` header of a file this branch changed, or standing behind a
contract that declares itself a delta. It also returns, per merged sibling, the lines whose wording
promises a **closed** world, and for this feature, the lines that promise an **unbounded** one.

Do not widen the set by intuition. "Specs that feel related" is how this command degenerates into a
second architecture review. If you believe a sibling is missing from the list, say so explicitly as
an observation, and say which declared link *should* have existed — a missing declaration is itself
a finding.

Report the script's `defects` array immediately. Those need no judgment:

- **CITED_BUT_ABSENT** — the feature depends on a spec nobody can open. The dependency is real even
  when the document is not. This is a coherence defect, not a footnote.
- **DELTA_WITHOUT_BASE** — a contract calls itself a delta over a spec that has no contract to be a
  delta of, so no document is authoritative for that shape.

### 3. Recall what was already decided (memory hook-in)

Before judging any invariant, invoke the memory extension so this check is informed by decisions
that were made in past sessions and never made it into either document:

```
/speckit-memory-recall <feature id> <each merged sibling id and slug>, cross-spec amendment,
superseded invariant, allowlist, taxonomy, closed set
```

If `speckit.memory.recall` is not installed or returns nothing, note "no prior-art recall available"
and continue — this step informs judgment, it does not gate it.

Use what comes back for exactly one purpose: distinguishing **SILENTLY BROKEN** from **AMENDED**.
An amendment that was discussed and then written into the sibling is AMENDED. An amendment that was
discussed and never written is SILENTLY BROKEN — and the recall is the evidence that the team knew,
which raises severity rather than lowering it.

### 4. Ask the assumption question of every merged sibling invariant

For each merged sibling, take its load-bearing promises — requirements its own prose calls blocking,
central, "the fence", or MUST; its success criteria; anything the sibling says is the reason it
exists. You are **not reviewing the sibling**. You are inventorying what it promised.

Then, of each: *what does this invariant assume about the world, and does this feature change it?*

The enumerator has already put the two halves side by side. The highest-yield pairing, by a wide
margin, is a sibling invariant phrased **closed / fixed / enumerated / exhaustive / allowlist /
taxonomy** against a thing this feature makes **page-derived / mined / operator-editable /
data-driven / unbounded**. Start there, then read past the vocabulary — the wording is a filter, not
the finding. An invariant can assume a closed world without using any of those words, and the
183-style hole is exactly that case: the sibling never wrote "assumes the intent set is finite."

### 5. Classify and report

One verdict per sibling invariant:

| Verdict | Meaning |
|---|---|
| **HOLDS** | the assumption is untouched. Say so in one line; do not pad. |
| **SILENTLY BROKEN** | the feature invalidates it and no amendment exists. This is the finding. |
| **AMENDED** | the feature changes it *and* says so — verify the amendment is in the **sibling's** artefact, not only in this feature's prose. An amendment that lives only in the changing document has not been made. |
| **CITED_BUT_ABSENT** | from Step 2. |

Emit a table matching `/speckit-analyze`'s report shape so both outputs read as one document:

| ID | Sibling | Invariant | Verdict | Severity | Evidence | Smallest honest fix |
|----|---------|-----------|---------|----------|----------|---------------------|
| X1 | 183 | closed per-intent allowlist (F15) | SILENTLY BROKEN | CRITICAL | `183/spec.md:L##` + `192/spec.md:L##` | amend **183** F15 to state the intent set is open, and name the control that replaces closure |

Severity guide: **CRITICAL** when the broken invariant is a safety or security control, or when the
sibling names it as the reason the sibling exists. **HIGH** when a contract or a consumer depends on
it. **MEDIUM** when the contradiction is real but nothing consumes it yet. Cap the table at
`max_findings` (default 12); summarize any overflow rather than truncating silently.

For every finding, state **who inherits the contradiction** — the sibling's owner, the consumer of
its contract, or the operator who will hit it at runtime. A finding without an inheritor is an
observation, not a finding.

Say plainly, where it applies: **this is governance, not refactoring.** A cross-spec amendment
changes another spec's promises. It needs that spec's owner, not a code edit.

Then refuse the four temptations, out loud if they came up:

- *"Both are merged, so they are consistent."* Merge order is not reconciliation.
- *Restating the architecture review.* Coupling inside the system is not this command's business.
- *Spec-versus-code reconciliation.* Cite code only as evidence that an assumption moved.
- *Grading the sibling's design.* The sibling was probably well-reasoned. The finding is that the
  **pair** was never reconciled — and only that framing is actionable.

If nothing is broken, say so in one paragraph with the sibling count and the invariants checked. A
clean result is a real result; do not manufacture findings to justify the round.

### 6. Optional — draft the remediation spec

Some findings are fixed by an edit to a sibling. Others reveal that the reconciliation is *new
work*: a control has to be replaced, not just re-worded. Closure was the sibling's safety mechanism;
if this feature removes closure, something has to take its place, and that something does not exist.

When at least one finding requires new work, offer — do not perform:

> Finding X1 cannot be closed by amending spec 183 alone: removing the closed allowlist leaves the
> control it provided unimplemented. Draft a remediation spec for the replacement control?

Skip the offer entirely when `remediation_spec_enabled` is false, or when every finding is closable
by amending existing prose. Only offer for findings you would rank HIGH or CRITICAL — a MEDIUM
contradiction nobody consumes does not deserve a spec.

On an explicit yes, and only then, run `/speckit-specify` with a description that carries the
finding's own evidence into the new spec:

```
Reconcile <finding>: spec <sibling> depends on <invariant>, which spec <feature> invalidates by
making <thing> <unbounded-property>. The control that closure provided (<what it prevented>) is now
unimplemented. Scope: the replacement control, plus the amendment to spec <sibling> recording that
its original invariant no longer holds and why.
```

Then stop. Do not plan it, do not task it, do not implement it. Report the new spec's number and
directory and hand back — the operator decides whether it is next.

If the user declines, record the finding as **deferred with a named owner** in your report. A
finding that is neither fixed nor deferred with an owner is a finding that will be rediscovered by
the next incident, which is the failure this whole command exists to prevent.
