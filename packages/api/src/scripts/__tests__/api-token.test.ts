import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runApiTokenCli } from '../api-token'
import { SERVICE_TOKEN_PREFIX } from '../../lib/integrations/api-tokens'

function captureIo() {
  const out: string[] = []
  const err: string[] = []
  return {
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
    out,
    err,
  }
}

describe('api-token CLI script', () => {
  let dbPath: string

  beforeEach(() => {
    dbPath = join(
      tmpdir(),
      `api-token-cli-test-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
    )
  })

  afterEach(() => {
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(`${dbPath}${suffix}`)) {
        try {
          unlinkSync(`${dbPath}${suffix}`)
        } catch {
          // ignore cleanup errors
        }
      }
    }
  })

  it('creates, lists, and revokes a service token via CLI', async () => {
    const createCap = captureIo()
    const createCode = await runApiTokenCli(
      ['create', '--name', 'commander-prod', '--expires-in-days', '30', `--db=${dbPath}`, '--json'],
      createCap.io,
      new Date('2026-11-29T12:00:00Z'),
    )
    expect(createCode).toBe(0)
    const created = JSON.parse(createCap.out.join('\n')) as {
      token: string
      record: { id: string; name: string; active: boolean; expiresAt: number }
    }
    expect(created.token.startsWith(SERVICE_TOKEN_PREFIX)).toBe(true)
    expect(created.record.name).toBe('commander-prod')
    expect(created.record.active).toBe(true)
    expect(created.record.expiresAt).toBeGreaterThan(0)

    const listCap = captureIo()
    const listCode = await runApiTokenCli(
      ['list', `--db=${dbPath}`, '--json'],
      listCap.io,
      new Date('2026-11-29T12:01:00Z'),
    )
    expect(listCode).toBe(0)
    const listed = JSON.parse(listCap.out.join('\n')) as {
      tokens: Array<{ id: string; name: string; active: boolean }>
    }
    expect(listed.tokens).toHaveLength(1)
    expect(listed.tokens[0]!.id).toBe(created.record.id)
    expect(listCap.out.join('\n')).not.toContain(created.token)

    const revokeCap = captureIo()
    const revokeCode = await runApiTokenCli(
      ['revoke', created.record.id, `--db=${dbPath}`, '--json'],
      revokeCap.io,
      new Date('2026-11-29T12:02:00Z'),
    )
    expect(revokeCode).toBe(0)
    const revoked = JSON.parse(revokeCap.out.join('\n')) as {
      record: { id: string; active: boolean; revokedAt: string | null }
      alreadyRevoked: boolean
    }
    expect(revoked.alreadyRevoked).toBe(false)
    expect(revoked.record.active).toBe(false)
    expect(revoked.record.revokedAt).toBe('2026-11-29 12:02:00')
  })

  it('returns non-zero on unknown subcommand, missing args, or unknown token id without creating a DB on validation error', async () => {
    const unknownCap = captureIo()
    expect(await runApiTokenCli(['nope', `--db=${dbPath}`], unknownCap.io)).toBe(2)
    expect(existsSync(dbPath)).toBe(false)

    const missingNameCap = captureIo()
    expect(await runApiTokenCli(['create', `--db=${dbPath}`], missingNameCap.io)).toBe(2)
    expect(existsSync(dbPath)).toBe(false)

    // Bare --db, empty --db=, bare --scope, and invalid subcommand flags fail explicitly with exit code 2
    expect(await runApiTokenCli(['list', '--db', '--json'], captureIo().io)).toBe(2)
    expect(await runApiTokenCli(['list', '--db='], captureIo().io)).toBe(2)
    expect(await runApiTokenCli(['create', '--name', 'x', '--scope'], captureIo().io)).toBe(2)
    expect(await runApiTokenCli(['list', '--name', 'foo', `--db=${dbPath}`], captureIo().io)).toBe(2)
    expect(existsSync(dbPath)).toBe(false)

    // Subcommand --help exits 0 without touching the DB
    const helpCap = captureIo()
    expect(await runApiTokenCli(['create', '--help', `--db=${dbPath}`], helpCap.io)).toBe(0)
    expect(helpCap.out.join('\n')).toContain('bun run api-token create')
    expect(existsSync(dbPath)).toBe(false)

    const missingIdCap = captureIo()
    expect(await runApiTokenCli(['revoke', 'nonexistent', `--db=${dbPath}`], missingIdCap.io)).toBe(1)
    expect(missingIdCap.err.join('\n')).toContain('not found')
  })

  it('suppresses non-production DB open console logs when --json is passed', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const cap = captureIo()
      const code = await runApiTokenCli(['list', `--db=${dbPath}`, '--json'], cap.io)
      expect(code).toBe(0)
      expect(consoleSpy).not.toHaveBeenCalled()
      expect(JSON.parse(cap.out.join('\n'))).toEqual({ tokens: [] })
    } finally {
      consoleSpy.mockRestore()
    }
  })
})
