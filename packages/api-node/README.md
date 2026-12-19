# @vmp/api-node — experimental VMP API standby on Deno Deploy

> **Recovery status: not a backup.** The primary D1 → Postgres replication pipeline was removed in [#1084](https://github.com/tojemoc/vmp/pull/1084). This package is an experimental cold standby only; do not route failover traffic to it or treat its Postgres database as restorable until the backup-stack architecture in [#435](https://github.com/tojemoc/vmp/issues/435) is decided and a recovery drill passes.

HTTP server that runs the **same** `@vmp/api` Worker handlers with adapter bindings for:

- **D1** → managed **PostgreSQL** via `DATABASE_URL` (Deno Deploy injects per context: local / preview / production)
- **Object storage** → S3-compatible provider through `@vmp/storage` (B2/S3 depending on env), exposed as an R2-like `BUCKET`
- **KV** → `kv_store` Postgres table (rate limits)
- **Cache** → in-memory LRU
- **Durable Objects** → in-memory segment rate limiter

Deploy target: [Deno Deploy](https://docs.deno.com/deploy/) via **linked GitHub repository** (automatic git builds on every push).

## Deploy and CI gates

**A change that does not pass api-node verification is unlikely to deploy successfully to Deno Deploy.**

| Stage | Where | What runs |
| --- | --- | --- |
| Pull request | `ci.yml` → job `api-node` | `npm run verify:api-node` (typecheck, tests, esbuild bundle) |
| Pull request | Deno Deploy (git integration) | Automatic preview build + deploy — **check build status on the PR** |
| Push to `main` | Deno Deploy (git integration) | Automatic production deploy |

`deploy.yml` does **not** deploy api-node. CLI uploads via `deno deploy` from GitHub Actions fail consistently; git-triggered Deno builds are the source of truth.

These gates prove build, typecheck, and unit-test correctness only. Postgres connectivity and route responses require a completed runtime smoke against the deployed URL. Neither result proves database freshness, media availability, or recovery readiness.

Optional manual smoke (`.github/scripts/smoke-api-node-backup.sh`):

- `GET /api/health` — expects `mode: "deno-deploy"` and database `ok: true`
- `GET /api/homepage/content` — expects HTTP 200 (exercises Sentry-wrapped DB queries)

Run locally before opening a PR:

```bash
npm run verify:api-node
```

That gate typechecks, unit-tests, esbuild-bundles `dist/server.js`, and smoke-loads the bundle (expects a clean `DATABASE_URL` boot error — catches ESM/`node:https` require regressions that break Deno Deploy warmup).

Required GitHub configuration: none for Deno Deploy upload (git integration handles deploy). Optional repo variable `API_URL_BACKUP` for manual smoke scripts.

## Contents

- [Architecture](#architecture)
- [Deno Deploy setup](#deno-deploy-setup)
- [CI verify (same as local release)](#ci-verify-same-as-local-release)
- [Local development](#local-development)
- [Recovery posture](#recovery-posture)
- [Legacy replication ingest (inactive)](#legacy-replication-ingest-inactive)
- [Observability gap](#observability-gap)
- [Optional admin write log](#optional-admin-write-log)
- [Legacy VM / Fly.io paths](#legacy-vm--flyio-paths)
- [Related documentation](#related-documentation)

## Architecture

```mermaid
flowchart LR
  GH[GitHub push / PR]
  DD[Deno Deploy]
  PG[(Managed Postgres)]
  S3[(S3 bucket)]
  GH -->|git integration build| DD
  DD --> PG
  DD --> S3
```

The Worker `fetch()` entry in `packages/api/src/index.ts` is invoked unchanged. `packages/api-node` only adds runtime shims.

**Why Postgres, not SQLite:** Deno Deploy cannot load native Node addons (`better-sqlite3` `.node` bindings). The D1 API surface is emulated in `src/bindings/db.ts` with `postgres` (pure JS) and a SQLite→PostgreSQL SQL dialect layer (`src/bindings/sqlDialect.ts`).

## Deno Deploy setup

1. Provision **Prisma Postgres** (or attach external Postgres) in the [Deno Deploy dashboard](https://console.deno.com) and assign it to the app — `DATABASE_URL` is injected automatically per environment.
2. Link the GitHub repository in Deno Deploy (git builds run on every push; PR previews and `main` → production).
3. Set the app directory to `packages/api-node`. Dashboard install/build/runtime options are documented in [`deploy.json`](deploy.json) (lean package-local install via `node scripts/deno-deploy-install.mjs` — do **not** run root `npm ci`; the monorepo lockfile includes optional native platform packages that fail on Linux).
4. Copy Worker secrets into Deno Deploy env vars (see `.env.example`).
5. `GET /api/health` should return `"mode": "deno-deploy"` and `"checks.database": { "ok": true, "backend": "postgres" }`.

## CI verify (same as local release)

From repo root (matches PR CI):

```bash
npm run verify:api-node
```

Deno Deploy’s git integration builds `packages/api-node` (esbuild bundle → `dist/server.js`) on push. Migrations live in `packages/api/migrations/` and are applied at boot.

## Local development

From the repository root:

```bash
cp packages/api-node/.env.example packages/api-node/.env
# Edit DATABASE_URL to a local or tunneled Postgres instance. Set
# FRONTEND_URL=http://localhost:3000 and API_PUBLIC_URL=http://localhost:8787 for
# local generated links, and set JWT_SECRET and TOTP_ENCRYPTION_KEY for auth/2FA.
# The Node entrypoint does not auto-load .env. Shell-quote values containing
# metacharacters so the full URL survives, for example:
# DATABASE_URL='postgresql://user:password@host:5432/db?sslmode=require&channel_binding=require'
set -a && . ./packages/api-node/.env && set +a
npm run dev --workspace=@vmp/api-node
```

Migrations from `packages/api/migrations/` are applied at boot (SQLite DDL translated for Postgres). Set `RUN_MIGRATIONS=0` if the schema is managed elsewhere (e.g. Deno pre-deploy migrations).

## Recovery posture

**Current state: not recovery-ready.** [#1084](https://github.com/tojemoc/vmp/pull/1084) removed the Worker-side replication producer, cron enqueue, admin controls, and `vmp-replication-events` queue binding. The ingest receiver in this package still exists, but nothing in the primary API sends events to it. A fresh Postgres database contains schema plus migration-seeded defaults only — no production users, videos, subscriptions, tenant state, or media metadata baseline.

`/api/health` therefore means “the standby process can reach its dependencies,” not “the backup is fresh.” HTTP 200 only means the process is not `unhealthy`: an object-storage failure can still return 200 with top-level `status: "degraded"` and `checks.s3.ok: false`. Inspect `status` and the individual `checks` rather than treating HTTP success as proof that every dependency is healthy. Before any emergency use, the maintainer must manually verify the deployment URL, schema version, data recency, object-storage access, secrets, and a write-reconciliation plan.

### Primary database recovery today

The usable database recovery mechanism is Cloudflare D1 on the primary API, not api-node:

- [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) is always on for production-subsystem databases and restores to any minute within the plan retention window (30 days on Workers Paid, 7 days on Free). Verify `wrangler d1 info video-subscription-db` reports `version: production` before relying on it.
- Time Travel restores **in place** and cancels in-flight queries. Record the previous bookmark returned by the restore so it can be undone.
- [`wrangler d1 export --remote`](https://developers.cloudflare.com/d1/best-practices/import-export-data/) can produce SQL copies for longer retention or off-platform storage, but a running export blocks other database requests. No automated export schedule exists in this repo.

### Options that require an architecture decision

1. **Retire api-node; use Cloudflare-native recovery.** Rely on D1 Time Travel plus an explicitly designed export/offsite-copy workflow. Smallest operational surface, but no independent non-Cloudflare API control-plane failover.
2. **Keep Deno as a cold standby.** Requires a baseline bootstrap (D1 export → transform/import into Postgres), a repeatable freshness check, a public deployment hostname, smoke coverage, observability wiring, and a rehearsed write-reconciliation runbook. RPO is the baseline cadence plus unreconciled failover writes.
3. **Replace it with a Cloudflare-native standby Worker.** This matches the current owner direction on [#435](https://github.com/tojemoc/vmp/issues/435), but a second Worker sharing the same D1 is not a data backup; cross-account or cross-database recovery still needs a replication/export design.
4. **Treat media backup separately.** bunny.net / Backblaze evaluation remains open in [#435](https://github.com/tojemoc/vmp/issues/435). Database recovery does not recover HLS objects.

Do not restore the removed queue replication as a side effect of documentation or maintenance work; that is an architecture decision.

## Legacy replication ingest (inactive)

`src/sync/replicationIngest.ts` and `POST /api/internal/replication/ingest` remain as inactive receiver code from the removed pipeline. Setting `REPLICATION_INGEST_TOKEN` (or the `REPLICATION_TARGET_TOKEN` fallback) enables the endpoint: a caller with the matching Bearer token can POST accepted events that are written to the database. Leave both token variables unset unless deliberately accepting those writes. There is no primary-side producer or admin control plane, so these variables do not enable synchronization. The receiver can be removed or redesigned after the backup-stack decision.

## Observability gap

`.env.example` lists `POSTHOG_PROJECT_TOKEN` / `POSTHOG_HOST`, but `src/env.ts` and `src/types.ts` do not forward any `POSTHOG_*` values into the Worker env. The shared `@vmp/api` PostHog helpers therefore no-op on api-node even when those variables are set in Deno Deploy, which explains why PostHog has no identifiable backup API logs or metrics. If this runtime survives the architecture decision, wire observability explicitly with a distinct service name such as `vmp-api-backup` and smoke-test log/metric delivery before calling it monitorable.

## Optional admin write log

Mutating SQL can be recorded in `failover_write_log` for audit (`ENABLE_WRITE_LOG`, default on). Inspect via:

- `GET /api/admin/failover/write-log`
- `POST /api/admin/failover/write-log/export`

This is a forensic/reconciliation aid, not a backup. The export contains parameterized PostgreSQL statements with parameters stored in JSON comments; it is not directly executable and cannot reconstruct data written before failover started.

## Legacy VM / Fly.io paths

`Dockerfile` and `fly.toml` remain for historical VM failover but are not the primary deployment path. They assumed on-disk SQLite; use Deno Deploy + Postgres instead.

## Related documentation

| Document | Description |
| --- | --- |
| [Repository README](../../README.md) | Monorepo overview, local setup, documentation map |
| [AGENTS.md](../../AGENTS.md) | Primary Worker API, D1 schema, secrets, queue bindings |
| [DEPLOYMENT.md](../../DEPLOYMENT.md) | CI/CD, env templates, deploy workflow |
| [packages/media-pipeline/README.md](../media-pipeline/README.md) | Media VM pipeline (SVT Encore + orchestrator; separate from api-node) |
