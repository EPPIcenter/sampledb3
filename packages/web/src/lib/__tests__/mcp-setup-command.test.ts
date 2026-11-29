import { describe, it, expect } from 'vitest'
import { buildClaudeMcpSetupCommand, deriveMcpServerName } from '../mcp-setup-command'

describe('mcp-setup-command', () => {
  describe('deriveMcpServerName', () => {
    it('derives a Claude-Code-safe server name from a domain hostname', () => {
      expect(deriveMcpServerName('https://sampledb.eppicenter.org')).toBe('sampledb-eppicenter-org')
      expect(deriveMcpServerName('https://staging.sampledb.eppicenter.org')).toBe(
        'staging-sampledb-eppicenter-org',
      )
    })

    it('keeps localhost as localhost and ignores ports in the server name', () => {
      expect(deriveMcpServerName('http://localhost:5173')).toBe('localhost')
      expect(deriveMcpServerName('https://lab.example.edu:8443')).toBe('lab-example-edu')
    })

    it('sanitizes IPv4 hostnames to valid server name characters', () => {
      expect(deriveMcpServerName('http://127.0.0.1:3000')).toBe('127-0-0-1')
    })

    it('falls back to sampledb for unparseable origins', () => {
      expect(deriveMcpServerName('')).toBe('sampledb')
      expect(deriveMcpServerName('not-a-url')).toBe('sampledb')
    })
  })

  describe('buildClaudeMcpSetupCommand', () => {
    it('builds a remote HTTP user-scope claude mcp add command with the instance /api/mcp URL', () => {
      expect(buildClaudeMcpSetupCommand('https://sampledb.eppicenter.org')).toBe(
        'claude mcp add --transport http --scope user sampledb-eppicenter-org https://sampledb.eppicenter.org/api/mcp',
      )
    })

    it('preserves non-default port in the endpoint URL and strips trailing slashes', () => {
      expect(buildClaudeMcpSetupCommand('https://lab.example.edu:8443/')).toBe(
        'claude mcp add --transport http --scope user lab-example-edu https://lab.example.edu:8443/api/mcp',
      )
    })

    it('accepts a full MCP endpoint URL without duplicating /api/mcp and keeps no dots in the server name', () => {
      expect(buildClaudeMcpSetupCommand('https://sampledb.eppicenter.org/api/mcp')).toBe(
        'claude mcp add --transport http --scope user sampledb-eppicenter-org https://sampledb.eppicenter.org/api/mcp',
      )
      expect(buildClaudeMcpSetupCommand('https://lab.example.edu:8443/api/mcp')).toBe(
        'claude mcp add --transport http --scope user lab-example-edu https://lab.example.edu:8443/api/mcp',
      )
    })

    it('produces distinct server names for two different SampleDB instances', () => {
      const prod = buildClaudeMcpSetupCommand('https://sampledb.eppicenter.org')
      const staging = buildClaudeMcpSetupCommand('https://staging.eppicenter.org')
      expect(prod).not.toBe(staging)
      expect(prod).toContain(' sampledb-eppicenter-org ')
      expect(staging).toContain(' staging-eppicenter-org ')
    })
  })
})
