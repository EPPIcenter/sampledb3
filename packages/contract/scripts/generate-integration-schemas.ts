/**
 * Write the integrations/v1 JSON Schemas generated from the Zod contract to schemas/integrations/v1/.
 * The freshness test in src/__tests__/integrations-json-schema.test.ts fails until they match.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateIntegrationV1JsonSchemas } from '../src/integrations'

const schemasDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'schemas', 'integrations', 'v1')
mkdirSync(schemasDir, { recursive: true })

const generated = generateIntegrationV1JsonSchemas()
const expected = new Set(generated.map((file) => file.filename))
for (const name of readdirSync(schemasDir)) {
  if (name.endsWith('.json') && !expected.has(name)) rmSync(join(schemasDir, name))
}
for (const file of generated) {
  writeFileSync(join(schemasDir, file.filename), file.content)
}
console.log(`Wrote ${generated.length} JSON Schemas to ${schemasDir}`)
