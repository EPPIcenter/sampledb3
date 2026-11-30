#!/usr/bin/env bun

/**
 * Admin CLI for managing `/api/integrations/v1` service tokens (ADR 0014).
 *
 * Usage:
 *   bun run api-token create --name <name> [--expires-in-days <days>] [--created-by <userId>] [--db=<path>] [--json]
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
  '  bun run api-token create --name <name> [--expires-in-days <days>] [--created-by <userId>] [--db=<path>] [--json]',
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

interface ParsedArgs {
  command: string | undefined
  positionals: string[]
  flags: Map<string, string | true>
}

function parseArgs(args: string[]): ParsedArgs {
  const [command, ...rest] = args
  const positionals: string[] = []
  const flags = new Map<string, string | true>()

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eqIdx = arg.indexOf('=')
    if (eqIdx !== -1) {
      flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1))
    } else {
      const key = arg.slice(2)
      const next = i + 1 < rest.length ? rest[i + 1] : undefined
      if (key === 'json') {
        flags.set(key, true)
      } else if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next)
        i++
      } else {
        flags.set(key, true)
      }
    }
  }

  return { command, positionals, flags }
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
  const command = parsed.command
  if (!command || command === '--help' || command === '-h') {
    io.stdout(USAGE)
    return command ? 0 : 2
  }

  const dbFlag = parsed.flags.get('db')
  const dbPath = typeof dbFlag === 'string' ? dbFlag : undefined
  const jsonOutput = parsed.flags.get('json') === true

  const allowedFlags = new Set(['db', 'json', 'name', 'expires-in-days', 'created-by', 'scope'])
  for (const key of parsed.flags.keys()) {
    if (!allowedFlags.has(key)) {
      io.stderr(`Unknown option: --${key}\n${USAGE}`)
      return 2
    }
  }

  const { db, sqlite } = openOperationalDatabase(dbPath)
  try {
    switch (command) {
      case 'create': {
        const nameFlag = parsed.flags.get('name')
        const name =
          typeof nameFlag === 'string' ? nameFlag : parsed.positionals[0]
        if (!name || !name.trim()) {
          io.stderr(`Missing token name.\n${USAGE}`)
          return 2
        }

        const scopeFlag = parsed.flags.get('scope')
        const scope = typeof scopeFlag === 'string' ? scopeFlag : INTEGRATION_READ_SCOPE

        let expiresAt: number | null = null
        const expiresInDaysFlag = parsed.flags.get('expires-in-days')
        if (expiresInDaysFlag !== undefined) {
          if (typeof expiresInDaysFlag !== 'string') {
            io.stderr('--expires-in-days requires a positive integer value')
            return 2
          }
          const days = Number(expiresInDaysFlag)
          if (!Number.isInteger(days) || days < 1) {
            io.stderr('--expires-in-days must be a positive integer')
            return 2
          }
          expiresAt = Math.floor(now.getTime() / 1000) + days * 86400
        }

        let createdBy: number | null = null
        const createdByFlag = parsed.flags.get('created-by')
        if (createdByFlag !== undefined) {
          if (typeof createdByFlag !== 'string') {
            io.stderr('--created-by requires a positive integer user id')
            return 2
          }
          const userId = Number(createdByFlag)
          if (!Number.isInteger(userId) || userId < 1) {
            io.stderr('--created-by must be a positive integer user id')
            return 2
          }
          createdBy = userId
        }

        const created = await createServiceToken(db, {
          name,
          scope,
          createdBy,
          expiresAt,
          now,
        })

        if (jsonOutput) {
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
        if (jsonOutput) {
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
        const id = parsed.positionals[0]
        if (!id) {
          io.stderr(`Missing token id.\n${USAGE}`)
          return 2
        }
        const result = await revokeServiceToken(db, id, { now })
        if (jsonOutput) {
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

      default:
        io.stderr(`Unknown command: ${command}\n${USAGE}`)
        return 2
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
