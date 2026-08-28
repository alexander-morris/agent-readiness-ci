# Agent-readiness CI

Runs an agent-readiness audit on **every pull request**, posts a sticky comment
saying what to change, and can open **a PR into the PR** with the fixes that are
mechanically derivable.

Two keyless public scanners, triangulated:

| scanner | measures | output |
|---|---|---|
| [ora.ai](https://ora.ai) | can an agent actually *succeed* here | 0–100 score, A–F grade |
| [isitagentready.com](https://isitagentready.com) | are the *standards* published | Level 0–5 across 22 checks |

They disagree on purpose. A deep, narrow agent surface can score 5/5 on one and
poorly on the other — **the disagreement is the finding**, so the comment shows
both and never averages them.

## Install

Copy `scripts/` and `.github/workflows/` into the repo, then set one variable:

```bash
gh variable set AGENT_READINESS_URL --body "https://yourdomain.com"
```

Optional:

```bash
gh variable set AGENT_READINESS_MIN_SCORE   --body "70"      # fail the check below this ora score
gh variable set AGENT_READINESS_PUBLIC_DIR  --body "public"  # where autofix writes static files
```

**Required for the autofix job only.** GitHub blocks Actions from opening pull
requests by default — without this, the job commits and pushes fine and then
fails on `gh pr create` with *"GitHub Actions is not permitted to create or
approve pull requests"*:

```bash
gh api -X PUT repos/OWNER/REPO/actions/permissions/workflow \
  -f default_workflow_permissions=write -F can_approve_pull_request_reviews=true
```

(Settings → Actions → General → *Allow GitHub Actions to create and approve pull
requests*. Some orgs enforce this at the org level, in which case an owner has to
flip it there.) The audit and comment workflows do **not** need it.

## What runs on a PR

1. **`agent-readiness.yml`** (`pull_request`) resolves the URL to audit —
   workflow input → **preview deployment for the PR's head SHA** (waits up to
   5 min; works with Vercel, Netlify, Cloudflare Pages via the Deployments API)
   → `AGENT_READINESS_URL`. Runs the audit, uploads the report. Needs no secrets
   and no write permission, so it is safe on fork PRs.
2. **`agent-readiness-comment.yml`** (`workflow_run`) posts or updates one
   sticky comment. It holds write permission but **never checks out PR code** —
   the standard safe pattern for commenting on forks.

The comment leads with what *this PR* changed, diffed against
`.agent-readiness-baseline.json`, then lists failing checks with ora's specific
fix text.

### Failing the build

The check fails when a required check **regressed** relative to the baseline, or
when the ora score drops below `AGENT_READINESS_MIN_SCORE`. Pre-existing
failures are reported but do not fail the build — otherwise the check is red
from day one and everyone learns to ignore it.

Create the baseline once from `main`:

```bash
node scripts/agent-readiness-audit.mjs --url https://yourdomain.com --out audit
cp audit/result.json .agent-readiness-baseline.json
git add .agent-readiness-baseline.json && git commit -m "chore: agent-readiness baseline"
```

## A PR into the PR

Label a PR **`agent-readiness:fix`** or comment **`/agent-fix`**. The autofix job
generates what can be derived with certainty and opens a PR whose *base is the
PR's own branch* — review it, merge it into the feature branch.

It is deliberately conservative. It writes only files that **do not already
exist**, and never touches application code, HTML, or existing config:

- `/.well-known/ard.json` — byte-identical alias of the `ai-catalog.json` the
  site already serves, at the canonical ARD v0.91 path
- `robots.txt` with a Content Signals policy — only when none is served at all
- `llms.txt` and `AGENTS.md` scaffolds, with `TODO`s left in on purpose

Everything else — `sameAs` JSON-LD, API versioning, pagination, publishing an
SDK you already document — is listed in the PR body as **"still needs a human"**,
because getting those wrong automatically is worse than not doing them.

**Forks:** autofix cannot open a PR into a fork branch (`GITHUB_TOKEN` has no
write access there). The job says so in a comment instead of failing quietly.
Run the generator locally in that case.

**Note:** because `/agent-fix` is an `issue_comment` trigger, GitHub always runs
the copy of the workflow on your **default branch** — edits to it on a feature
branch have no effect until merged.

## Rate limits

ora.ai allows **30 fresh scans/day/IP**; cached reads are free and always tried
first. On a busy repo you may hit it — the audit degrades to isitagentready and
says so in the comment rather than reporting a partial result as complete.

## Run it locally

```bash
node scripts/agent-readiness-audit.mjs --url https://yourdomain.com --out audit \
  --baseline .agent-readiness-baseline.json --min-score 70
node scripts/agent-readiness-fix.mjs   --url https://yourdomain.com --public public
```

`--no-scan` uses only ora's cache and never spends quota.
