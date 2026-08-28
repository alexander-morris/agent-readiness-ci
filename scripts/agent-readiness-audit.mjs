#!/usr/bin/env node
/**
 * Agent-readiness audit: ora.ai + isitagentready.com against one public URL.
 *
 * Both services are keyless for the reads used here. ora.ai rate-limits fresh
 * scans to 30/day/IP, so we always try the cache first and only scan on a miss.
 *
 * Usage:
 *   node agent-readiness-audit.mjs --url https://example.com [--out audit] \
 *        [--baseline .agent-readiness-baseline.json] [--min-score 70] [--no-scan]
 *
 * Exit codes: 0 pass · 1 fail (below threshold or new regressions) · 2 audit error
 */

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((a, i, arr) => {
    if (!a.startsWith('--')) return [];
    const k = a.slice(2);
    const v = arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true;
    return [[k, v]];
  })
);

const URL_TARGET = args.url;
const OUT_DIR = args.out || 'audit';
const BASELINE = args.baseline || null;
const MIN_SCORE = args['min-score'] ? Number(args['min-score']) : null;
const ALLOW_SCAN = !args['no-scan'];

if (!URL_TARGET) {
  console.error('error: --url is required');
  process.exit(2);
}

const host = new URL(URL_TARGET).host;
const timeout = (ms) => new Promise((r) => setTimeout(r, ms));

async function jfetch(url, init = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(90_000) });
      const text = await res.text();
      return { status: res.status, text, json: safeJson(text) };
    } catch (e) {
      lastErr = e;
      await timeout(2000 * (i + 1));
    }
  }
  throw lastErr;
}

function safeJson(t) { try { return JSON.parse(t); } catch { return null; } }

/* ---------------------------------------------------------------- ora.ai */

async function ora() {
  let r = await jfetch(`https://ora.ai/api/score/${encodeURIComponent(host)}`);
  let data = r.json;

  const isMiss = !data || data.error === 'DOMAIN_NOT_SCANNED' || data.code === 'DOMAIN_NOT_SCANNED' || !data.layers;

  if (isMiss && ALLOW_SCAN) {
    console.error(`[ora] cache miss for ${host} — requesting fresh scan`);
    const scan = await jfetch('https://ora.ai/api/scan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: URL_TARGET }),
    });
    if (scan.status === 429) {
      return { unavailable: `ora.ai daily scan limit reached (30/day/IP): ${scan.json?.error || ''}`.trim() };
    }
    for (let i = 0; i < 30; i++) {
      await timeout(5000);
      r = await jfetch(`https://ora.ai/api/score/${encodeURIComponent(host)}`);
      data = r.json;
      if (data?.analysisStatus === 'complete') break;
    }
  } else if (isMiss) {
    return { unavailable: 'ora.ai has no cached score and --no-scan was set' };
  }

  if (!data?.layers) return { unavailable: 'ora.ai returned no layer data' };

  const checks = [];
  for (const layer of data.layers) {
    for (const c of layer.checks || []) {
      checks.push({
        source: 'ora',
        layer: layer.name,
        id: c.id,
        name: c.name,
        status: c.status,
        score: c.score,
        maxScore: c.maxScore,
        bonus: !!c.bonus,
        details: c.details || '',
        recommendation: c.recommendation || '',
      });
    }
  }

  return {
    score: data.score,
    maxScore: data.maxScore,
    grade: data.grade,
    message: data.ctaMessage,
    scannedAt: data.scannedAt,
    layers: data.layers.map((l) => ({
      name: l.name,
      score: (l.checks || []).reduce((a, c) => a + (c.score || 0), 0),
      max: (l.checks || []).reduce((a, c) => a + (c.maxScore || 0), 0),
    })),
    checks,
  };
}

/* -------------------------------------------------- isitagentready.com */

async function iar() {
  const r = await jfetch('https://isitagentready.com/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'scan_site', arguments: { url: URL_TARGET } },
    }),
  });

  // Response is SSE-framed; the JSON-RPC envelope rides on data: lines.
  const payload = r.text
    .split('\n')
    .filter((l) => l.startsWith('data: ') || l.trim().startsWith('{'))
    .map((l) => safeJson(l.replace(/^data: /, '')))
    .find((o) => o && (o.result || o.error));

  const md = payload?.result?.content?.map((c) => c.text).join('\n') || '';
  if (!md) return { unavailable: 'isitagentready returned no scan content' };

  const level = md.match(/\*\*Level (\d)\/(\d)[^*]*\*\*/);
  const checks = [];
  let category = '';
  for (const line of md.split('\n')) {
    const cat = line.match(/^##\s+(.+?)\s*\(/);
    if (cat) { category = cat[1]; continue; }
    const m = line.match(/^-\s+(PASS|FAIL|WARN)\s+(\w+):\s*(.*)$/);
    if (m) {
      checks.push({
        source: 'iar',
        layer: category,
        id: m[2],
        name: m[2],
        status: m[1] === 'PASS' ? 'pass' : m[1] === 'WARN' ? 'warning' : 'fail',
        details: m[3].replace(/\s*\(.*\)\s*$/, '').trim(),
        recommendation: '',
        bonus: false,
      });
    }
  }
  return {
    level: level ? Number(level[1]) : null,
    maxLevel: level ? Number(level[2]) : 5,
    label: (md.match(/\*\*Level \d\/\d\s*--\s*(.+?)\*\*/) || [])[1] || '',
    checks,
    markdown: md,
  };
}

/* ------------------------------------------------------------ reporting */

const fail = (c) => c.status === 'fail';
const warn = (c) => c.status === 'warning';

function renderComment(o, i, base, target) {
  const L = [];
  L.push('<!-- agent-readiness-audit -->');
  L.push('## 🤖 Agent readiness');
  L.push('');
  L.push(`Audited **${target}** · ${new Date().toISOString()}`);
  L.push('');

  const oraCell = o.unavailable ? `⚠️ ${o.unavailable}` : `**${o.score}/${o.maxScore}** (${o.grade})`;
  const iarCell = i.unavailable ? `⚠️ ${i.unavailable}` : `**Level ${i.level}/${i.maxLevel}** — ${i.label}`;
  L.push('| scanner | result | measures |');
  L.push('|---|---|---|');
  L.push(`| [ora.ai](https://ora.ai) | ${oraCell} | can an agent *succeed* here |`);
  L.push(`| [isitagentready](https://isitagentready.com) | ${iarCell} | are the *standards* published |`);
  L.push('');

  // Regressions vs baseline — the part that says "what this PR changed".
  if (base) {
    const prev = new Map(base.checks.map((c) => [`${c.source}:${c.id}`, c.status]));
    const now = [...(o.checks || []), ...(i.checks || [])];
    const regressed = now.filter((c) => (fail(c) || warn(c)) && prev.get(`${c.source}:${c.id}`) === 'pass');
    const fixed = now.filter((c) => c.status === 'pass' && ['fail', 'warning'].includes(prev.get(`${c.source}:${c.id}`)));

    if (regressed.length) {
      L.push(`### ❌ ${regressed.length} check${regressed.length > 1 ? 's' : ''} regressed in this PR`);
      L.push('');
      for (const c of regressed) L.push(`- **${c.name}** (${c.layer}) — ${c.details || 'now failing'}`);
      L.push('');
    }
    if (fixed.length) {
      L.push(`### ✅ ${fixed.length} check${fixed.length > 1 ? 's' : ''} fixed in this PR`);
      L.push('');
      for (const c of fixed) L.push(`- **${c.name}** — ${c.details || 'now passing'}`);
      L.push('');
    }
    if (!regressed.length && !fixed.length) {
      L.push('_No change to agent-readiness checks in this PR._');
      L.push('');
    }
  }

  const all = [...(o.checks || []), ...(i.checks || [])];
  const blocking = all.filter((c) => fail(c) && !c.bonus);
  const bonus = all.filter((c) => fail(c) && c.bonus);
  const warns = all.filter(warn);

  const section = (title, items, open) => {
    if (!items.length) return;
    L.push(`<details${open ? ' open' : ''}><summary><strong>${title} (${items.length})</strong></summary>`);
    L.push('');
    for (const c of items) {
      L.push(`- **${c.name}** — \`${c.layer}\``);
      if (c.details) L.push(`  - ${c.details}`);
      if (c.recommendation) L.push(`  - 👉 *${c.recommendation}*`);
    }
    L.push('');
    L.push('</details>');
    L.push('');
  };

  section('Required checks failing', blocking, true);
  section('Warnings', warns, false);
  section('Bonus checks not earned', bonus, false);

  if (!blocking.length && !warns.length) {
    L.push('🎉 No required checks failing.');
    L.push('');
  }

  L.push('---');
  L.push('<sub>Keyless public scans. ora.ai allows 30 fresh scans/day/IP — cached reads are free. ' +
         'A low isitagentready level means thin *standards breadth*, not a bad agent surface; read the per-check detail.</sub>');
  return L.join('\n');
}

/* ------------------------------------------------------------------ main */

const [o, i] = await Promise.all([
  ora().catch((e) => ({ unavailable: `ora.ai error: ${e.message}` })),
  iar().catch((e) => ({ unavailable: `isitagentready error: ${e.message}` })),
]);

const fs = await import('node:fs');
fs.mkdirSync(OUT_DIR, { recursive: true });

let base = null;
if (BASELINE && fs.existsSync(BASELINE)) base = safeJson(fs.readFileSync(BASELINE, 'utf8'));

const comment = renderComment(o, i, base, URL_TARGET);
fs.writeFileSync(`${OUT_DIR}/comment.md`, comment);

const snapshot = {
  url: URL_TARGET,
  auditedAt: new Date().toISOString(),
  ora: { score: o.score ?? null, grade: o.grade ?? null, unavailable: o.unavailable ?? null },
  iar: { level: i.level ?? null, unavailable: i.unavailable ?? null },
  checks: [...(o.checks || []), ...(i.checks || [])]
    .map(({ source, id, status }) => ({ source, id, status })),
};
fs.writeFileSync(`${OUT_DIR}/result.json`, JSON.stringify(snapshot, null, 2));

console.log(comment);

// ---- gate
let code = 0;
const reasons = [];

if (o.unavailable && i.unavailable) {
  reasons.push('both scanners unavailable');
  code = 2;
}
if (MIN_SCORE !== null && typeof o.score === 'number' && o.score < MIN_SCORE) {
  reasons.push(`ora score ${o.score} below --min-score ${MIN_SCORE}`);
  code = 1;
}
if (base) {
  const prev = new Map(base.checks.map((c) => [`${c.source}:${c.id}`, c.status]));
  const regressed = [...(o.checks || []), ...(i.checks || [])]
    .filter((c) => c.status === 'fail' && !c.bonus && prev.get(`${c.source}:${c.id}`) === 'pass');
  if (regressed.length) {
    reasons.push(`${regressed.length} required check(s) regressed: ${regressed.map((c) => c.id).join(', ')}`);
    code = 1;
  }
}

fs.writeFileSync(`${OUT_DIR}/status.txt`, code === 0 ? 'pass' : reasons.join('; '));
if (reasons.length) console.error(`\n[gate] ${reasons.join('; ')}`);
process.exit(code);
