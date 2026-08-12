#!/usr/bin/env node
'use strict';

/**
 * Deterministic half of the cross-spec coherence check.
 *
 * Enumerates the MERGED sibling specs a feature has a *declared* link to, and
 * reports the two mechanical defects that need no judgment at all:
 *
 *   - CITED_BUT_ABSENT    the feature cites a spec number that has no directory
 *   - DELTA_WITHOUT_BASE  a contract declares itself a delta over a spec whose
 *                         declaring contract cannot be found
 *
 * It also collects the raw material for the judgment pass that runs after it:
 * for every merged sibling, the paragraphs whose wording promises a CLOSED world
 * (allowlist, taxonomy, exhaustive, ...), and for the feature under review, the
 * paragraphs that promise an UNBOUNDED one (page-derived, mined, ...).
 *
 * Pairing those two lists is a semantic call and is deliberately NOT made here.
 * This script never decides whether an invariant still holds; it only puts the
 * two halves of the question on the same page so a reviewer -- human or agent --
 * answers it against evidence instead of memory.
 *
 * Zero dependencies (node: builtins only), read-only, fail-open by default.
 * Exits non-zero only under --fail-on-defect, which is how CI should invoke it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');

// A spec is identified by its three-digit number. Both a bare citation
// ("spec 183", "spec-183") and a path citation ("docs/specs/183-foo/") count.
const SPEC_PATH_RE = /specs?\/(\d{3})-[a-z0-9][a-z0-9-]*/gi;
const SPEC_WORD_RE = /\bspec[\s-]?(\d{3})\b/gi;
const IMPLEMENTS_RE = /#\s*Implements:\s*\S*?specs?\/(\d{3})-/gi;

// Fenced blocks (``` or ~~~) and inline code spans (any run of backticks). Fences
// are matched first so a stray backtick inside one cannot start a span.
const CODE_RE = new RegExp(
  '^[ \\t]*(?<f>```+|~~~+)[^\\n]*\\n[\\s\\S]*?^[ \\t]*\\k<f>[^\\n]*$' + // fenced block
  '|(?<t>`+)(?:(?!\\k<t>)[\\s\\S])*?\\k<t>',                            // inline span
  'gm',
);

// "delta over the spec-026 surface", "spec 098 delta", "Delta over spec 184"
const DELTA_RE = /delta[^.\n]{0,60}?spec[\s-]?(\d{3})|spec[\s-]?(\d{3})[^.\n]{0,20}?delta/gi;

// Wording that promises a closed world. A sibling invariant phrased this way is
// the high-yield shape: it breaks silently when a later feature opens the set.
const CLOSURE_VOCAB = [
  'closed set', 'closed per-', 'closed', 'fixed set', 'enumerated', 'exhaustive',
  'allowlist', 'allow-list', 'whitelist', 'taxonomy', 'finite', 'canonical list',
  'code-declared', 'must be one of', 'one of the following', 'predefined',
];

// Wording that promises an unbounded one. The feature side of the same question.
const UNBOUNDING_VOCAB = [
  'page-derived', 'page derived', 'data-driven', 'data driven', 'operator-editable',
  'operator editable', 'mined', 'unbounded', 'open-ended', 'arbitrary',
  'discovered at runtime', 'runtime-derived', 'inferred', 'user-supplied',
  'dynamically', 'dynamic', 'extensible at runtime',
];

// Sections whose requirements are load-bearing. A sibling's whole spec.md is too
// much to hand a reviewer; its promises are what matter.
const INVARIANT_MARKERS = ['blocking', 'central', 'the fence', 'must', 'invariant', 'safety'];

/** Run git read-only. Returns '' on any failure -- fail-open by design. */
function runGit(repoRoot, ...args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 20000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
}

/** Truncate by code point, so a surrogate pair is never split in half. */
function sliceChars(text, limit) {
  return Array.from(text).slice(0, limit).join('');
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Return [prose, code] -- the same text twice, with the other half blanked out.
 *
 * Blanking rather than deleting keeps every offset intact, so line numbers stay
 * honest in both halves.
 *
 * Why this split exists: a spec number inside a code span is usually an
 * ILLUSTRATIVE token, not a dependency. Spec 063's FR-003 quotes
 * `# Encodes: ... | spec 018 FR-001` as a sample citation *format*; reading that
 * as a real dependency on spec 018 is a false positive.
 *
 * But the fix is not to drop code-span citations outright. Plenty of genuine
 * references are written as `docs/specs/183-foo/spec.md`, in backticks, precisely
 * because they are paths. Dropping those would trade a false positive for a false
 * NEGATIVE -- much worse here, since the whole job of this tool is not missing
 * things. So both halves are kept and the caller decides what each is worth.
 */
function splitProseAndCode(text) {
  // split('') yields UTF-16 CODE UNITS, which is what RegExp match.index counts.
  // Array.from() would yield code POINTS -- one element per astral character
  // instead of two -- so every index after the first emoji in a spec would drift
  // and blank the wrong region. Spec prose contains emoji routinely (🔴 blockers,
  // ✅ ticks), so this is load-bearing, not pedantry. Surrogate pairs survive the
  // round trip because both halves are kept in order.
  const prose = text.split('');
  const code = new Array(text.length).fill(' ');
  CODE_RE.lastIndex = 0;
  let match;
  while ((match = CODE_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    for (let i = start; i < end; i += 1) {
      code[i] = text[i];
      prose[i] = text[i] === '\n' ? '\n' : ' ';
    }
    if (match[0].length === 0) CODE_RE.lastIndex += 1; // guard against zero-width loops
  }
  return [prose.join(''), code.join('')];
}

function citedSpecIds(text) {
  const ids = new Set();
  for (const re of [SPEC_PATH_RE, SPEC_WORD_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) ids.add(match[1]);
  }
  return ids;
}

function findSpecDir(specsRoot, specId) {
  let entries;
  try {
    entries = fs.readdirSync(specsRoot);
  } catch {
    return null;
  }
  const matches = entries
    .filter((name) => name.startsWith(`${specId}-`) && isDir(path.join(specsRoot, name)))
    .sort();
  return matches.length ? path.join(specsRoot, matches[0]) : null;
}

/**
 * Merged == the spec directory exists on the base ref, not just locally.
 *
 * This is the honest test for 'MERGED sibling': a spec that only exists in the
 * working tree is a peer under construction, not a promise already made.
 */
function isMerged(repoRoot, baseRef, relPath) {
  return runGit(repoRoot, 'ls-tree', '--name-only', baseRef, relPath).trim().length > 0;
}

function changedFiles(repoRoot, baseRef) {
  let out = runGit(repoRoot, 'diff', '--name-only', `${baseRef}...HEAD`);
  if (!out) out = runGit(repoRoot, 'diff', '--name-only', baseRef);
  return out.split('\n').filter((line) => line.trim().length > 0);
}

/** spec_id -> the changed files carrying its `# Implements:` header. */
function implementsSpecIds(repoRoot, files) {
  const found = new Map();
  for (const rel of files) {
    if (!/\.(py|js|ts|sh)$/.test(rel)) continue;
    const full = path.join(repoRoot, rel);
    if (!isFile(full)) continue;
    // The header is a file-level marker; only the head of the file matters.
    const head = readText(full).split('\n').slice(0, 15).join('\n');
    IMPLEMENTS_RE.lastIndex = 0;
    let match;
    while ((match = IMPLEMENTS_RE.exec(head)) !== null) {
      if (!found.has(match[1])) found.set(match[1], []);
      found.get(match[1]).push(rel);
    }
  }
  return found;
}

/** Contracts in this feature that declare themselves a delta over a sibling. */
function deltaDeclarations(featureDir) {
  const out = [];
  const contracts = path.join(featureDir, 'contracts');
  if (!isDir(contracts)) return out;
  const files = fs
    .readdirSync(contracts)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
  for (const name of files) {
    const full = path.join(contracts, name);
    const text = readText(full);
    DELTA_RE.lastIndex = 0;
    let match;
    while ((match = DELTA_RE.exec(text)) !== null) {
      const specId = match[1] || match[2];
      const lineNo = text.slice(0, match.index).split('\n').length;
      out.push({
        contract: full,
        line: lineNo,
        declares_delta_over: specId,
        // Slice by CODE POINT, not UTF-16 unit: a byte-slice can cut a surrogate
        // pair in half and emit a broken character mid-emoji.
        quote: sliceChars((text.split('\n')[lineNo - 1] || '').trim(), 200),
      });
    }
  }
  return out;
}

/**
 * Split into blank-line-separated blocks, each with its first line number.
 *
 * Scanning by raw line loses any invariant whose wording wraps -- and spec prose
 * wraps constantly. "the role MUST be in the closed per-intent\nallowlist" is one
 * promise, and a line scanner sees two fragments and matches neither properly.
 * A paragraph is the smallest unit that reliably holds a whole clause.
 */
function paragraphs(text) {
  const blocks = [];
  let start = 1;
  let buffer = [];
  const lines = text.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.trim().length > 0) {
      if (buffer.length === 0) start = idx + 1;
      buffer.push(line.trim());
    } else if (buffer.length > 0) {
      blocks.push([start, buffer.join(' ')]);
      buffer = [];
    }
  }
  if (buffer.length > 0) blocks.push([start, buffer.join(' ')]);
  return blocks;
}

/** Paragraphs in `filePath` carrying closure/unbounding wording, with context. */
function vocabHits(filePath, vocab, maxHits) {
  const hits = [];
  for (const [lineNo, block] of paragraphs(readText(filePath))) {
    const low = block.toLowerCase();
    const terms = vocab.filter((word) => low.includes(word));
    if (terms.length === 0) continue;
    hits.push({
      file: filePath,
      line: lineNo,
      terms,
      load_bearing: INVARIANT_MARKERS.some((marker) => low.includes(marker)),
      quote: sliceChars(block, 240),
    });
    if (hits.length >= maxHits) break;
  }
  // Load-bearing lines first -- a MUST clause outranks a passing mention.
  hits.sort((a, b) => (a.load_bearing === b.load_bearing ? a.line - b.line : (a.load_bearing ? -1 : 1)));
  return hits;
}

function collect({ repoRoot, featureDir, specsRoot, baseRef, maxHits, perSibling = 5, loadBearingOnly = false }) {
  const featureText = ['spec.md', 'plan.md', 'tasks.md']
    .map((name) => readText(path.join(featureDir, name)))
    .join('');
  const selfMatch = /^(\d{3})-/.exec(path.basename(featureDir));
  const selfId = selfMatch ? selfMatch[1] : null;

  const siblings = new Map();
  const note = (specId, kind) => {
    if (!siblings.has(specId)) {
      siblings.set(specId, {
        spec_id: specId,
        slug: null,
        path: null,
        merged: false,
        link_kinds: [],
        closure_hits: [],
        closure_hits_total: 0,
      });
    }
    const sib = siblings.get(specId);
    sib.link_kinds.push(kind);
    return sib;
  };

  // Two tiers of citation. A number in running prose is a claimed dependency; a
  // number that appears ONLY inside a code span or fence is an illustrative token
  // until something else corroborates it. The tiers differ in what they may
  // escalate to, never in whether they are reported.
  const [proseText, codeText] = splitProseAndCode(featureText);
  const proseIds = citedSpecIds(proseText);
  const codeOnlyIds = new Set([...citedSpecIds(codeText)].filter((id) => !proseIds.has(id)));

  for (const specId of [...proseIds].sort()) {
    if (specId !== selfId) note(specId, 'cited-in-prose');
  }
  for (const specId of [...codeOnlyIds].sort()) {
    if (specId !== selfId) note(specId, 'cited-in-example');
  }

  for (const [specId, files] of implementsSpecIds(repoRoot, changedFiles(repoRoot, baseRef))) {
    if (specId !== selfId) note(specId, `implements-header (${files.length} changed file(s))`);
  }

  const deltas = deltaDeclarations(featureDir);
  for (const delta of deltas) {
    if (delta.declares_delta_over !== selfId) note(delta.declares_delta_over, 'delta-contract');
  }

  const defects = [];
  const observations = [];

  for (const [specId, sib] of siblings) {
    const specDir = findSpecDir(specsRoot, specId);
    if (specDir === null) {
      const kinds = [...new Set(sib.link_kinds)].sort();
      // Cited ONLY from inside a code span or fence, and the directory does not
      // exist: almost always a sample citation format or a command in a snippet.
      // Reported, never gated on -- a CI job that reds on someone's example
      // string teaches people to stop writing examples.
      if (kinds.length === 1 && kinds[0] === 'cited-in-example') {
        observations.push({
          kind: 'ILLUSTRATIVE_CITATION',
          spec_id: specId,
          detail:
            `spec ${specId} appears only inside a code span or fence and has no ` +
            `directory under ${specsRoot}. Reads as an example, not a dependency; ` +
            `if it is a real one, cite it in prose so it is gated.`,
        });
        continue;
      }
      defects.push({
        kind: 'CITED_BUT_ABSENT',
        spec_id: specId,
        detail:
          `spec ${specId} is cited by this feature ` +
          `(${kinds.join(', ')}) but no directory ` +
          `${specsRoot}/${specId}-* exists`,
      });
      continue;
    }
    sib.slug = path.basename(specDir);
    sib.path = specDir;
    sib.merged = isMerged(repoRoot, baseRef, path.relative(repoRoot, specDir));
    const specMd = path.join(specDir, 'spec.md');
    if (sib.merged && isFile(specMd)) {
      let hits = vocabHits(specMd, CLOSURE_VOCAB, maxHits);
      if (loadBearingOnly) hits = hits.filter((h) => h.load_bearing);
      // Trim per sibling, not merely per document. A mature spec says "closed" or
      // "allowlist" dozens of times in passing; handing a reviewer all of them
      // buries the two or three promises that are actually load-bearing -- the
      // noise failure that plausibly sank the earlier community attempts at
      // cross-spec analysis. Load-bearing lines already sort first, so the head is
      // the signal. The suppressed count is always reported, so this narrows
      // without hiding.
      sib.closure_hits_total = hits.length;
      sib.closure_hits = hits.slice(0, perSibling);
    }
  }

  // A delta contract with no locatable declaring contract asserts a shape nobody
  // owns -- the mechanical half of "which document is authoritative".
  for (const delta of deltas) {
    const baseId = delta.declares_delta_over;
    const baseDir = findSpecDir(specsRoot, baseId);
    if (baseDir === null) continue; // already reported as CITED_BUT_ABSENT
    const baseContracts = path.join(baseDir, 'contracts');
    const hasContract =
      isDir(baseContracts) && fs.readdirSync(baseContracts).some((n) => /\.ya?ml$/.test(n));
    if (!hasContract) {
      defects.push({
        kind: 'DELTA_WITHOUT_BASE',
        spec_id: baseId,
        detail:
          `${delta.contract}:${delta.line} declares a delta over spec ${baseId}, ` +
          `but ${baseContracts} holds no contract to be a delta of`,
        quote: delta.quote,
      });
    }
  }

  const unbounding = [];
  for (const name of ['spec.md', 'plan.md']) {
    const full = path.join(featureDir, name);
    if (isFile(full)) unbounding.push(...vocabHits(full, UNBOUNDING_VOCAB, maxHits));
  }

  const asDict = (sib) => ({
    spec_id: sib.spec_id,
    slug: sib.slug,
    path: sib.path,
    merged: sib.merged,
    link_kinds: [...new Set(sib.link_kinds)].sort(),
    closure_hits: sib.closure_hits,
    closure_hits_total: sib.closure_hits_total,
    closure_hits_suppressed: Math.max(0, sib.closure_hits_total - sib.closure_hits.length),
  });

  const all = [...siblings.values()];
  const merged = all.filter((s) => s.merged).map(asDict).sort((a, b) => a.spec_id.localeCompare(b.spec_id));
  const unmerged = all
    .filter((s) => s.path && !s.merged)
    .map(asDict)
    .sort((a, b) => a.spec_id.localeCompare(b.spec_id));

  return {
    feature: { id: selfId, path: featureDir },
    base_ref: baseRef,
    merged_siblings: merged,
    unmerged_siblings: unmerged,
    delta_declarations: deltas,
    feature_unbounding_hits: unbounding,
    defects,
    observations,
    counts: {
      merged_siblings: merged.length,
      unmerged_siblings: unmerged.length,
      defects: defects.length,
      observations: observations.length,
      closure_lines: merged.reduce((acc, s) => acc + s.closure_hits.length, 0),
      unbounding_lines: unbounding.length,
    },
  };
}

function renderMarkdown(result) {
  const lines = [];
  const c = result.counts;
  lines.push(
    `Feature ${result.feature.id} vs ${c.merged_siblings} merged sibling(s) ` +
    `(base ${result.base_ref}). ${c.defects} mechanical defect(s); ` +
    `${c.closure_lines} closure line(s) vs ${c.unbounding_lines} unbounding line(s).`,
  );

  if (result.defects.length) {
    lines.push('\n### Mechanical defects (no judgment required)\n');
    for (const d of result.defects) {
      lines.push(`- **${d.kind}** spec ${d.spec_id} — ${d.detail}`);
    }
  }

  if (result.observations && result.observations.length) {
    lines.push('\n### Observations (reported, never gated)\n');
    for (const o of result.observations) {
      lines.push(`- **${o.kind}** spec ${o.spec_id} — ${o.detail}`);
    }
  }

  if (result.merged_siblings.length) {
    lines.push('\n### Merged siblings and their closed-world promises\n');
    for (const sib of result.merged_siblings) {
      lines.push(`- **spec ${sib.spec_id}** (\`${sib.slug}\`) via ${sib.link_kinds.join(', ')}`);
      for (const hit of sib.closure_hits) {
        const flag = hit.load_bearing ? ' **[load-bearing]**' : '';
        lines.push(`    - \`${hit.file}:${hit.line}\`${flag} [${hit.terms.join(', ')}] — ${hit.quote}`);
      }
      const suppressed = sib.closure_hits_suppressed || 0;
      if (suppressed) lines.push(`    - _+${suppressed} further closure line(s) not shown_`);
      if (!sib.closure_hits.length) lines.push('    - _no closed-world wording found_');
    }
  }

  if (result.feature_unbounding_hits.length) {
    lines.push("\n### This feature's unbounding language\n");
    for (const hit of result.feature_unbounding_hits) {
      lines.push(`- \`${hit.file}:${hit.line}\` [${hit.terms.join(', ')}] — ${hit.quote}`);
    }
  }

  if (result.unmerged_siblings.length) {
    const ids = result.unmerged_siblings.map((s) => s.spec_id).join(', ');
    lines.push(`\n_Cited but not yet on ${result.base_ref} (peers, not promises): ${ids}_`);
  }

  return lines.join('\n');
}

function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        'feature-dir': { type: 'string' },
        'specs-root': { type: 'string', default: 'docs/specs' },
        'base-ref': { type: 'string', default: 'origin/main' },
        'repo-root': { type: 'string', default: '.' },
        'max-hits': { type: 'string', default: '25' },
        'max-hits-per-sibling': { type: 'string', default: '5' },
        'load-bearing-only': { type: 'boolean', default: false },
        format: { type: 'string', default: 'json' },
        'fail-on-defect': { type: 'boolean', default: false },
      },
      allowPositionals: false,
    }));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }

  if (!values['feature-dir']) {
    process.stderr.write('--feature-dir is required\n');
    return 2;
  }
  if (!['json', 'markdown'].includes(values.format)) {
    process.stderr.write(`--format must be json or markdown, got ${values.format}\n`);
    return 2;
  }

  const repoRoot = path.resolve(values['repo-root']);
  const featureDir = path.resolve(repoRoot, values['feature-dir']);
  const specsRoot = path.resolve(repoRoot, values['specs-root']);

  if (!isDir(featureDir)) {
    process.stderr.write(`feature dir not found: ${featureDir}\n`);
    return 2;
  }

  const result = collect({
    repoRoot,
    featureDir,
    specsRoot,
    baseRef: values['base-ref'],
    maxHits: Number.parseInt(values['max-hits'], 10),
    perSibling: Number.parseInt(values['max-hits-per-sibling'], 10),
    loadBearingOnly: values['load-bearing-only'],
  });

  process.stdout.write(
    values.format === 'json' ? `${JSON.stringify(result, null, 2)}\n` : `${renderMarkdown(result)}\n`,
  );

  return values['fail-on-defect'] && result.defects.length ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  collect,
  renderMarkdown,
  splitProseAndCode,
  citedSpecIds,
  paragraphs,
  vocabHits,
  deltaDeclarations,
  main,
  CLOSURE_VOCAB,
  UNBOUNDING_VOCAB,
};
