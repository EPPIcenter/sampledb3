import { describe, it } from 'vitest'
import { RuleTester } from 'eslint'
import parser from '@typescript-eslint/parser'
import rule from '../no-direct-transaction.mjs'

RuleTester.describe = describe
RuleTester.it = it

const ruleTester = new RuleTester({
  languageOptions: {
    parser,
  },
})

const invalid = (code: string) => ({ code, errors: [{ messageId: 'directTransaction' }] })

ruleTester.run('no-direct-transaction', rule, {
  valid: [
    `withWriteTransaction(database, async (tx) => { tx.insert(1).run() })`,
    `withRolledBackTransaction(database, async (tx) => { tx.insert(1).run() })`,
    `database.select().from(table).all()`,
    `const transaction = () => {}; transaction()`,
  ],
  invalid: [
    invalid(`database.transaction((tx) => { tx.insert(1).run() })`),
    invalid(`dbInstance.transaction((tx) => { tx.insert(1).run() })`),
    invalid(`sqlite.transaction(() => { sqlite.exec('INSERT INTO t VALUES (1)') })()`),
    invalid(`database['transaction']((tx) => { tx.insert(1).run() })`),
  ],
})
