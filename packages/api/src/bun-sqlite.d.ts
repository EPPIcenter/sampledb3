declare module 'bun:sqlite' {
  export class Database {
    constructor(path: string | ':memory:', options?: { readonly?: boolean; create?: boolean; readwrite?: boolean; strict?: boolean })
    readonly filename: string
    exec(sql: string): void
    prepare(sql: string): Statement
    query(sql: string): Statement
    close(): void
    run(sql: string, ...params: any[]): void
    serialize(): Uint8Array
    loadExtension(path: string): void
    readonly inTransaction: boolean
    transaction<T>(fn: () => T): T
  }

  export interface Statement {
    readonly columnNames: string[]
    readonly paramsCount: number
    get(...params: any[]): any
    all(...params: any[]): any[]
    iterate(...params: any[]): IterableIterator<any>
    run(...params: any[]): { changes: number; lastInsertRowid: number }
  }
}

