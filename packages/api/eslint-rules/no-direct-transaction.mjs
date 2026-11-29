/**
 * Disallows calling `.transaction(...)` directly in `src/lib` and `src/routes`.
 *
 * Synchronous `database.transaction(...)` / `sqlite.transaction(...)` calls bypass the
 * per-connection lock and AsyncLocalStorage nesting in `src/db/write-transaction.ts`.
 * Use `withWriteTransaction` (or `withRolledBackTransaction`) instead.
 */

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow direct .transaction(...) calls in src/lib and src/routes; use withWriteTransaction instead',
    },
    messages: {
      directTransaction:
        'Do not call .transaction(...) directly in src/lib or src/routes. Use withWriteTransaction (or withRolledBackTransaction) from src/db/write-transaction.ts so writes share the transaction lock.',
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node
        if (callee.type !== 'MemberExpression') return
        const isTransaction =
          (!callee.computed && callee.property.type === 'Identifier' && callee.property.name === 'transaction') ||
          (callee.computed && callee.property.type === 'Literal' && callee.property.value === 'transaction')
        if (!isTransaction) return

        context.report({ node, messageId: 'directTransaction' })
      },
    }
  },
}
