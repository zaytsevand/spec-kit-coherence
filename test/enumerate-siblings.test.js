'use strict';

/**
 * Tests for the deterministic half of the cross-spec coherence check.
 *
 * Every test builds a real git repository on disk with real spec directories and
 * a real merge base. The enumerator's whole value is that it decides "merged"
 * from git rather than from prose, so mocking git out would leave the interesting
 * half untested -- the classic vacuous-by-placement failure.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'enumerate-siblings.js');
const { collect, splitProseAndCode, citedSpecIds } = require(SCRIPT);

function git(cwd, ...args) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** A repo whose `origin/main` holds spec 183, ready for a feature branch adding 192. */
function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coherence-'));
  fs.mkdirSync(path.join(root, 'docs', 'specs'), { recursive: true });
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'checkout', '-q', '-b', 'main');

  const sibling = path.join(root, 'docs', 'specs', '183-selector-safety');
  fs.mkdirSync(sibling);
  fs.writeFileSync(
    path.join(sibling, 'spec.md'),
    '# Spec 183 — selector safety\n' +
      '\n' +
      '## Functional Requirements\n' +
      '\n' +
      '- **F15 (blocking)**: the inferred semantic role MUST be in the closed per-intent\n' +
      '  allowlist; a resume-upload intent may only bind a file input.\n' +
      '- F16: log every rejected candidate.\n',
  );
  fs.mkdirSync(path.join(sibling, 'contracts'));
  fs.writeFileSync(path.join(sibling, 'contracts', 'openapi.yaml'), 'openapi: 3.0.0\n');

  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'spec 183');
  // A local ref standing in for the remote; the enumerator only needs a resolvable ref.
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return root;
}

function makeFeature(root, body, name = '192-intent-mining') {
  const dir = path.join(root, 'docs', 'specs', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'spec.md'), body);
  return dir;
}

function run(root, featureDir) {
  return collect({
    repoRoot: root,
    featureDir,
    specsRoot: path.join(root, 'docs', 'specs'),
    baseRef: 'origin/main',
    maxHits: 25,
  });
}

test('a prose citation finds the merged sibling', () => {
  const root = makeRepo();
  const feature = makeFeature(root, '# Spec 192\n\nIntents become page-derived. Supersedes assumptions in spec 183.\n');
  const result = run(root, feature);

  assert.deepEqual(result.merged_siblings.map((s) => s.spec_id), ['183']);
  assert.ok(result.merged_siblings[0].link_kinds.includes('cited-in-prose'));
});

test('the load-bearing closure line is surfaced and ranked first', () => {
  const root = makeRepo();
  const feature = makeFeature(root, '# Spec 192\n\nThe intent set is page-derived and unbounded (spec 183 context).\n');
  const result = run(root, feature);

  const hits = result.merged_siblings[0].closure_hits;
  assert.ok(hits.length > 0, 'the closed per-intent allowlist line must be surfaced');
  assert.equal(hits[0].load_bearing, true, 'a blocking MUST clause outranks a passing mention');
  assert.ok(hits[0].terms.includes('allowlist'));
  assert.ok(result.feature_unbounding_hits.some((h) => h.terms.includes('page-derived')));
});

test('an invariant that wraps across lines is matched whole', () => {
  // Regression: the 183 fixture writes "closed per-intent\nallowlist". Scanning by
  // raw line matched 'closed' on one line and 'allowlist' on the next, so the
  // strongest signal in the corpus was never reported as one hit.
  const root = makeRepo();
  const feature = makeFeature(root, '# Spec 192\n\nIntents are mined per page (spec 183).\n');
  const top = run(root, feature).merged_siblings[0].closure_hits[0];

  assert.ok(top.terms.includes('closed'), 'the wrapped clause must match as one promise');
  assert.ok(top.terms.includes('allowlist'), 'not as two fragments');
  assert.ok(top.quote.includes('allowlist'), 'the quote must carry the whole clause');
});

test('a cited-but-absent spec is a defect', () => {
  const root = makeRepo();
  const feature = makeFeature(root, '# Spec 192\n\nThis is a prerequisite for spec 187.\n');
  const defects = run(root, feature).defects.filter((d) => d.kind === 'CITED_BUT_ABSENT');

  assert.deepEqual(defects.map((d) => d.spec_id), ['187']);
});

test('a spec number inside a code span is an observation, not a defect', () => {
  // Spec 063's FR-003 quotes `... | spec 018 FR-001` as a sample citation FORMAT.
  // Gating on that reds CI over an example string, which teaches people to stop
  // writing examples.
  const root = makeRepo();
  const feature = makeFeature(
    root,
    '# Spec 192\n\n- **FR-003**: every contract MUST carry a citation, e.g. ' +
      '`# Encodes: constitution principle XV.1 | spec 018 FR-001`.\n',
  );
  const result = run(root, feature);

  assert.deepEqual(result.defects, [], 'an illustrative citation must not gate CI');
  assert.deepEqual(result.observations.map((o) => o.spec_id), ['018']);
  assert.equal(result.observations[0].kind, 'ILLUSTRATIVE_CITATION');
});

test('a spec number inside a fenced block is also only an observation', () => {
  const root = makeRepo();
  const feature = makeFeature(
    root,
    '# Spec 192\n\nRun it like this:\n\n```bash\nnode tool.js --feature-dir docs/specs/018-example/\n```\n',
  );
  const result = run(root, feature);

  assert.deepEqual(result.defects, []);
  assert.deepEqual(result.observations.map((o) => o.spec_id), ['018']);
});

test('a prose citation still gates even when also quoted in code', () => {
  // Positive control. Without it, blanking code spans could silently degrade into
  // dropping every citation -- trading a false positive for a false negative.
  const root = makeRepo();
  const feature = makeFeature(
    root,
    '# Spec 192\n\nThis feature depends on spec 018.\n\nSee the format: `# Encodes: spec 018 FR-001`.\n',
  );
  const result = run(root, feature);

  assert.deepEqual(result.defects.map((d) => d.spec_id), ['018']);
  assert.deepEqual(result.observations, []);
});

test('a path reference in backticks is still a real citation', () => {
  // Genuine references are routinely written in backticks BECAUSE they are paths.
  const root = makeRepo();
  const feature = makeFeature(root, '# Spec 192\n\nBuilds on `docs/specs/183-selector-safety/spec.md`.\n');
  const result = run(root, feature);

  assert.deepEqual(result.merged_siblings.map((s) => s.spec_id), ['183']);
  assert.ok(result.merged_siblings[0].link_kinds.includes('cited-in-example'));
});

test('an astral character does not shift the prose/code split', () => {
  // Regression from the Python->JS port: match.index counts UTF-16 code UNITS, so
  // building the buffer with Array.from() (code POINTS) drifted every index after
  // the first emoji and blanked the wrong region. Spec prose contains emoji
  // routinely, so this silently lost real citations on 7 of 169 real specs.
  const text = '🔴 blocker `inline` and then (spec 183) follows.';
  const [prose, code] = splitProseAndCode(text);

  assert.equal(prose.length, text.length, 'prose must stay the same length as the source');
  assert.equal(code.length, text.length, 'code must stay the same length as the source');
  assert.ok(prose.includes('spec 183'), 'a citation after an emoji must survive in prose');
  assert.ok(code.includes('inline'), 'the code span must land in the code half');
  assert.deepEqual([...citedSpecIds(prose)], ['183']);
});

test('an unmerged sibling is a peer, not a promise', () => {
  const root = makeRepo();
  makeFeature(root, '# Spec 190\n\nA closed taxonomy of things.\n', '190-peer');
  const feature = makeFeature(root, '# Spec 192\n\nRelated: spec 190 and spec 183.\n');
  const result = run(root, feature);

  assert.deepEqual(result.merged_siblings.map((s) => s.spec_id), ['183']);
  assert.deepEqual(result.unmerged_siblings.map((s) => s.spec_id), ['190']);
});

test('a delta contract over a nonexistent spec is a defect', () => {
  const root = makeRepo();
  const feature = makeFeature(root, '# Spec 192\n\nContract work.\n');
  fs.mkdirSync(path.join(feature, 'contracts'));
  fs.writeFileSync(
    path.join(feature, 'contracts', 'openapi.yaml'),
    'openapi: 3.0.0\ninfo:\n  title: API — spec 199 delta (resume path)\n',
  );
  const result = run(root, feature);

  assert.ok(result.defects.some((d) => d.kind === 'CITED_BUT_ABSENT' && d.spec_id === '199'));
  assert.equal(result.delta_declarations[0].declares_delta_over, '199');
});

test('a delta over a spec that ships no contract is flagged', () => {
  const root = makeRepo();
  const bare = path.join(root, 'docs', 'specs', '150-bare');
  fs.mkdirSync(bare);
  fs.writeFileSync(path.join(bare, 'spec.md'), '# Spec 150\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'spec 150 without contracts');
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

  const feature = makeFeature(root, '# Spec 192\n');
  fs.mkdirSync(path.join(feature, 'contracts'));
  fs.writeFileSync(
    path.join(feature, 'contracts', 'openapi.yaml'),
    'openapi: 3.0.0\ninfo:\n  description: Delta over spec 150 surface.\n',
  );
  const result = run(root, feature);

  assert.ok(result.defects.some((d) => d.kind === 'DELTA_WITHOUT_BASE' && d.spec_id === '150'));
});

test('the feature never lists itself', () => {
  const root = makeRepo();
  const feature = makeFeature(root, '# Spec 192\n\nSee spec 192 above and docs/specs/192-intent-mining/.\n');
  const result = run(root, feature);

  const all = [...result.merged_siblings, ...result.unmerged_siblings].map((s) => s.spec_id);
  assert.ok(!all.includes('192'));
  assert.deepEqual(result.defects, []);
});

test('an Implements header in a changed file declares a link', () => {
  const root = makeRepo();
  git(root, 'checkout', '-q', '-b', 'feat/192');
  const src = path.join(root, 'webapp', 'services');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'mining.py'), '# Implements: docs/specs/183-selector-safety/ (F15)\n\nX = 1\n');
  const feature = makeFeature(root, '# Spec 192\n\nNo prose citation of any sibling here.\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'feature work');

  const result = run(root, feature);

  assert.deepEqual(result.merged_siblings.map((s) => s.spec_id), ['183']);
  assert.ok(result.merged_siblings[0].link_kinds.join(' ').includes('implements-header'));
});

test('CLI json is parseable and --fail-on-defect exits 1', () => {
  const root = makeRepo();
  const feature = makeFeature(root, '# Spec 192\n\nDepends on spec 187.\n');
  const proc = spawnSync(
    process.execPath,
    [SCRIPT, '--repo-root', root, '--feature-dir', feature, '--format', 'json', '--fail-on-defect'],
    { encoding: 'utf8' },
  );

  assert.equal(proc.status, 1, 'a mechanical defect must fail CI under --fail-on-defect');
  assert.equal(JSON.parse(proc.stdout).counts.defects, 1);
});

test('a clean feature exits 0 even with --fail-on-defect', () => {
  // Positive control: the failing test above must fail for the defect, not by construction.
  const root = makeRepo();
  const feature = makeFeature(root, '# Spec 192\n\nBuilds on spec 183 without contracts.\n');
  const proc = spawnSync(
    process.execPath,
    [SCRIPT, '--repo-root', root, '--feature-dir', feature, '--fail-on-defect'],
    { encoding: 'utf8' },
  );

  assert.equal(proc.status, 0);
  assert.equal(JSON.parse(proc.stdout).counts.merged_siblings, 1);
});

test('missing git or a bad base ref fails open', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coherence-plain-'));
  const feature = path.join(root, 'docs', 'specs', '192-intent-mining');
  fs.mkdirSync(feature, { recursive: true });
  fs.writeFileSync(path.join(feature, 'spec.md'), '# Spec 192\n\nSee spec 183.\n');

  const result = run(root, feature);

  assert.deepEqual(result.merged_siblings, []);
  assert.deepEqual(result.defects.map((d) => d.kind), ['CITED_BUT_ABSENT']);
});
