import { Database as SQLiteDatabase } from 'bun:sqlite'
import { serializeCsv } from '@sampledb/contract'
import type { Database } from '../../db/client'
import { ValidationError } from '../error-handler'
import { formatExportTimestamp } from '../export/container-export'
import { logInfo } from '../observability'
import { createDownloadTransfer } from '../transfers/transfer-service'
import type { McpConnectionContext } from './types'

export const CURATED_READ_ONLY_VIEWS = [
  'v_containers',
  'v_specimens',
  'v_collections',
  'v_locations',
  'v_studies',
  'v_subjects',
  'v_control_definitions',
  'v_control_batches',
  'v_activity',
] as const

export type CuratedReadOnlyViewName = (typeof CURATED_READ_ONLY_VIEWS)[number]

const ALLOWED_VIEWS_SET = new Set<string>(CURATED_READ_ONLY_VIEWS)
const SAFE_TABLE_VALUED_FUNCTIONS = new Set<string>(['json_each', 'json_tree'])

export const MAX_SQL_LENGTH = 8_000
export const MAX_QUERY_ROWS = 10_000
export const DEFAULT_INLINE_QUERY_ROWS = 50
export const MAX_INLINE_QUERY_ROWS = 200
export const DEFAULT_QUERY_TIMEOUT_MS = 5_000
export const MAX_RELATION_REFERENCES = 8
export const MAX_PAREN_DEPTH = 16
export const MAX_CONCURRENT_QUERIES_GLOBAL = 2
export const MAX_CONCURRENT_QUERIES_PER_USER = 1
const SUBPROCESS_HARD_HEAP_LIMIT_BYTES = 64 * 1024 * 1024
const SUBPROCESS_MAX_OUTPUT_BYTES = 16 * 1024 * 1024

// In-process concurrency semaphore: limits parallel read-only queries globally and per user.
let activeGlobalQueries = 0
const activeQueriesByUser = new Map<number, number>()

function acquireQuerySlot(userId: number): () => void {
  const userActive = activeQueriesByUser.get(userId) ?? 0
  if (userActive >= MAX_CONCURRENT_QUERIES_PER_USER) {
    throw new ValidationError(
      'Another read-only query is already running for your account. Wait for it to finish before starting another.',
    )
  }
  if (activeGlobalQueries >= MAX_CONCURRENT_QUERIES_GLOBAL) {
    throw new ValidationError(
      'Too many concurrent read-only queries are currently running. Please retry shortly.',
    )
  }
  activeGlobalQueries++
  activeQueriesByUser.set(userId, userActive + 1)

  let released = false
  return () => {
    if (released) return
    released = true
    activeGlobalQueries = Math.max(0, activeGlobalQueries - 1)
    const cur = (activeQueriesByUser.get(userId) ?? 1) - 1
    if (cur <= 0) activeQueriesByUser.delete(userId)
    else activeQueriesByUser.set(userId, cur)
  }
}

const ALLOWED_SQL_SYMBOLS = new Set([
  '(',
  ')',
  ',',
  '.',
  '*',
  '+',
  '-',
  '/',
  '%',
  '<',
  '>',
  '=',
  '!',
  '|',
  '&',
  '~',
  ';',
])

const FORBIDDEN_KEYWORDS = new Set([
  'insert',
  'update',
  'delete',
  'drop',
  'alter',
  'create',
  'pragma',
  'attach',
  'detach',
  'vacuum',
  'reindex',
  'begin',
  'commit',
  'rollback',
  'savepoint',
  'release',
  'trigger',
  'explain',
  'analyze',
  'recursive',
  'load_extension',
])

const FORBIDDEN_FUNCTIONS = new Set([
  'randomblob',
  'zeroblob',
  'printf',
  'format',
  'hex',
  'unhex',
  'quote',
  'char',
  'load_extension',
  'sqlite_version',
  'sqlite_source_id',
  'sqlite_compileoption_used',
  'sqlite_compileoption_get',
  'sqlite_offset',
  'fts3_tokenizer',
  'changes',
  'total_changes',
  'last_insert_rowid',
])

/**
 * Static baseline of internal / sensitive / schema-less virtual table names that must never
 * appear as identifiers, even when `validateReadOnlyViewQuery` is called without a live DB.
 * At runtime, `loadForbiddenSchemaObjects` adds every non-curated object from `sqlite_schema`.
 */
const STATIC_FORBIDDEN_IDENTIFIERS = new Set([
  'sqlite_master',
  'sqlite_schema',
  'sqlite_temp_master',
  'sqlite_temp_schema',
  'sqlite_sequence',
  'dbstat',
  'dbpage',
  'sqlite_dbpage',
  'sqlite_dbdata',
  'sqlite_dbptr',
  'sqlite_stmt',
  'bytecode',
  'tables_used',
  'generate_series',
  'wholenumber',
  'carray',
  'completion',
  'fts3',
  'fts4',
  'fts5',
  'rtree',
  'geopoly',
  'load_extension',
  'users',
  'sessions',
  'connected_apps',
  'api_tokens',
  'oauth_clients',
  'oauth_authorization_codes',
  'oauth_refresh_tokens',
  'transfers',
  'mcp_change_plans',
  'error_logs',
  'activity_events',
  'activity_event_targets',
  'settings',
  'schema_migrations',
])

const FROM_TERMINATOR_KEYWORDS = new Set([
  'where',
  'group',
  'having',
  'order',
  'limit',
  'offset',
  'union',
  'intersect',
  'except',
  'window',
  'values',
  'set',
])

interface SqlToken {
  kind: 'word' | 'quoted_ident' | 'string' | 'number' | 'symbol'
  raw: string
  value: string
  lower: string
}

/**
 * Strict SQL tokenizer that rejects:
 * - bind parameter characters (`$`, `:`, `@`, `#`, `?`) outside strings/comments
 *   (closing SQLite TCL-variable lexer desyncs like `$a('x)`),
 * - any non-ASCII character outside strings/comments,
 * - any punctuation outside `ALLOWED_SQL_SYMBOLS`,
 * - unterminated strings, comments, or quoted identifiers.
 */
function tokenizeSql(input: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let i = 0
  const len = input.length

  while (i < len) {
    const ch = input[i]
    const code = ch.charCodeAt(0)

    // Whitespace (ASCII only)
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++
      continue
    }

    // Line comment: -- ...
    if (ch === '-' && input[i + 1] === '-') {
      i += 2
      while (i < len && input[i] !== '\n') i++
      continue
    }

    // Block comment: /* ... */
    if (ch === '/' && input[i + 1] === '*') {
      i += 2
      const end = input.indexOf('*/', i)
      if (end < 0) {
        throw new ValidationError('Unterminated block comment in SQL query.')
      }
      i = end + 2
      continue
    }

    // Single-quoted string literal
    if (ch === "'") {
      let j = i + 1
      let val = ''
      let closed = false
      while (j < len) {
        if (input[j] === "'") {
          if (input[j + 1] === "'") {
            val += "'"
            j += 2
            continue
          }
          closed = true
          j++
          break
        }
        val += input[j]
        j++
      }
      if (!closed) {
        throw new ValidationError('Unterminated string literal in SQL query.')
      }
      tokens.push({ kind: 'string', raw: input.slice(i, j), value: val, lower: val.toLowerCase() })
      i = j
      continue
    }

    // Reject non-ASCII outside string literals and comments
    if (code > 127) {
      throw new ValidationError('Non-ASCII characters are only allowed inside string literals.')
    }

    // Reject bind parameter sigils outside strings/comments (tool never binds parameters;
    // prevents SQLite TCL variable lexer desyncs such as `$a('x)` or `:a('x)`).
    if (ch === '$' || ch === ':' || ch === '@' || ch === '#' || ch === '?') {
      throw new ValidationError(
        `Bind parameter syntax ("${ch}") is not allowed in read-only view queries.`,
      )
    }

    // Double-quoted or backtick identifier
    if (ch === '"' || ch === '`') {
      const quote = ch
      let j = i + 1
      let val = ''
      let closed = false
      while (j < len) {
        if (input[j].charCodeAt(0) > 127) {
          throw new ValidationError('Non-ASCII characters are not allowed in SQL identifiers.')
        }
        if (input[j] === quote) {
          if (input[j + 1] === quote) {
            val += quote
            j += 2
            continue
          }
          closed = true
          j++
          break
        }
        val += input[j]
        j++
      }
      if (!closed) {
        throw new ValidationError('Unterminated quoted identifier in SQL query.')
      }
      tokens.push({
        kind: 'quoted_ident',
        raw: input.slice(i, j),
        value: val,
        lower: val.toLowerCase(),
      })
      i = j
      continue
    }

    // Bracketed identifier: [ident]
    if (ch === '[') {
      const end = input.indexOf(']', i + 1)
      if (end < 0) {
        throw new ValidationError('Unterminated bracketed identifier in SQL query.')
      }
      const val = input.slice(i + 1, end)
      for (let k = 0; k < val.length; k++) {
        if (val.charCodeAt(k) > 127) {
          throw new ValidationError('Non-ASCII characters are not allowed in SQL identifiers.')
        }
      }
      tokens.push({
        kind: 'quoted_ident',
        raw: input.slice(i, end + 1),
        value: val,
        lower: val.toLowerCase(),
      })
      i = end + 1
      continue
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < len && /[0-9._eE+-]/.test(input[j])) {
        if ((input[j] === '+' || input[j] === '-') && input[j - 1] !== 'e' && input[j - 1] !== 'E') {
          break
        }
        j++
      }
      const raw = input.slice(i, j)
      tokens.push({ kind: 'number', raw, value: raw, lower: raw.toLowerCase() })
      i = j
      continue
    }

    // Bare ASCII identifier / keyword (no `$` allowed)
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1
      while (j < len && /[A-Za-z0-9_]/.test(input[j])) j++
      const raw = input.slice(i, j)
      tokens.push({ kind: 'word', raw, value: raw, lower: raw.toLowerCase() })
      i = j
      continue
    }

    // Explicit symbol allowlist
    if (ALLOWED_SQL_SYMBOLS.has(ch)) {
      tokens.push({ kind: 'symbol', raw: ch, value: ch, lower: ch })
      i++
      continue
    }

    throw new ValidationError(`Disallowed character "${ch}" in SQL query.`)
  }

  return tokens
}

function isIdentToken(token: SqlToken | undefined): token is SqlToken {
  return token !== undefined && (token.kind === 'word' || token.kind === 'quoted_ident')
}

interface TopLevelCteSegment {
  name: string
  bodyTokens: SqlToken[]
}

/**
 * Parse a top-level `WITH cte1 AS (...), cte2 AS (...) SELECT ...` header into
 * strictly ordered CTE definitions plus the trailing main query tokens.
 */
function splitTopLevelWithClause(
  tokens: readonly SqlToken[],
  forbiddenRelations: ReadonlySet<string>,
): {
  ctes: TopLevelCteSegment[]
  mainTokens: SqlToken[]
} {
  if (tokens[0]?.kind !== 'word' || tokens[0].lower !== 'with') {
    return { ctes: [], mainTokens: [...tokens] }
  }

  const ctes: TopLevelCteSegment[] = []
  let j = 1

  while (j < tokens.length) {
    const nameTok = tokens[j]
    if (!isIdentToken(nameTok)) {
      throw new ValidationError('Invalid CTE name in WITH clause.')
    }
    const cteName = nameTok.lower
    if (ALLOWED_VIEWS_SET.has(cteName) || forbiddenRelations.has(cteName)) {
      throw new ValidationError(
        `CTE name "${nameTok.value}" conflicts with a database table or view name. Choose a distinct CTE alias.`,
      )
    }
    j++

    // Optional CTE column list: cte(a, b)
    if (tokens[j]?.kind === 'symbol' && tokens[j].value === '(') {
      let depth = 1
      j++
      while (j < tokens.length && depth > 0) {
        if (tokens[j].kind === 'symbol' && tokens[j].value === '(') depth++
        else if (tokens[j].kind === 'symbol' && tokens[j].value === ')') depth--
        j++
      }
      if (depth !== 0) {
        throw new ValidationError('Unbalanced parentheses in CTE column list.')
      }
    }

    if (tokens[j]?.kind !== 'word' || tokens[j].lower !== 'as') {
      throw new ValidationError(`Expected AS after CTE "${nameTok.value}".`)
    }
    j++

    // Optional MATERIALIZED / NOT MATERIALIZED
    if (tokens[j]?.kind === 'word' && tokens[j].lower === 'not') j++
    if (tokens[j]?.kind === 'word' && tokens[j].lower === 'materialized') j++

    if (tokens[j]?.kind !== 'symbol' || tokens[j].value !== '(') {
      throw new ValidationError(`Expected parenthesized SELECT body for CTE "${nameTok.value}".`)
    }

    const bodyStart = j + 1
    let depth = 1
    j++
    while (j < tokens.length && depth > 0) {
      if (tokens[j].kind === 'symbol' && tokens[j].value === '(') depth++
      else if (tokens[j].kind === 'symbol' && tokens[j].value === ')') depth--
      j++
    }
    if (depth !== 0) {
      throw new ValidationError(`Unbalanced parentheses in CTE "${nameTok.value}" body.`)
    }

    const bodyTokens = tokens.slice(bodyStart, j - 1)
    if (bodyTokens[0]?.kind !== 'word' || bodyTokens[0].lower !== 'select') {
      throw new ValidationError(`CTE "${nameTok.value}" body must start with SELECT.`)
    }
    ctes.push({ name: cteName, bodyTokens })

    if (tokens[j]?.kind === 'symbol' && tokens[j].value === ',') {
      j++
      continue
    }
    break
  }

  const mainTokens = tokens.slice(j)
  if (mainTokens[0]?.kind !== 'word' || mainTokens[0].lower !== 'select') {
    throw new ValidationError('WITH clause must be followed by a SELECT statement.')
  }
  return { ctes, mainTokens }
}

/**
 * Validate every relation reference in a single SELECT token segment (with no nested WITH),
 * given the exact set of CTE names already in scope.
 * Continues scanning across JOIN / ON / USING clauses so trailing comma-joins
 * (e.g. `FROM v_studies a JOIN v_containers b ON 1=1, dbstat d`) are always checked and counted.
 */
function validateSelectRelations(
  segmentTokens: readonly SqlToken[],
  visibleCtes: ReadonlySet<string>,
  referencedViews: Set<CuratedReadOnlyViewName>,
  relationCounter: { count: number },
): void {
  const checkedRelationIndices = new Set<number>()

  const checkRelationAt = (idx: number): void => {
    if (checkedRelationIndices.has(idx)) return
    checkedRelationIndices.add(idx)

    const tok = segmentTokens.at(idx)
    if (!tok) {
      throw new ValidationError('Unexpected end of FROM/JOIN clause.')
    }

    // Parenthesized expression after FROM/JOIN/comma: ONLY derived subqueries `(SELECT ...)`
    // are allowed. Parenthesized table names like `FROM (users)` or `FROM (v_containers, users)`
    // are rejected so no bare table can hide inside parentheses.
    if (tok.kind === 'symbol' && tok.value === '(') {
      const innerFirst = segmentTokens.at(idx + 1)
      if (innerFirst?.kind !== 'word' || innerFirst.lower !== 'select') {
        throw new ValidationError(
          'Parenthesized relations after FROM/JOIN are only allowed for (SELECT ...) subqueries.',
        )
      }
      return
    }

    if (tok.kind !== 'word' && tok.kind !== 'quoted_ident') {
      throw new ValidationError(`Unexpected token "${tok.raw}" in FROM/JOIN clause.`)
    }

    // Reject schema-qualified references (e.g. main.users, temp.x)
    if (segmentTokens[idx + 1]?.kind === 'symbol' && segmentTokens[idx + 1].value === '.') {
      throw new ValidationError(
        `Schema-qualified table references ("${tok.value}.…") are not allowed. Reference curated views directly: ${CURATED_READ_ONLY_VIEWS.join(', ')}.`,
      )
    }

    relationCounter.count++
    if (relationCounter.count > MAX_RELATION_REFERENCES) {
      throw new ValidationError(
        `Query references more than ${MAX_RELATION_REFERENCES} tables/views. Simplify the query or split it into smaller queries.`,
      )
    }

    const relName = tok.lower
    const nextIsParen =
      segmentTokens[idx + 1]?.kind === 'symbol' && segmentTokens[idx + 1].value === '('

    if (nextIsParen) {
      if (!SAFE_TABLE_VALUED_FUNCTIONS.has(relName)) {
        throw new ValidationError(
          `Table-valued function "${tok.value}" is not allowed. Query curated views: ${CURATED_READ_ONLY_VIEWS.join(', ')}.`,
        )
      }
      return
    }

    if (ALLOWED_VIEWS_SET.has(relName)) {
      referencedViews.add(relName as CuratedReadOnlyViewName)
      return
    }

    if (visibleCtes.has(relName)) {
      return
    }

    throw new ValidationError(
      `Relation "${tok.value}" is not an allowed read-only view. Allowed views: ${CURATED_READ_ONLY_VIEWS.join(', ')}.`,
    )
  }

  for (let i = 0; i < segmentTokens.length; i++) {
    const tok = segmentTokens[i]
    if (tok.kind !== 'word') continue

    if (tok.lower === 'with') {
      throw new ValidationError(
        'Nested WITH clauses are not allowed. Declare CTEs only in a single top-level WITH clause.',
      )
    }

    // Reject SQLite's `expr IN table_name` shorthand; require `IN (...)` with parentheses.
    if (tok.lower === 'in') {
      const next = segmentTokens.at(i + 1)
      if (next?.kind !== 'symbol' || next.value !== '(') {
        throw new ValidationError('IN must be followed by a parenthesized list or subquery: IN (...).')
      }
      continue
    }

    if (tok.lower === 'join') {
      checkRelationAt(i + 1)
      continue
    }

    if (tok.lower === 'from') {
      // Allow `IS [NOT] DISTINCT FROM`
      if (i >= 1 && segmentTokens[i - 1].kind === 'word' && segmentTokens[i - 1].lower === 'distinct') {
        continue
      }

      // Allow EXTRACT(x FROM y) / TRIM(x FROM y) / SUBSTRING(x FROM y) inside scalar calls.
      if (i >= 3) {
        const maybeFn = segmentTokens[i - 3]
        const maybeOpen = segmentTokens[i - 2]
        if (
          maybeFn.kind === 'word' &&
          (maybeFn.lower === 'extract' || maybeFn.lower === 'trim' || maybeFn.lower === 'substring') &&
          maybeOpen.kind === 'symbol' &&
          maybeOpen.value === '('
        ) {
          continue
        }
      }

      // Check the first relation after FROM, then walk the ENTIRE FROM clause (across JOIN / ON / USING)
      // at depth 0 until a clause terminator or closing paren, validating every JOIN target and every comma-join.
      checkRelationAt(i + 1)

      let cursor = i + 1
      let depth = 0
      while (cursor < segmentTokens.length) {
        const cur = segmentTokens[cursor]
        if (cur.kind === 'symbol' && cur.value === '(') {
          depth++
          cursor++
          continue
        }
        if (cur.kind === 'symbol' && cur.value === ')') {
          if (depth === 0) break
          depth--
          cursor++
          continue
        }
        if (depth === 0) {
          if (cur.kind === 'symbol' && cur.value === ',') {
            checkRelationAt(cursor + 1)
            cursor++
            continue
          }
          if (cur.kind === 'word' && cur.lower === 'join') {
            checkRelationAt(cursor + 1)
            cursor++
            continue
          }
          if (cur.kind === 'word' && FROM_TERMINATOR_KEYWORDS.has(cur.lower)) {
            break
          }
        }
        cursor++
      }
    }
  }
}

/**
 * Load every non-curated table/view name from `sqlite_schema` so we can enforce
 * a schema-backed deny-list across all identifier tokens in the query.
 */
function loadForbiddenSchemaObjects(sqlite: SQLiteDatabase): Set<string> {
  const forbidden = new Set<string>(STATIC_FORBIDDEN_IDENTIFIERS)
  const rows = sqlite
    .query("SELECT lower(name) AS name FROM sqlite_schema WHERE type IN ('table', 'view')")
    .all() as Array<{ name: string | null }>
  for (const row of rows) {
    if (row.name && !ALLOWED_VIEWS_SET.has(row.name)) {
      forbidden.add(row.name)
    }
  }
  return forbidden
}

/**
 * Validate a single read-only SQL SELECT query over the curated `v_*` views.
 * Returns the trimmed SQL without a trailing semicolon, plus the referenced views.
 */
export function validateReadOnlyViewQuery(
  rawSql: string,
  options?: { forbiddenRelations?: ReadonlySet<string> },
): {
  sql: string
  referencedViews: CuratedReadOnlyViewName[]
} {
  const trimmed = rawSql.trim()
  if (trimmed.length === 0) {
    throw new ValidationError('SQL query is required.')
  }
  if (trimmed.length > MAX_SQL_LENGTH) {
    throw new ValidationError(`SQL query exceeds maximum length of ${MAX_SQL_LENGTH} characters.`)
  }

  const tokens = tokenizeSql(trimmed)
  if (tokens.length === 0) {
    throw new ValidationError('SQL query is empty.')
  }

  // Strip a single optional trailing semicolon; reject any other semicolons (multi-statement).
  let endIndex = tokens.length
  if (tokens[endIndex - 1]?.kind === 'symbol' && tokens[endIndex - 1].value === ';') {
    endIndex--
  }
  for (let i = 0; i < endIndex; i++) {
    if (tokens[i].kind === 'symbol' && tokens[i].value === ';') {
      throw new ValidationError('Only a single SQL SELECT statement is allowed.')
    }
  }

  const effectiveTokens = tokens.slice(0, endIndex)
  if (effectiveTokens.length === 0) {
    throw new ValidationError('SQL query is empty.')
  }

  const first = effectiveTokens[0]
  if (first.kind !== 'word' || (first.lower !== 'select' && first.lower !== 'with')) {
    throw new ValidationError('Only read-only SELECT (or WITH ... SELECT) queries are allowed.')
  }

  const forbiddenRelations = options?.forbiddenRelations ?? STATIC_FORBIDDEN_IDENTIFIERS

  let parenDepth = 0
  for (let i = 0; i < effectiveTokens.length; i++) {
    const tok = effectiveTokens[i]
    if (tok.kind === 'symbol' && tok.value === '(') {
      parenDepth++
      if (parenDepth > MAX_PAREN_DEPTH) {
        throw new ValidationError(
          `SQL query exceeds maximum nesting depth of ${MAX_PAREN_DEPTH} parentheses.`,
        )
      }
    } else if (tok.kind === 'symbol' && tok.value === ')') {
      parenDepth--
      if (parenDepth < 0) {
        throw new ValidationError('Unbalanced parentheses in SQL query.')
      }
    }

    const nextIsParen =
      effectiveTokens[i + 1]?.kind === 'symbol' && effectiveTokens[i + 1].value === '('

    if (tok.kind === 'word') {
      if (FORBIDDEN_KEYWORDS.has(tok.lower)) {
        throw new ValidationError(
          `Forbidden SQL keyword "${tok.raw}". Only read-only non-recursive SELECT queries over curated views are allowed.`,
        )
      }
      // Allow scalar `replace(str, from, to)` function, but reject `REPLACE` as a DML keyword.
      if (tok.lower === 'replace' && !nextIsParen) {
        throw new ValidationError(
          `Forbidden SQL keyword "${tok.raw}". Only read-only SELECT queries over curated views are allowed.`,
        )
      }
    }

    if (isIdentToken(tok)) {
      if (nextIsParen && FORBIDDEN_FUNCTIONS.has(tok.lower)) {
        throw new ValidationError(`SQL function "${tok.value}" is not allowed in read-only view queries.`)
      }
      if (
        forbiddenRelations.has(tok.lower) ||
        tok.lower.startsWith('sqlite_') ||
        tok.lower.startsWith('pragma_')
      ) {
        throw new ValidationError(
          `Access to "${tok.value}" is not allowed. Query only the curated views: ${CURATED_READ_ONLY_VIEWS.join(', ')}.`,
        )
      }
    }
  }

  if (parenDepth !== 0) {
    throw new ValidationError('Unbalanced parentheses in SQL query.')
  }

  const { ctes, mainTokens } = splitTopLevelWithClause(effectiveTokens, forbiddenRelations)
  const referencedViews = new Set<CuratedReadOnlyViewName>()
  const visibleCtes = new Set<string>()
  const relationCounter = { count: 0 }

  for (const cte of ctes) {
    validateSelectRelations(cte.bodyTokens, visibleCtes, referencedViews, relationCounter)
    visibleCtes.add(cte.name)
  }

  validateSelectRelations(mainTokens, visibleCtes, referencedViews, relationCounter)

  const normalizedSql = trimmed.replace(/;\s*$/, '')
  return {
    sql: normalizedSql,
    referencedViews: [...referencedViews],
  }
}

export interface RunReadOnlyViewQueryInput {
  sql: string
  inlineLimit?: number
  downloadFormat?: 'csv' | 'json'
  timeoutMs?: number
}

export interface RunReadOnlyViewQueryResult {
  columns: string[]
  rows: Array<Record<string, string | number | boolean | null>>
  rowCount: number
  returned: number
  truncated: boolean
  rowCapReached: boolean
  durationMs: number
  referencedViews: CuratedReadOnlyViewName[]
  downloadUrl?: string
  fileName?: string
  expiresAt?: string
  expiresInSeconds?: number
}

function getUnderlyingSqlite(db: Database): SQLiteDatabase {
  const client = (db as unknown as { $client?: SQLiteDatabase }).$client
  if (!client) {
    throw new Error('SQLite client handle unavailable on Drizzle database instance')
  }
  return client
}

function normalizeCellValue(val: unknown): string | number | boolean | null {
  if (val === null || val === undefined) return null
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val
  if (typeof val === 'bigint') return Number(val)
  if (val instanceof Uint8Array) return Buffer.from(val).toString('base64')
  return String(val)
}

/**
 * Isolated Bun child process entrypoint for file-backed read-only SQLite queries.
 * - Opens SQLite `{ readonly: true }` with `PRAGMA query_only = ON` and a 64 MB `hard_heap_limit`.
 * - Rejects any statement with `paramsCount > 0` as belt-and-suspenders against bind-syntax desyncs.
 * - Can be hard-killed with SIGKILL by the parent on timeout so no zombie CPU thread or WAL read lock survives.
 */
const SUBPROCESS_SCRIPT = `
import { Database } from 'bun:sqlite';

function normalizeCell(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
  if (typeof val === 'bigint') return Number(val);
  if (val instanceof Uint8Array) return Buffer.from(val).toString('base64');
  return String(val);
}

let db = null;
try {
  const input = JSON.parse(await Bun.stdin.text());
  db = new Database(input.filename, { readonly: true });
  db.exec('PRAGMA query_only = ON');
  db.exec('PRAGMA hard_heap_limit = ' + input.hardHeapLimitBytes);
  db.exec('PRAGMA busy_timeout = ' + input.busyTimeoutMs);

  const stmt = db.query(input.sql);
  if (stmt.paramsCount > 0) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'Bind parameters are not allowed in read-only view queries.' }));
    process.exit(0);
  }

  const columns = [...stmt.columnNames];
  const rows = [];
  let rowCapReached = false;
  let approxBytes = 0;

  for (const rawRow of stmt.iterate()) {
    if (rows.length >= input.maxRows) {
      rowCapReached = true;
      break;
    }
    const normalized = {};
    for (const col of columns) {
      const val = normalizeCell(rawRow[col]);
      normalized[col] = val;
      if (typeof val === 'string') approxBytes += val.length;
      else approxBytes += 16;
    }
    if (approxBytes > input.maxOutputBytes) {
      process.stdout.write(JSON.stringify({ ok: false, error: 'Query result exceeds maximum payload size limit.' }));
      process.exit(0);
    }
    rows.push(normalized);
  }
  process.stdout.write(JSON.stringify({ ok: true, columns, rows, rowCapReached }));
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stdout.write(JSON.stringify({ ok: false, error: message }));
} finally {
  if (db) {
    try { db.close(); } catch {}
  }
}
`

interface SubprocessQueryPayload {
  columns: string[]
  rows: Array<Record<string, string | number | boolean | null>>
  rowCapReached: boolean
}

interface BunSubprocess {
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  readonly exited: Promise<number>
  kill(signal?: number | string): void
}

type BunRuntimeGlobal = {
  spawn(
    cmd: string[],
    options: { stdin: Response; stdout: 'pipe'; stderr: 'pipe' },
  ): BunSubprocess
}

/**
 * Run a read-only SQLite query against a file-backed DB in a disposable Bun child process.
 * On timeout, kills the OS process with SIGKILL and awaits exit so no native sqlite3_step
 * thread or WAL read lock outlives the timeout, and isolates heap usage from the API server.
 */
async function executeFileBackedQueryInSubprocess(
  filename: string,
  wrappedSql: string,
  timeoutMs: number,
): Promise<SubprocessQueryPayload> {
  const bunRuntime = (globalThis as unknown as { Bun: BunRuntimeGlobal }).Bun
  const payload = JSON.stringify({
    filename,
    sql: wrappedSql,
    maxRows: MAX_QUERY_ROWS,
    busyTimeoutMs: Math.min(timeoutMs, 2000),
    hardHeapLimitBytes: SUBPROCESS_HARD_HEAP_LIMIT_BYTES,
    maxOutputBytes: SUBPROCESS_MAX_OUTPUT_BYTES,
  })

  const proc = bunRuntime.spawn([process.execPath, '-e', SUBPROCESS_SCRIPT], {
    stdin: new Response(payload),
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const timeoutState = { timedOut: false }
  const timer = setTimeout(() => {
    timeoutState.timedOut = true
    try {
      proc.kill('SIGKILL')
    } catch {
      // Ignore if process already exited
    }
  }, timeoutMs)

  try {
    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    if (timeoutState.timedOut) {
      throw new ValidationError(
        `Query timed out after ${timeoutMs} ms. Add more specific WHERE filters or a smaller LIMIT.`,
      )
    }

    if (!stdoutText.trim()) {
      const detail = stderrText.trim() || `Subprocess exited with code ${exitCode}`
      throw new ValidationError(`SQL query error: ${detail}`)
    }

    const parsed = JSON.parse(stdoutText) as
      | {
          ok: true
          columns: string[]
          rows: Array<Record<string, string | number | boolean | null>>
          rowCapReached: boolean
        }
      | { ok: false; error: string }

    if (!parsed.ok) {
      throw new ValidationError(`SQL query error: ${parsed.error}`)
    }

    return {
      columns: parsed.columns,
      rows: parsed.rows,
      rowCapReached: parsed.rowCapReached,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Execute a validated read-only SQL query over curated `v_*` views with:
 * - schema-backed deny-list + strict tokenizer + SELECT/WITH relation allowlist
 * - global & per-user concurrency semaphore
 * - disposable Bun subprocess isolation on file-backed DBs (`readonly: true`, `PRAGMA query_only = ON`,
 *   64 MB `hard_heap_limit`, `paramsCount === 0`, and SIGKILL timeout)
 * - hard row cap (10,000 rows) and short-lived Transfer link for results exceeding `inlineLimit`
 * - per-user structured logging
 */
export async function runReadOnlyViewQuery(
  ctx: McpConnectionContext,
  input: RunReadOnlyViewQueryInput,
): Promise<RunReadOnlyViewQueryResult> {
  const startedAt = Date.now()
  const inlineLimit = Math.min(
    Math.max(1, input.inlineLimit ?? DEFAULT_INLINE_QUERY_ROWS),
    MAX_INLINE_QUERY_ROWS,
  )
  const timeoutMs = Math.min(Math.max(100, input.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS), 15_000)
  const downloadFormat = input.downloadFormat ?? 'csv'
  const sqlPreview = input.sql.trim().replace(/\s+/g, ' ').slice(0, 300)

  const baseSqlite = getUnderlyingSqlite(ctx.db)
  const forbiddenRelations = loadForbiddenSchemaObjects(baseSqlite)

  let validated: ReturnType<typeof validateReadOnlyViewQuery>
  try {
    validated = validateReadOnlyViewQuery(input.sql, { forbiddenRelations })
  } catch (error) {
    logInfo('MCP read-only query', {
      outcome: 'rejected',
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      requestId: ctx.requestId,
      durationMs: Date.now() - startedAt,
      sqlPreview,
      reason: error instanceof Error ? error.message : String(error),
    })
    throw error
  }

  const releaseSlot = acquireQuerySlot(ctx.user.id)

  const wrappedSql = `SELECT * FROM (${validated.sql}) LIMIT ${MAX_QUERY_ROWS + 1}`
  const isFileBacked =
    typeof baseSqlite.filename === 'string' &&
    baseSqlite.filename.length > 0 &&
    baseSqlite.filename !== ':memory:'

  let allRows: Array<Record<string, string | number | boolean | null>> = []
  let columns: string[] = []
  let rowCapReached = false

  try {
    if (isFileBacked) {
      const subResult = await executeFileBackedQueryInSubprocess(
        baseSqlite.filename,
        wrappedSql,
        timeoutMs,
      )
      columns = subResult.columns
      allRows = subResult.rows
      rowCapReached = subResult.rowCapReached
    } else {
      // In-memory SQLite (unit/integration tests): cannot be opened from a child process.
      try {
        baseSqlite.exec('PRAGMA query_only = ON')
        baseSqlite.exec(`PRAGMA busy_timeout = ${Math.min(timeoutMs, 2000)}`)

        const stmt = baseSqlite.query(wrappedSql)
        if (stmt.paramsCount > 0) {
          throw new ValidationError('Bind parameters are not allowed in read-only view queries.')
        }
        columns = [...stmt.columnNames]
        const deadline = Date.now() + timeoutMs

        for (const rawRow of stmt.iterate() as Iterable<Record<string, unknown>>) {
          if (Date.now() > deadline) {
            throw new ValidationError(
              `Query timed out after ${timeoutMs} ms. Add more specific WHERE filters or a smaller LIMIT.`,
            )
          }
          if (allRows.length >= MAX_QUERY_ROWS) {
            rowCapReached = true
            break
          }
          const normalized: Record<string, string | number | boolean | null> = {}
          for (const col of columns) {
            normalized[col] = normalizeCellValue(rawRow[col])
          }
          allRows.push(normalized)
        }
      } finally {
        try {
          baseSqlite.exec('PRAGMA query_only = OFF')
        } catch {
          // Ignore if connection was already closed
        }
      }
    }
  } catch (error) {
    logInfo('MCP read-only query', {
      outcome: 'failed',
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      requestId: ctx.requestId,
      durationMs: Date.now() - startedAt,
      sqlPreview,
      reason: error instanceof Error ? error.message : String(error),
    })
    if (error instanceof ValidationError) throw error
    const msg = error instanceof Error ? error.message : String(error)
    throw new ValidationError(`SQL query error: ${msg}`)
  } finally {
    releaseSlot()
  }

  const durationMs = Date.now() - startedAt
  const truncated = allRows.length > inlineLimit
  const inlineRows = allRows.slice(0, inlineLimit)

  let downloadInfo:
    | { downloadUrl: string; fileName: string; expiresAt: string; expiresInSeconds: number }
    | undefined

  if (truncated && ctx.publicOrigin) {
    const now = ctx.now()
    const timestamp = formatExportTimestamp(now)
    let fileName: string
    let contentType: string
    let content: string

    if (downloadFormat === 'json') {
      fileName = `query_results_${timestamp}.json`
      contentType = 'application/json; charset=utf-8'
      content = JSON.stringify(
        {
          columns,
          rowCount: allRows.length,
          rowCapReached,
          rows: allRows,
        },
        null,
        2,
      )
    } else {
      fileName = `query_results_${timestamp}.csv`
      contentType = 'text/csv; charset=utf-8'
      content = serializeCsv(
        columns,
        allRows.map((row) =>
          columns.map((col) => {
            const v = row[col]
            return typeof v === 'boolean' ? String(v) : v
          }),
        ),
        { delimiter: ',', bom: true, lineEnding: 'crlf', neutralizeFormulas: true },
      )
    }

    const transfer = await createDownloadTransfer(ctx.db, {
      stagingDir: ctx.stagingDir,
      publicOrigin: ctx.publicOrigin,
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      purpose: 'query_results',
      fileName,
      contentType,
      content,
      now,
      requestId: ctx.requestId,
    })

    downloadInfo = {
      downloadUrl: transfer.url,
      fileName: transfer.fileName,
      expiresAt: transfer.expiresAt,
      expiresInSeconds: transfer.expiresInSeconds,
    }
  }

  logInfo('MCP read-only query', {
    outcome: 'ok',
    userId: ctx.user.id,
    connectedAppId: ctx.connection.id,
    requestId: ctx.requestId,
    rowCount: allRows.length,
    rowCapReached,
    views: validated.referencedViews.join(','),
    durationMs,
    sqlPreview,
  })

  return {
    columns,
    rows: inlineRows,
    rowCount: allRows.length,
    returned: inlineRows.length,
    truncated,
    rowCapReached,
    durationMs,
    referencedViews: validated.referencedViews,
    ...(downloadInfo ?? {}),
  }
}
