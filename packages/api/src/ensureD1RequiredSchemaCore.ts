/**
 * Idempotent D1 schema the current API Worker requires (no .sql imports — testable under Node).
 */

import { log } from './logger.js';

type D1EnsureDb = Pick<D1Database, 'prepare' | 'exec'>;

export type EnsureD1RequiredSchemaSql = {
  step10Tables: string;
  clubEntitlements: string;
};

const schemaEnsureLogTimes = new Map<string, number>();
const SCHEMA_ENSURE_LOG_THROTTLE_MS = 60 * 60 * 1000;

function errorDetail(err: unknown): string {
  const messages: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current; depth++) {
    if (current instanceof Error && current.message) messages.push(current.message);
    const cause = (current as { cause?: unknown }).cause;
    if (cause === current) break;
    current = cause;
  }
  if (messages.length > 0) return [...new Set(messages)].join(' | cause: ');
  return String(err);
}

function shouldLogSchemaEnsure(key: string): boolean {
  const now = Date.now();
  const lastLoggedAt = schemaEnsureLogTimes.get(key) ?? 0;
  if (now - lastLoggedAt < SCHEMA_ENSURE_LOG_THROTTLE_MS) return false;
  schemaEnsureLogTimes.set(key, now);
  return true;
}

function logSchemaEnsureThrottled(key: string, fields: Parameters<typeof log>[0]): void {
  if (!shouldLogSchemaEnsure(key)) return;
  log(fields);
}

/** Rate-limit repeated copies of each distinct persistent schema failure. */
export function logD1SchemaEnsureFailureOnce(err: unknown): void {
  const detail = errorDetail(err);
  if (!shouldLogSchemaEnsure(`failure:${detail}`)) return;
  console.error('D1 required schema ensure failed:', detail, err);
}

/** Test helper: module state is intentionally per-isolate in production. */
export function resetD1SchemaEnsureLogKeysForTests(): void {
  schemaEnsureLogTimes.clear();
}

async function tableColumnExists(db: D1EnsureDb, table: string, column: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${table}') WHERE name = ?`)
    .bind(column)
    .first<{ n: number }>();
  return Number(row?.n ?? 0) === 1;
}

async function ensureColumn(
  db: D1EnsureDb,
  table: string,
  column: string,
  alterSql: string,
  event: string,
): Promise<void> {
  if (await tableColumnExists(db, table, column)) return;
  log({ service: 'd1', event, level: 'info' });
  try {
    await db.exec(alterSql);
  } catch (err) {
    // Two cron invocations may race the first ALTER on a newly deployed schema.
    if (!(await tableColumnExists(db, table, column))) throw err;
  }
}

function splitSqlStatements(sql: string): string[] {
  // shortcut: bundled ensure SQL has no semicolons inside strings/triggers; add a real splitter if that changes.
  return sql
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean)
    .map((statement) => `${statement};`);
}

function statementSummary(statement: string): string {
  return statement
    .replace(/^\s*--[^\n]*(?:\n|$)/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function isCreateIndex(statement: string): boolean {
  return /^CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+/i.test(statementSummary(statement));
}

async function execIdempotentSql(db: D1EnsureDb, sql: string): Promise<void> {
  for (const statement of splitSqlStatements(sql)) {
    try {
      await db.exec(statement);
    } catch (err) {
      const detail = errorDetail(err);
      if (!isCreateIndex(statement)) {
        throw new Error(
          `D1 schema ensure statement failed (${statementSummary(statement)}): ${detail}`,
        );
      }
      // Indexes are performance objects. A drifted auxiliary table must not
      // prevent the rest of the ensure from applying or produce a cron error
      // every five minutes; surface one diagnostic per isolate instead.
      logSchemaEnsureThrottled(`index:${statementSummary(statement)}:${detail}`, {
        service: 'd1',
        event: 'ensure_schema_index_skipped',
        level: 'warn',
        statement: statementSummary(statement),
        error_message: detail,
      });
    }
  }
}

export async function ensureD1RequiredSchemaCore(
  db: D1EnsureDb,
  sql: EnsureD1RequiredSchemaSql,
): Promise<void> {
  await ensureColumn(
    db,
    'users',
    'deletion_pending',
    'ALTER TABLE users ADD COLUMN deletion_pending INTEGER NOT NULL DEFAULT 0;',
    'ensure_schema_add_deletion_pending',
  );
  await ensureColumn(
    db,
    'magic_link_tokens',
    'otp_hash',
    'ALTER TABLE magic_link_tokens ADD COLUMN otp_hash TEXT;',
    'ensure_schema_add_magic_link_otp_hash',
  );
  await ensureColumn(
    db,
    'videos',
    'raw_source_key',
    'ALTER TABLE videos ADD COLUMN raw_source_key TEXT;',
    'ensure_schema_add_video_raw_source_key',
  );
  await ensureColumn(
    db,
    'videos',
    'pipeline_mode',
    'ALTER TABLE videos ADD COLUMN pipeline_mode TEXT;',
    'ensure_schema_add_video_pipeline_mode',
  );
  await ensureColumn(
    db,
    'videos',
    'encoding_progress',
    'ALTER TABLE videos ADD COLUMN encoding_progress REAL;',
    'ensure_schema_add_video_encoding_progress',
  );
  await ensureColumn(
    db,
    'videos',
    'hls_renditions',
    'ALTER TABLE videos ADD COLUMN hls_renditions TEXT;',
    'ensure_schema_add_video_hls_renditions',
  );

  try {
    await db.exec(
      'CREATE INDEX IF NOT EXISTS idx_magic_link_otp_hash ON magic_link_tokens(otp_hash) WHERE otp_hash IS NOT NULL;',
    );
  } catch (err) {
    // Index is best-effort; column presence is what unblocks OTP email sends.
    logSchemaEnsureThrottled(`index:idx_magic_link_otp_hash:${errorDetail(err)}`, {
      service: 'd1',
      event: 'ensure_schema_otp_hash_index_skipped',
      level: 'warn',
      error_message: errorDetail(err),
    });
  }

  await execIdempotentSql(db, sql.step10Tables);
  await execIdempotentSql(db, sql.clubEntitlements);
}
