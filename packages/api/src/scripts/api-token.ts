#!/usr/bin/env bun

/**
 * Admin CLI for managing `/api/integrations/v1` service tokens (ADR 0014).
 *
 * Usage:
 *   bun run api-token create --name <name> [--scope <scope>] [--expires-in-days <days>] [--created-by <userId>] [--db=<path>] [--json]
 *   bun run api-token list [--db=<path>] [--json]
 *   bun run api-token revoke <id> [--db=<path>] [--json]
 */

import { openOperationalDatabase } from '../db/client'
import {
  INTEGRATION_READ_SCOPE,
  createServiceToken,
  listServiceTokens,
  revokeServiceToken,
  type ServiceTokenRecord,
} from '../lib/integrations/api-tokens'
import { NotFoundError, ValidationError } from '../lib/error-handler'

const USAGE = [
  'Usage:',
  '  bun run api-token create --name <name> [--scope <scope>] [--expires-in-days <days>] [--created-by <userId>] [--db=<path>] [--json]',
  '  bun run api-token list [--db=<path>] [--json]',
  '  bun run api-token revoke <id> [--db=<path>] [--json]',
].join('\n')

export interface CliIo {
  stdout: (line: string) => void
  stderr: (line: string) => void
}

const defaultIo: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
}

const BOOLEAN_FLAGS = new Set(['json', 'help'])

const ALLOWED_FLAGS_BY_COMMAND: Readonly<Record<string, ReadonlySet<string>>> = {
  create: new Set(['db', 'json', 'help', 'name', 'expires-in-days', 'created-by', 'scope']),
  list: new Set(['db', 'json', 'help']),
  revoke: new Set(['db', 'json', 'help']),
}

type ParsedFlagValue = string | true

interface ParsedArgs {
  command: string | undefined
  positionals: string[]
  flags: Map<string, ParsedFlagValue>
  helpRequested: boolean
}

type ValidatedCommand =
  | {
      kind: 'create'
      dbPath: string | undefined
      jsonOutput: boolean
      name: string
      scope: string
      expiresAt: number | null
      createdBy: number | null
    }
  | {
      kind: 'list'
      dbPath: string | undefined
      jsonOutput: boolean
    }
  | {
      kind: 'revoke'
      dbPath: string | undefined
      jsonOutput: boolean
      id: string
    }

function parseArgs(args: string[]): ParsedArgs {
  const [command, ...rest] = args
  const positionals: string[] = []
  const flags = new Map<string, ParsedFlagValue>()
  let helpRequested = command === '--help' || command === '-h'

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    if (arg === '-h' || arg === '--help') {
      helpRequested = true
      continue
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eqIdx = arg.indexOf('=')
    if (eqIdx !== -1) {
      flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1))
    } else {
      const key = arg.slice(2)
      if (BOOLEAN_FLAGS.has(key)) {
        flags.set(key, true)
      } else {
        const next = i + 1 < rest.length ? rest[i + 1] : undefined
        if (next !== undefined && !next.startsWith('--')) {
          flags.set(key, next)
          i++
        } else {
          // Flag expecting a value was passed with no value; leave as `true` so validation fails explicitly.
          flags.set(key, true)
        }
      }
    }
  }

  return { command, positionals, flags, helpRequested }
}

function readOptionalStringFlag(
  flags: Map<string, ParsedFlagValue>,
  name: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (!flags.has(name)) return { ok: true, value: undefined }
  const raw = flags.get(name)
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: `--${name} requires a non-empty value` }
  }
  return { ok: true, value: raw }
}

function readBooleanFlag(
  flags: Map<string, ParsedFlagValue>,
  name: string,
): { ok: true; value: boolean } | { ok: false; error: string } {
  if (!flags.has(name)) return { ok: true, value: false }
  const raw = flags.get(name)
  if (raw === true || raw === 'true') return { ok: true, value: true }
  if (raw === 'false') return { ok: true, value: false }
  return { ok: false, error: `--${name} must be true or false when given a value` }
}

function validateArgs(
  parsed: ParsedArgs,
  now: Date,
): { ok: true; command: ValidatedCommand } | { ok: false; error: string } {
  const command = parsed.command
  if (!command || !(command in ALLOWED_FLAGS_BY_COMMAND)) {
    return { ok: false, error: `Unknown command: ${command ?? '(none)'}\n${USAGE}` }
  }

  const allowedFlags = ALLOWED_FLAGS_BY_COMMAND[command]!
  for (const key of parsed.flags.keys()) {
    if (!allowedFlags.has(key)) {
      return { ok: false, error: `Unknown option for ${command}: --${key}\n${USAGE}` }
    }
  }

  const dbFlag = readOptionalStringFlag(parsed.flags, 'db')
  if (!dbFlag.ok) return dbFlag

  const jsonFlag = readBooleanFlag(parsed.flags, 'json')
  if (!jsonFlag.ok) return jsonFlag

  switch (command) {
    case 'create': {
      const nameFlag = readOptionalStringFlag(parsed.flags, 'name')
      if (!nameFlag.ok) return nameFlag
      const name = nameFlag.value ?? parsed.positionals[0]
      if (!name || !name.trim()) {
        return { ok: false, error: `Missing token name.\n${USAGE}` }
      }
      if (nameFlag.value !== undefined && parsed.positionals.length > 0) {
        return { ok: false, error: `Unexpected positional argument: ${parsed.positionals[0]}\n${USAGE}` }
      }
      if (parsed.positionals.length > 1) {
        return { ok: false, error: `Unexpected positional argument: ${parsed.positionals[1]}\n${USAGE}` }
      }

      const scopeFlag = readOptionalStringFlag(parsed.flags, 'scope')
      if (!scopeFlag.ok) return scopeFlag
      const scope = scopeFlag.value ?? INTEGRATION_READ_SCOPE

      let expiresAt: number | null = null
      const expiresInDaysFlag = readOptionalStringFlag(parsed.flags, 'expires-in-days')
      if (!expiresInDaysFlag.ok) return expiresInDaysFlag
      if (expiresInDaysFlag.value !== undefined) {
        const days = Number(expiresInDaysFlag.value)
        if (!Number.isInteger(days) || days < 1) {
          return { ok: false, error: '--expires-in-days must be a positive integer' }
        }
        expiresAt = Math.floor(now.getTime() / 1000) + days * 86400
      }

      let createdBy: number | null = null
      const createdByFlag = readOptionalStringFlag(parsed.flags, 'created-by')
      if (!createdByFlag.ok) return createdByFlag
      if (createdByFlag.value !== undefined) {
        const userId = Number(createdByFlag.value)
        if (!Number.isInteger(userId) || userId < 1) {
          return { ok: false, error: '--created-by must be a positive integer user id' }
        }
        createdBy = userId
      }

      return {
        ok: true,
        command: {
          kind: 'create',
          dbPath: dbFlag.value,
          jsonOutput: jsonFlag.value,
          name,
          scope,
          expiresAt,
          createdBy,
        },
      }
    }

    case 'list': {
      if (parsed.positionals.length > 0) {
        return { ok: false, error: `Unexpected positional argument: ${parsed.positionals[0]}\n${USAGE}` }
      }
      return {
        ok: true,
        command: {
          kind: 'list',
          dbPath: dbFlag.value,
          jsonOutput: jsonFlag.value,
        },
      }
    }

    case 'revoke': {
      const id = parsed.positionals[0]
      if (!id) {
        return { ok: false, error: `Missing token id.\n${USAGE}` }
      }
      if (parsed.positionals.length > 1) {
        return { ok: false, error: `Unexpected positional argument: ${parsed.positionals[1]}\n${USAGE}` }
      }
      return {
        ok: true,
        command: {
          kind: 'revoke',
          dbPath: dbFlag.value,
          jsonOutput: jsonFlag.value,
          id,
        },
      }
    }

    default:
      return { ok: false, error: `Unknown command: ${command}\n${USAGE}` }
  }
}

function formatTokenLine(record: ServiceTokenRecord): string {
  const status = record.revokedAt
    ? `revoked (${record.revokedAt})`
    : record.active
      ? 'active'
      : 'expired'
  const lastUsed = record.lastUsedAt ?? 'never'
  const expires = record.expiresAt ? new Date(record.expiresAt * 1000).toISOString() : 'never'
  return `${record.id}  ${record.name}  [${record.scope}]  status=${status}  created=${record.createdAt}  last_used=${lastUsed}  expires=${expires}`
}

export async function runApiTokenCli(
  args: string[],
  io: CliIo = defaultIo,
  now: Date = new Date(),
): Promise<number> {
  const parsed = parseArgs(args)
  if (parsed.helpRequested) {
    io.stdout(USAGE)
    return 0
  }
  if (!parsed.command) {
    io.stdout(USAGE)
    return 2
  }

  // Validate command and all flags BEFORE opening/creating/migrating any database file.
  const validated = validateArgs(parsed, now)
  if (!validated.ok) {
    io.stderr(validated.error)
    return 2
  }

  const cmd = validated.command
  const { db, sqlite } = openOperationalDatabase(cmd.dbPath, { silent: cmd.jsonOutput })
  try {
    switch (cmd.kind) {
      case 'create': {
        const created = await createServiceToken(db, {
          name: cmd.name,
          scope: cmd.scope,
          createdBy: cmd.createdBy,
          expiresAt: cmd.expiresAt,
          now,
        })

        if (cmd.jsonOutput) {
          io.stdout(JSON.stringify(created, null, 2))
        } else {
          io.stdout(`Created service token ${created.record.id} (${created.record.name})`)
          io.stdout(`Scope: ${created.record.scope}`)
          io.stdout(`Token (shown once — save it now): ${created.token}`)
        }
        return 0
      }

      case 'list': {
        const tokens = await listServiceTokens(db, now)
        if (cmd.jsonOutput) {
          io.stdout(JSON.stringify({ tokens }, null, 2))
        } else if (tokens.length === 0) {
          io.stdout('No service tokens found.')
        } else {
          for (const token of tokens) {
            io.stdout(formatTokenLine(token))
          }
        }
        return 0
      }

      case 'revoke': {
        const result = await revokeServiceToken(db, cmd.id, { now })
        if (cmd.jsonOutput) {
          io.stdout(JSON.stringify(result, null, 2))
        } else if (result.alreadyRevoked) {
          io.stdout(
            `Service token ${result.record.id} (${result.record.name}) was already revoked at ${result.record.revokedAt}.`,
          )
        } else {
          io.stdout(`Revoked service token ${result.record.id} (${result.record.name}).`)
        }
        return 0
      }
    }
  } catch (error) {
    if (error instanceof ValidationError || error instanceof NotFoundError) {
      io.stderr(error.message)
      return 1
    }
    throw error
  } finally {
    sqlite.close()
  }
}

if (import.meta.main) {
  runApiTokenCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
