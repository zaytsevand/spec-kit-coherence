#!/usr/bin/env python3
"""Deterministic half of the cross-spec coherence check.

Enumerates the MERGED sibling specs a feature has a *declared* link to, and
reports the two mechanical defects that need no judgment at all:

  * CITED_BUT_ABSENT      - the feature cites a spec number that has no directory
  * DELTA_WITHOUT_BASE    - a contract declares itself a delta over a spec whose
                            declaring contract cannot be found

It also collects the raw material for the judgment pass that runs after it:
for every merged sibling, the lines whose wording promises a CLOSED world
(allowlist, taxonomy, exhaustive, ...), and for the feature under review, the
lines that promise an UNBOUNDED one (page-derived, mined, operator-editable...).

Pairing those two lists is a semantic call and is deliberately NOT made here.
This script never decides whether an invariant still holds; it only puts the
two halves of the question on the same page so a reviewer -- human or agent --
answers it against evidence instead of memory.

stdlib only, read-only, fail-open by default. Exits non-zero only under
--fail-on-defect, which is how CI should invoke it.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

# A spec is identified by its three-digit number. Both a bare citation
# ("spec 183", "spec-183") and a path citation ("docs/specs/183-foo/") count.
_SPEC_PATH_RE = re.compile(r"specs?/(\d{3})-[a-z0-9][a-z0-9-]*", re.IGNORECASE)
_SPEC_WORD_RE = re.compile(r"\bspec[\s\-]?(\d{3})\b", re.IGNORECASE)
_IMPLEMENTS_RE = re.compile(r"#\s*Implements:\s*\S*?specs?/(\d{3})-", re.IGNORECASE)
# Fenced blocks (``` or ~~~) and inline code spans (any run of backticks). Fences are
# matched first so a stray backtick inside one cannot start a span.
_CODE_RE = re.compile(
    r"^[ \t]*(?P<f>```+|~~~+)[^\n]*\n.*?^[ \t]*(?P=f)[^\n]*$"  # fenced block
    r"|(?P<t>`+)(?:(?!(?P=t)).)*?(?P=t)",                      # inline span
    re.DOTALL | re.MULTILINE,
)
# "delta over the spec-026 surface", "spec 098 delta", "Delta over spec 184"
_DELTA_RE = re.compile(r"delta[^.\n]{0,60}?spec[\s\-]?(\d{3})|spec[\s\-]?(\d{3})[^.\n]{0,20}?delta", re.IGNORECASE)

# Wording that promises a closed world. A sibling invariant phrased this way is
# the high-yield shape: it breaks silently when a later feature opens the set.
CLOSURE_VOCAB = [
    "closed set", "closed per-", "closed", "fixed set", "enumerated", "exhaustive",
    "allowlist", "allow-list", "whitelist", "taxonomy", "finite", "canonical list",
    "code-declared", "must be one of", "one of the following", "predefined",
]

# Wording that promises an unbounded one. The feature side of the same question.
UNBOUNDING_VOCAB = [
    "page-derived", "page derived", "data-driven", "data driven", "operator-editable",
    "operator editable", "mined", "unbounded", "open-ended", "arbitrary",
    "discovered at runtime", "runtime-derived", "inferred", "user-supplied",
    "dynamically", "dynamic", "extensible at runtime",
]

# Sections whose requirements are load-bearing. A sibling's whole spec.md is too
# much to hand a reviewer; its promises are what matter.
INVARIANT_MARKERS = ["blocking", "central", "the fence", "MUST", "invariant", "safety"]


@dataclass
class Sibling:
    spec_id: str
    slug: str | None = None
    path: str | None = None
    merged: bool = False
    link_kinds: list[str] = field(default_factory=list)
    closure_hits: list[dict] = field(default_factory=list)
    closure_hits_total: int = 0

    def as_dict(self) -> dict:
        return {
            "spec_id": self.spec_id,
            "slug": self.slug,
            "path": self.path,
            "merged": self.merged,
            "link_kinds": sorted(set(self.link_kinds)),
            "closure_hits": self.closure_hits,
            "closure_hits_total": self.closure_hits_total,
            "closure_hits_suppressed": max(0, self.closure_hits_total - len(self.closure_hits)),
        }


def run_git(repo_root: Path, *args: str) -> str:
    """Run git read-only. Returns '' on any failure -- fail-open by design."""
    try:
        out = subprocess.run(
            ["git", *args],
            cwd=repo_root,
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return out.stdout if out.returncode == 0 else ""


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def split_prose_and_code(text: str) -> tuple[str, str]:
    """Return (prose, code) -- the same text twice, with the other half blanked out.

    Blanking rather than deleting keeps every offset intact, so line numbers stay
    honest in both halves.

    Why this split exists: a spec number inside a code span is usually an
    ILLUSTRATIVE token, not a dependency. Spec 063's FR-003 quotes
    `# Encodes: ... | spec 018 FR-001` as a sample citation *format*; reading that
    as a real dependency on spec 018 is a false positive.

    But the fix is not to drop code-span citations outright. Plenty of genuine
    references are written as `docs/specs/183-foo/spec.md`, in backticks, precisely
    because they are paths. Dropping those would trade a false positive for a false
    NEGATIVE -- much worse here, since the whole job of this tool is not missing
    things. So both halves are kept and the caller decides what each is worth.
    """
    out_prose = list(text)
    out_code = [" "] * len(text)
    for match in _CODE_RE.finditer(text):
        start, end = match.span()
        out_code[start:end] = text[start:end]
        out_prose[start:end] = [" " if c != "\n" else "\n" for c in text[start:end]]
    return "".join(out_prose), "".join(out_code)


def cited_spec_ids(text: str) -> set[str]:
    return {m.group(1) for m in _SPEC_PATH_RE.finditer(text)} | {
        m.group(1) for m in _SPEC_WORD_RE.finditer(text)
    }


def find_spec_dir(specs_root: Path, spec_id: str) -> Path | None:
    matches = sorted(p for p in specs_root.glob(f"{spec_id}-*") if p.is_dir())
    return matches[0] if matches else None


def is_merged(repo_root: Path, base_ref: str, rel_path: str) -> bool:
    """Merged == the spec directory exists on the base ref, not just locally.

    This is the honest test for 'MERGED sibling': a spec that only exists in
    the working tree is a peer under construction, not a promise already made.
    """
    return bool(run_git(repo_root, "ls-tree", "--name-only", base_ref, rel_path).strip())


def changed_files(repo_root: Path, base_ref: str) -> list[str]:
    out = run_git(repo_root, "diff", "--name-only", f"{base_ref}...HEAD")
    if not out:
        out = run_git(repo_root, "diff", "--name-only", base_ref)
    return [line for line in out.splitlines() if line.strip()]


def implements_spec_ids(repo_root: Path, files: list[str]) -> dict[str, list[str]]:
    """spec_id -> the changed files carrying its `# Implements:` header."""
    found: dict[str, list[str]] = {}
    for rel in files:
        if not rel.endswith((".py", ".js", ".ts", ".sh")):
            continue
        path = repo_root / rel
        if not path.is_file():
            continue
        # The header is a file-level marker; only the head of the file matters.
        head = "\n".join(read_text(path).splitlines()[:15])
        for match in _IMPLEMENTS_RE.finditer(head):
            found.setdefault(match.group(1), []).append(rel)
    return found


def delta_declarations(feature_dir: Path) -> list[dict]:
    """Contracts in this feature that declare themselves a delta over a sibling."""
    out: list[dict] = []
    contracts = feature_dir / "contracts"
    if not contracts.is_dir():
        return out
    for path in sorted(contracts.glob("*.y*ml")):
        text = read_text(path)
        for match in _DELTA_RE.finditer(text):
            spec_id = match.group(1) or match.group(2)
            line_no = text[: match.start()].count("\n") + 1
            out.append(
                {
                    "contract": str(path),
                    "line": line_no,
                    "declares_delta_over": spec_id,
                    "quote": text.splitlines()[line_no - 1].strip()[:200],
                }
            )
    return out


def paragraphs(text: str) -> list[tuple[int, str]]:
    """Split into blank-line-separated blocks, each with its first line number.

    Scanning by raw line loses any invariant whose wording wraps -- and spec prose
    wraps constantly. "the role MUST be in the closed per-intent\\nallowlist" is one
    promise, and a line scanner sees two fragments and matches neither properly.
    A paragraph is the smallest unit that reliably holds a whole clause.
    """
    blocks: list[tuple[int, str]] = []
    start = 1
    buffer: list[str] = []
    for idx, line in enumerate(text.splitlines(), start=1):
        if line.strip():
            if not buffer:
                start = idx
            buffer.append(line.strip())
        elif buffer:
            blocks.append((start, " ".join(buffer)))
            buffer = []
    if buffer:
        blocks.append((start, " ".join(buffer)))
    return blocks


def vocab_hits(path: Path, vocab: list[str], max_hits: int) -> list[dict]:
    """Paragraphs in `path` carrying closure/unbounding wording, with context."""
    hits: list[dict] = []
    for line_no, block in paragraphs(read_text(path)):
        low = block.lower()
        matched = [w for w in vocab if w in low]
        if not matched:
            continue
        hits.append(
            {
                "file": str(path),
                "line": line_no,
                "terms": matched,
                "load_bearing": any(m.lower() in low for m in INVARIANT_MARKERS),
                "quote": block[:240],
            }
        )
        if len(hits) >= max_hits:
            break
    # Load-bearing lines first -- a MUST clause outranks a passing mention.
    hits.sort(key=lambda h: (not h["load_bearing"], h["line"]))
    return hits


def collect(
    repo_root: Path,
    feature_dir: Path,
    specs_root: Path,
    base_ref: str,
    max_hits: int,
    per_sibling: int = 5,
    load_bearing_only: bool = False,
) -> dict:
    feature_text = "".join(
        read_text(feature_dir / name) for name in ("spec.md", "plan.md", "tasks.md")
    )
    self_id_match = re.match(r"(\d{3})-", feature_dir.name)
    self_id = self_id_match.group(1) if self_id_match else None

    siblings: dict[str, Sibling] = {}

    def note(spec_id: str, kind: str) -> Sibling:
        sib = siblings.setdefault(spec_id, Sibling(spec_id=spec_id))
        sib.link_kinds.append(kind)
        return sib

    # Two tiers of citation. A number in running prose is a claimed dependency; a
    # number that appears ONLY inside a code span or fence is an illustrative token
    # until something else corroborates it. The tiers differ in what they may
    # escalate to, never in whether they are reported.
    prose_text, code_text = split_prose_and_code(feature_text)
    prose_ids = cited_spec_ids(prose_text)
    code_only_ids = cited_spec_ids(code_text) - prose_ids

    for spec_id in sorted(prose_ids):
        if spec_id != self_id:
            note(spec_id, "cited-in-prose")

    for spec_id in sorted(code_only_ids):
        if spec_id != self_id:
            note(spec_id, "cited-in-example")

    for spec_id, files in implements_spec_ids(repo_root, changed_files(repo_root, base_ref)).items():
        if spec_id != self_id:
            note(spec_id, f"implements-header ({len(files)} changed file(s))")

    deltas = delta_declarations(feature_dir)
    for delta in deltas:
        if delta["declares_delta_over"] != self_id:
            note(delta["declares_delta_over"], "delta-contract")

    defects: list[dict] = []
    observations: list[dict] = []

    for spec_id, sib in siblings.items():
        spec_dir = find_spec_dir(specs_root, spec_id)
        if spec_dir is None:
            kinds = sorted(set(sib.link_kinds))
            # Cited ONLY from inside a code span or fence, and the directory does not
            # exist: almost always a sample citation format or a command in a snippet.
            # Reported, never gated on -- a CI job that reds on someone's example
            # string teaches people to stop writing examples.
            if kinds == ["cited-in-example"]:
                observations.append(
                    {
                        "kind": "ILLUSTRATIVE_CITATION",
                        "spec_id": spec_id,
                        "detail": (
                            f"spec {spec_id} appears only inside a code span or fence and has no "
                            f"directory under {specs_root}. Reads as an example, not a dependency; "
                            f"if it is a real one, cite it in prose so it is gated."
                        ),
                    }
                )
                continue
            defects.append(
                {
                    "kind": "CITED_BUT_ABSENT",
                    "spec_id": spec_id,
                    "detail": (
                        f"spec {spec_id} is cited by this feature "
                        f"({', '.join(kinds)}) but no directory "
                        f"{specs_root}/{spec_id}-* exists"
                    ),
                }
            )
            continue
        sib.slug = spec_dir.name
        sib.path = str(spec_dir)
        sib.merged = is_merged(repo_root, base_ref, str(spec_dir.relative_to(repo_root)))
        spec_md = spec_dir / "spec.md"
        if sib.merged and spec_md.is_file():
            hits = vocab_hits(spec_md, CLOSURE_VOCAB, max_hits)
            if load_bearing_only:
                hits = [h for h in hits if h["load_bearing"]]
            # Trim per sibling, not merely per document. A mature spec says
            # "closed" or "allowlist" dozens of times in passing; handing a
            # reviewer all of them buries the two or three promises that are
            # actually load-bearing -- the noise failure that plausibly sank the
            # earlier community attempts at cross-spec analysis. Load-bearing
            # lines already sort first, so the head is the signal. The suppressed
            # count is always reported, so this narrows without hiding.
            sib.closure_hits_total = len(hits)
            sib.closure_hits = hits[:per_sibling]

    # A delta contract with no locatable declaring contract asserts a shape
    # nobody owns -- the mechanical half of "which document is authoritative".
    for delta in deltas:
        base_id = delta["declares_delta_over"]
        base_dir = find_spec_dir(specs_root, base_id)
        if base_dir is None:
            continue  # already reported as CITED_BUT_ABSENT
        base_contracts = base_dir / "contracts"
        if not base_contracts.is_dir() or not any(base_contracts.glob("*.y*ml")):
            defects.append(
                {
                    "kind": "DELTA_WITHOUT_BASE",
                    "spec_id": base_id,
                    "detail": (
                        f"{delta['contract']}:{delta['line']} declares a delta over spec "
                        f"{base_id}, but {base_contracts} holds no contract to be a delta of"
                    ),
                    "quote": delta["quote"],
                }
            )

    unbounding = []
    for name in ("spec.md", "plan.md"):
        path = feature_dir / name
        if path.is_file():
            unbounding.extend(vocab_hits(path, UNBOUNDING_VOCAB, max_hits))

    merged = [s.as_dict() for s in siblings.values() if s.merged]
    unmerged = [s.as_dict() for s in siblings.values() if s.path and not s.merged]

    return {
        "feature": {"id": self_id, "path": str(feature_dir)},
        "base_ref": base_ref,
        "merged_siblings": sorted(merged, key=lambda s: s["spec_id"]),
        "unmerged_siblings": sorted(unmerged, key=lambda s: s["spec_id"]),
        "delta_declarations": deltas,
        "feature_unbounding_hits": unbounding,
        "defects": defects,
        "observations": observations,
        "counts": {
            "merged_siblings": len(merged),
            "unmerged_siblings": len(unmerged),
            "defects": len(defects),
            "observations": len(observations),
            "closure_lines": sum(len(s["closure_hits"]) for s in merged),
            "unbounding_lines": len(unbounding),
        },
    }


def render_markdown(result: dict) -> str:
    lines: list[str] = []
    counts = result["counts"]
    lines.append(
        f"Feature {result['feature']['id']} vs {counts['merged_siblings']} merged sibling(s) "
        f"(base {result['base_ref']}). "
        f"{counts['defects']} mechanical defect(s); "
        f"{counts['closure_lines']} closure line(s) vs {counts['unbounding_lines']} unbounding line(s)."
    )

    if result["defects"]:
        lines.append("\n### Mechanical defects (no judgment required)\n")
        for defect in result["defects"]:
            lines.append(f"- **{defect['kind']}** spec {defect['spec_id']} — {defect['detail']}")

    if result.get("observations"):
        lines.append("\n### Observations (reported, never gated)\n")
        for obs in result["observations"]:
            lines.append(f"- **{obs['kind']}** spec {obs['spec_id']} — {obs['detail']}")

    if result["merged_siblings"]:
        lines.append("\n### Merged siblings and their closed-world promises\n")
        for sib in result["merged_siblings"]:
            lines.append(f"- **spec {sib['spec_id']}** (`{sib['slug']}`) via {', '.join(sib['link_kinds'])}")
            for hit in sib["closure_hits"]:
                flag = " **[load-bearing]**" if hit["load_bearing"] else ""
                lines.append(f"    - `{hit['file']}:{hit['line']}`{flag} {hit['terms']} — {hit['quote']}")
            suppressed = sib.get("closure_hits_suppressed", 0)
            if suppressed:
                lines.append(f"    - _+{suppressed} further closure line(s) not shown_")
            if not sib["closure_hits"]:
                lines.append("    - _no closed-world wording found_")

    if result["feature_unbounding_hits"]:
        lines.append("\n### This feature's unbounding language\n")
        for hit in result["feature_unbounding_hits"]:
            lines.append(f"- `{hit['file']}:{hit['line']}` {hit['terms']} — {hit['quote']}")

    if result["unmerged_siblings"]:
        ids = ", ".join(s["spec_id"] for s in result["unmerged_siblings"])
        lines.append(f"\n_Cited but not yet on {result['base_ref']} (peers, not promises): {ids}_")

    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Enumerate merged sibling specs a feature has a declared link to."
    )
    parser.add_argument("--feature-dir", required=True, help="the spec directory under review")
    parser.add_argument("--specs-root", default="docs/specs", help="root holding NNN-slug spec dirs")
    parser.add_argument("--base-ref", default="origin/main", help="ref that defines 'merged'")
    parser.add_argument("--repo-root", default=".", help="repository root")
    parser.add_argument("--max-hits", type=int, default=25, help="cap vocabulary hits per document")
    parser.add_argument(
        "--max-hits-per-sibling",
        type=int,
        default=5,
        help="cap closure hits shown per sibling; the suppressed count is always reported",
    )
    parser.add_argument(
        "--load-bearing-only",
        action="store_true",
        help="keep only closure lines that also read as blocking/MUST/invariant/safety",
    )
    parser.add_argument("--format", choices=("json", "markdown"), default="json")
    parser.add_argument(
        "--fail-on-defect",
        action="store_true",
        help="exit 1 when a mechanical defect is found (how CI should invoke this)",
    )
    args = parser.parse_args(argv)

    repo_root = Path(args.repo_root).resolve()
    feature_dir = Path(args.feature_dir)
    if not feature_dir.is_absolute():
        feature_dir = (repo_root / feature_dir).resolve()
    specs_root = Path(args.specs_root)
    if not specs_root.is_absolute():
        specs_root = (repo_root / specs_root).resolve()

    if not feature_dir.is_dir():
        print(f"feature dir not found: {feature_dir}", file=sys.stderr)
        return 2

    result = collect(
        repo_root,
        feature_dir,
        specs_root,
        args.base_ref,
        args.max_hits,
        per_sibling=args.max_hits_per_sibling,
        load_bearing_only=args.load_bearing_only,
    )

    if args.format == "json":
        print(json.dumps(result, indent=2))
    else:
        print(render_markdown(result))

    if args.fail_on_defect and result["defects"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
