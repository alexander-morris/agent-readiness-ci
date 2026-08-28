#!/usr/bin/env node
/**
 * Generates the mechanically-derivable fixes for failing agent-readiness checks.
 *
 * Deliberately conservative: it only writes static files whose correct content
 * can be derived with certainty from what the site already serves. It never
 * edits application code, never rewrites HTML, and never overwrites a file that
 * already exists. Everything it cannot do safely is reported as a TODO for a human.
 *
 * Usage:
 *   node agent-readiness-fix.mjs --url https://example.com --public public \
 *        [--audit audit/result.json] [--report-dir DIR]
 */

import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((a, i, arr) => {
    if (!a.startsWith('--')) return [];
    const v = arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true;
    return [[a.slice(2), v]];
  })
);

const TARGET = args.url;
const PUBLIC = args.public || 'public';
const AUDIT = args.audit || 'audit/result.json';
const REPORT_DIR = args['report-dir'] || 'audit';
if (!TARGET) { console.error('error: --url required'); process.exit(2); }

const failed = new Set();
if (fs.existsSync(AUDIT)) {
  for (const c of JSON.parse(fs.readFileSync(AUDIT, 'utf8')).checks || []) {
    if (c.status === 'fail' || c.status === 'warning') failed.add(c.id);
  }
}

const applied = [];
const todo = [];

const get = async (p) => {
  try {
    const r = await fetch(new URL(p, TARGET), { signal: AbortSignal.timeout(20000) });
    return { ok: r.ok, status: r.status, text: r.ok ? await r.text() : '' };
  } catch { return { ok: false, status: 0, text: '' }; }
};

const write = (rel, content, why) => {
  const dest = path.join(PUBLIC, rel);
  if (fs.existsSync(dest)) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content);
  applied.push({ file: path.join(PUBLIC, rel), why });
  return true;
};

/* 1. Canonical ARD path — alias the catalog the site already serves. */
if (failed.has('ard-catalog') || true) {
  const canonical = await get('/.well-known/ard.json');
  if (!canonical.ok) {
    const legacy = await get('/.well-known/ai-catalog.json');
    if (legacy.ok) {
      try {
        JSON.parse(legacy.text);
        write('.well-known/ard.json', legacy.text.trimEnd() + '\n',
          'Serve the existing catalog at the canonical ARD v0.91 path. Byte-identical to /.well-known/ai-catalog.json, which stays as a valid alias.');
      } catch { todo.push('/.well-known/ai-catalog.json is not valid JSON — fix it before aliasing to ard.json.'); }
    } else {
      todo.push('No catalog found at /.well-known/ai-catalog.json or /.well-known/ard.json — author one (see https://agenticresourcediscovery.org/).');
    }
  }
}

/* 2. robots.txt Content Signals — only appended when robots.txt is absent. */
const robots = await get('/robots.txt');
if (!robots.ok) {
  write('robots.txt',
`# Content Signals — https://contentsignals.org/
User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

Sitemap: ${new URL('/sitemap.xml', TARGET).href}
`, 'No robots.txt was served. Adds a wildcard policy with Content Signals and a sitemap pointer.');
} else if (!/Content-Signal:/i.test(robots.text)) {
  todo.push('robots.txt exists but declares no `Content-Signal:` line. Add e.g. `Content-Signal: search=yes, ai-input=yes, ai-train=no` — not auto-applied so an existing policy is never overwritten.');
}

/* 3. llms.txt scaffold. */
const llms = await get('/llms.txt');
if (!llms.ok) {
  const host = new URL(TARGET).host;
  write('llms.txt',
`# ${host}

> One sentence on what this service does for an agent.

## When to use this
- TODO: the concrete task an agent should call you for.

## Docs
- [API docs](${new URL('/developers', TARGET).href})
- [OpenAPI](${new URL('/openapi.json', TARGET).href})

## Pricing
- [Pricing](${new URL('/pricing', TARGET).href})
`, 'No llms.txt was served. Scaffold — fill in the TODOs.');
  todo.push('llms.txt was scaffolded with placeholders. Replace the TODO lines before merging.');
}

/* 4. AGENTS.md for the repo itself. */
if (failed.has('agent-platform-configs') && !fs.existsSync('AGENTS.md')) {
  fs.writeFileSync('AGENTS.md',
`# Agent instructions

## What this repo is
TODO: one paragraph.

## Build, run, test
\`\`\`bash
# TODO
\`\`\`

## Conventions
- TODO
`);
  applied.push({ file: 'AGENTS.md', why: 'Scanners found no agent config in the public repo.' });
  todo.push('AGENTS.md was scaffolded with placeholders. Fill it in before merging.');
}

/* Things that genuinely need a human. */
const manual = {
  'json-ld-entity-linking': 'Add `sameAs` to your JSON-LD (GitHub org, social profiles, Wikidata) so agents can disambiguate the brand. Requires editing the page template.',
  'npm-sdk-package': 'No SDK on npm or PyPI. If your docs advertise one, either publish it or drop the claim — a documented package that 404s is worse than none.',
  'rest-sdk-packages': 'Docs mention multi-language SDKs that are not in any registry. Publish or remove the claim.',
  'cli-tool': 'Docs mention a CLI that could not be verified. Publish it or remove the claim.',
  'api-versioning-policy': 'Add path versioning (/v1/) or a version header, and document a deprecation signal (Sunset/Deprecation header).',
  'pagination-shape': 'Define a cursor pagination shape in the OpenAPI response schemas.',
  'json-error-responses': 'Return structured JSON errors with a code, message, and resolution hint.',
  'ard-trust-manifest': 'Add a trustManifest (identity/attestation/signature) to catalog entries.',
  'batch-endpoints': 'Add a batch/bulk endpoint so agents can avoid N round trips.',
  'rate-limit-headers': 'Emit RateLimit-* headers on live responses, not just in the OpenAPI spec.',
  'skills-sh-listed': 'Publish an official SKILL.md and register it on skills.sh.',
  'wikipedia-presence': 'No Wikipedia/Wikidata entity. A Wikidata item with P856 pointing at your domain is the cheapest AI-search citation win.',
  'brand-search-accuracy': 'A clean search for your brand name does not return your domain — you are effectively unindexed.',
  'mcp-server': 'The MCP manifest was found but the handshake did not verify. Confirm /mcp answers initialize — and if it does, this is a scanner artifact, not a bug.',
  'nlweb-ask': 'Optional: implement an NLWeb-conformant POST /ask endpoint.',
};
for (const [id, note] of Object.entries(manual)) if (failed.has(id)) todo.push(note);

/* Report. */
const lines = ['<!-- agent-readiness-fix -->', '## 🔧 Agent-readiness autofix', ''];
if (applied.length) {
  lines.push(`Generated ${applied.length} file${applied.length > 1 ? 's' : ''}:`, '');
  for (const a of applied) lines.push(`- \`${a.file}\` — ${a.why}`);
  lines.push('');
} else {
  lines.push('_Nothing was safe to generate automatically._', '');
}
if (todo.length) {
  lines.push('### Still needs a human', '');
  for (const t of todo) lines.push(`- ${t}`);
  lines.push('');
}
lines.push('<sub>Only files that did not already exist were written. No application code, HTML, or existing config was modified.</sub>');

fs.mkdirSync(REPORT_DIR, { recursive: true });
fs.writeFileSync(path.join(REPORT_DIR, 'fix-report.md'), lines.join('\n'));
fs.writeFileSync(path.join(REPORT_DIR, 'fix-count.txt'), String(applied.length));
console.log(lines.join('\n'));
