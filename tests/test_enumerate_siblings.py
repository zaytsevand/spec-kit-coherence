"""Tests for the deterministic half of the cross-spec coherence check.

Every test builds a real git repository on disk with real spec directories and a
real merge base. The enumerator's whole value is that it decides "merged" from
git rather than from prose, so mocking git out would leave the interesting half
untested -- the classic vacuous-by-placement failure.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

import enumerate_siblings as es  # noqa: E402  (sys.path set in conftest.py)

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "enumerate_siblings.py"


def git(repo: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True, text=True)


@pytest.fixture()
def repo(tmp_path: Path) -> Path:
    """A repo whose `origin/main` holds spec 183 and a feature branch adding 192."""
    root = tmp_path / "repo"
    (root / "docs" / "specs").mkdir(parents=True)
    git(root.parent, "init", "-q", str(root))
    git(root, "config", "user.email", "test@example.com")
    git(root, "config", "user.name", "Test")
    git(root, "checkout", "-q", "-b", "main")

    sibling = root / "docs" / "specs" / "183-selector-safety"
    sibling.mkdir()
    (sibling / "spec.md").write_text(
        "# Spec 183 — selector safety\n"
        "\n"
        "## Functional Requirements\n"
        "\n"
        "- **F15 (blocking)**: the inferred semantic role MUST be in the closed per-intent\n"
        "  allowlist; a resume-upload intent may only bind a file input.\n"
        "- F16: log every rejected candidate.\n",
        encoding="utf-8",
    )
    (sibling / "contracts").mkdir()
    (sibling / "contracts" / "openapi.yaml").write_text("openapi: 3.0.0\n", encoding="utf-8")

    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "spec 183")
    # A local ref standing in for the remote; the enumerator only needs a resolvable ref.
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
    return root


def make_feature(repo: Path, body: str, *, name: str = "192-intent-mining") -> Path:
    feature = repo / "docs" / "specs" / name
    feature.mkdir(exist_ok=True)
    (feature / "spec.md").write_text(body, encoding="utf-8")
    return feature


def collect(repo: Path, feature: Path) -> dict:
    return es.collect(
        repo_root=repo,
        feature_dir=feature,
        specs_root=repo / "docs" / "specs",
        base_ref="origin/main",
        max_hits=25,
    )


def test_prose_citation_finds_the_merged_sibling(repo: Path) -> None:
    feature = make_feature(
        repo,
        "# Spec 192\n\nIntents become page-derived. Supersedes assumptions in spec 183.\n",
    )
    result = collect(repo, feature)

    ids = [s["spec_id"] for s in result["merged_siblings"]]
    assert ids == ["183"]
    assert "cited-in-prose" in result["merged_siblings"][0]["link_kinds"]


def test_the_load_bearing_closure_line_is_surfaced_and_ranked_first(repo: Path) -> None:
    """The 183/192 shape: a closed allowlist against a page-derived intent set."""
    feature = make_feature(
        repo,
        "# Spec 192\n\nThe intent set is page-derived and unbounded (spec 183 context).\n",
    )
    result = collect(repo, feature)

    hits = result["merged_siblings"][0]["closure_hits"]
    assert hits, "the closed per-intent allowlist line must be surfaced"
    assert hits[0]["load_bearing"] is True, "a blocking MUST clause outranks a passing mention"
    assert "allowlist" in hits[0]["terms"]

    unbounding = result["feature_unbounding_hits"]
    assert any("page-derived" in h["terms"] for h in unbounding)


def test_an_invariant_that_wraps_across_lines_is_matched_whole(repo: Path) -> None:
    """Regression: spec prose wraps, and a line scanner sees fragments.

    The 183 fixture writes "closed per-intent\\nallowlist". Scanning by raw line
    matched 'closed' on one line and 'allowlist' on the next, so the strongest
    signal in the corpus -- the two together -- was never reported as one hit.
    """
    feature = make_feature(repo, "# Spec 192\n\nIntents are mined per page (spec 183).\n")
    result = collect(repo, feature)

    hits = result["merged_siblings"][0]["closure_hits"]
    top = hits[0]
    assert {"closed", "allowlist"} <= set(top["terms"]), (
        "the wrapped clause must be matched as one promise, not two fragments"
    )
    assert "allowlist" in top["quote"], "the quote must carry the whole clause for the reviewer"


def test_cited_but_absent_is_a_defect(repo: Path) -> None:
    feature = make_feature(repo, "# Spec 192\n\nThis is a prerequisite for spec 187.\n")
    result = collect(repo, feature)

    defects = [d for d in result["defects"] if d["kind"] == "CITED_BUT_ABSENT"]
    assert [d["spec_id"] for d in defects] == ["187"]


def test_a_spec_number_inside_a_code_span_is_an_observation_not_a_defect(repo: Path) -> None:
    """Spec 063's FR-003 quotes `... | spec 018 FR-001` as a sample citation FORMAT.

    Reading that as a real dependency reds CI over someone's example string, which
    teaches people to stop writing examples.
    """
    feature = make_feature(
        repo,
        "# Spec 192\n\n"
        "- **FR-003**: every contract MUST carry a citation, e.g. "
        "`# Encodes: constitution principle XV.1 | spec 018 FR-001`.\n",
    )
    result = collect(repo, feature)

    assert result["defects"] == [], "an illustrative citation must not gate CI"
    assert [o["spec_id"] for o in result["observations"]] == ["018"]
    assert result["observations"][0]["kind"] == "ILLUSTRATIVE_CITATION"


def test_a_spec_number_inside_a_fenced_block_is_also_only_an_observation(repo: Path) -> None:
    feature = make_feature(
        repo,
        "# Spec 192\n\nRun it like this:\n\n"
        "```bash\n"
        "python3 tool.py --feature-dir docs/specs/018-example/\n"
        "```\n",
    )
    result = collect(repo, feature)

    assert result["defects"] == []
    assert [o["spec_id"] for o in result["observations"]] == ["018"]


def test_a_prose_citation_still_gates_even_when_also_quoted_in_code(repo: Path) -> None:
    """Positive control for the two tests above.

    Without this, blanking code spans could silently degrade into dropping every
    citation -- trading a false positive for a false negative, which is worse here.
    """
    feature = make_feature(
        repo,
        "# Spec 192\n\nThis feature depends on spec 018.\n\n"
        "See the format: `# Encodes: spec 018 FR-001`.\n",
    )
    result = collect(repo, feature)

    assert [d["spec_id"] for d in result["defects"]] == ["018"]
    assert result["observations"] == []


def test_a_path_reference_in_backticks_is_still_a_real_citation(repo: Path) -> None:
    """Genuine references are routinely written in backticks BECAUSE they are paths.

    Masking every code span would lose these -- the false-negative failure the
    two-tier split exists to avoid. A backticked path to a spec that DOES exist must
    still enumerate as a sibling.
    """
    feature = make_feature(
        repo, "# Spec 192\n\nBuilds on `docs/specs/183-selector-safety/spec.md`.\n"
    )
    result = collect(repo, feature)

    assert [s["spec_id"] for s in result["merged_siblings"]] == ["183"]
    assert "cited-in-example" in result["merged_siblings"][0]["link_kinds"]


def test_an_unmerged_sibling_is_a_peer_not_a_promise(repo: Path) -> None:
    """A spec dir that exists locally but not on the base ref must not be judged."""
    make_feature(repo, "# Spec 190\n\nA closed taxonomy of things.\n", name="190-peer")
    feature = make_feature(repo, "# Spec 192\n\nRelated: spec 190 and spec 183.\n")
    result = collect(repo, feature)

    assert [s["spec_id"] for s in result["merged_siblings"]] == ["183"]
    assert [s["spec_id"] for s in result["unmerged_siblings"]] == ["190"]


def test_delta_contract_without_a_base_is_a_defect(repo: Path) -> None:
    feature = make_feature(repo, "# Spec 192\n\nContract work.\n")
    (feature / "contracts").mkdir()
    (feature / "contracts" / "openapi.yaml").write_text(
        "openapi: 3.0.0\ninfo:\n  title: API — spec 199 delta (resume path)\n",
        encoding="utf-8",
    )
    result = collect(repo, feature)

    assert any(d["kind"] == "CITED_BUT_ABSENT" and d["spec_id"] == "199" for d in result["defects"])
    assert result["delta_declarations"][0]["declares_delta_over"] == "199"


def test_delta_over_a_spec_that_has_no_contracts_is_flagged(repo: Path) -> None:
    bare = repo / "docs" / "specs" / "150-bare"
    bare.mkdir()
    (bare / "spec.md").write_text("# Spec 150\n", encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "spec 150 without contracts")
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")

    feature = make_feature(repo, "# Spec 192\n")
    (feature / "contracts").mkdir()
    (feature / "contracts" / "openapi.yaml").write_text(
        "openapi: 3.0.0\ninfo:\n  description: Delta over spec 150 surface.\n", encoding="utf-8"
    )
    result = collect(repo, feature)

    assert any(d["kind"] == "DELTA_WITHOUT_BASE" and d["spec_id"] == "150" for d in result["defects"])


def test_the_feature_never_lists_itself(repo: Path) -> None:
    feature = make_feature(repo, "# Spec 192\n\nSee spec 192 above and docs/specs/192-intent-mining/.\n")
    result = collect(repo, feature)

    all_ids = [s["spec_id"] for s in result["merged_siblings"] + result["unmerged_siblings"]]
    assert "192" not in all_ids
    assert result["defects"] == []


def test_implements_header_in_a_changed_file_declares_a_link(repo: Path) -> None:
    git(repo, "checkout", "-q", "-b", "feat/192")
    src = repo / "webapp" / "services"
    src.mkdir(parents=True)
    (src / "mining.py").write_text(
        "# Implements: docs/specs/183-selector-safety/ (F15)\n\nX = 1\n", encoding="utf-8"
    )
    feature = make_feature(repo, "# Spec 192\n\nNo prose citation of any sibling here.\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "feature work")

    result = collect(repo, feature)

    assert [s["spec_id"] for s in result["merged_siblings"]] == ["183"]
    kinds = " ".join(result["merged_siblings"][0]["link_kinds"])
    assert "implements-header" in kinds


def test_cli_json_is_parseable_and_fail_on_defect_sets_exit_1(repo: Path) -> None:
    feature = make_feature(repo, "# Spec 192\n\nDepends on spec 187.\n")
    proc = subprocess.run(
        [
            sys.executable, str(SCRIPT),
            "--repo-root", str(repo),
            "--feature-dir", str(feature),
            "--format", "json",
            "--fail-on-defect",
        ],
        capture_output=True, text=True, check=False,
    )
    assert proc.returncode == 1, "a mechanical defect must fail CI under --fail-on-defect"
    payload = json.loads(proc.stdout)
    assert payload["counts"]["defects"] == 1


def test_clean_feature_exits_zero_even_with_fail_on_defect(repo: Path) -> None:
    """A positive control: the failing tests above must fail for the defect, not by construction."""
    feature = make_feature(repo, "# Spec 192\n\nBuilds on spec 183 without contracts.\n")
    proc = subprocess.run(
        [
            sys.executable, str(SCRIPT),
            "--repo-root", str(repo),
            "--feature-dir", str(feature),
            "--fail-on-defect",
        ],
        capture_output=True, text=True, check=False,
    )
    assert proc.returncode == 0
    assert json.loads(proc.stdout)["counts"]["merged_siblings"] == 1


def test_missing_git_or_bad_ref_fails_open(tmp_path: Path) -> None:
    """No repo, no base ref: report nothing rather than blocking the SDLC."""
    root = tmp_path / "plain"
    feature = root / "docs" / "specs" / "192-intent-mining"
    feature.mkdir(parents=True)
    (feature / "spec.md").write_text("# Spec 192\n\nSee spec 183.\n", encoding="utf-8")

    result = es.collect(
        repo_root=root,
        feature_dir=feature,
        specs_root=root / "docs" / "specs",
        base_ref="origin/main",
        max_hits=25,
    )
    assert result["merged_siblings"] == []
    assert [d["kind"] for d in result["defects"]] == ["CITED_BUT_ABSENT"]
