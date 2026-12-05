// A board on Postgres, which `@vercel/board/backend-postgres` exports: on the board's log and its
// engine, as `local()` is, with its log and tables in one database, which keeps a board per name.
import pg from 'pg'
import { a2 } from './a2.ts'
import type { Backend, BoardBinding, Caller, ProtocolMethods, Trust } from './backend.ts'
import type { BlobStore } from './blob.ts'
import { HttpError } from './errors.ts'
import { localFile } from './local.ts'
import { METHODS } from './routing.ts'
import { localScheduler } from '../scheduler/local.ts'
import { attachScheduler, engineScheduler, type Scheduler } from '../scheduler/vercel.ts'
import { appliedVersion, checkSchema, migrateSchema, ROLE_NEEDS, SCHEMA_FILE, TablesNotConfiguredError, type PgPool } from '../store/postgres-db.ts'
import { POSTGRES_SCHEMA } from '../store/postgres-schema.generated.ts'
import { postgresStore } from '../store/postgres.ts'

export type PostgresOptions = {
  /**
   * The database, as a connection string: `DATABASE_URL`, or else `POSTGRES_URL`, by default, which
   * a Postgres database connected to a Vercel project sets. Leave it out when you pass `pool`.
   */
  connectionString?: string
  /** A `pg` Pool you made, for a password from a callback, say. The board uses it and leaves it open. */
  pool?: PgPool
  /** Connections the pool it makes may open. Default 10. */
  max?: number
  /**
   * What runs the board's timers: scheduled messages, leases running out, and watchers' and sync's
   * retries. `vercelQueues()` from `@vercel/board/backend-postgres/scheduler-vercel`, mounted as
   * `POST` in a route of its own. Default: timers in this process.
   */
  scheduler?: Scheduler
  /**
   * Apply the package's `sql/postgres/schema.sql` on the first call when the database doesn't have
   * this release's: on a new database, and after an upgrade that changed it. Default false: apply
   * it yourself, before the deploy.
   */
  autoMigrate?: boolean
  /**
   * Where attachments' bytes live: `vercelBlob()` from `@vercel/board/backend-postgres/blob-vercel`,
   * or any `BlobStore`. A store that signs
   * uploads (`uploadUrl` and `head`) takes files up to 100 MB; one that doesn't, up to 4 MB.
   */
  blob: BlobStore
}

/** A board on Postgres. `close()` stops its timers and ends the pool it made. */
export type PostgresBackend = Backend & {
  /**
   * The version of `schema.sql` the database records (`applied`, null when it has none) and this
   * release's (`current`), for a page that says whether to migrate: a version only goes up, so
   * `applied < current` is behind, and `applied > current` is a later release's, which this one
   * reads and writes as it is. Doesn't open the board.
   */
  tables(): Promise<{ applied: number | null; current: number }>
  /** Applies this release's `schema.sql` when the database is behind it, as `autoMigrate` does, under the same lock. */
  migrate(): Promise<void>
  /** Stops its timers, and ends the pool if it made it. What's still to send stays in the database. */
  close(): Promise<void>
}



/** The Postgres error code among `error`'s causes: the log's store wraps what the driver threw. */
function sqlState(error: unknown): string | null {
  for (let current = error, depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const { code, cause } = current as { code?: unknown; cause?: unknown }
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code
    current = cause
  }
  return null
}

/**
 * What the log's store says of a database it can't use, in board's words: the file to apply is
 * board's, since the engine's own isn't installed, and a role that may not use the tables needs
 * grants, not the file again. Anything else is `error` as it came.
 */
function inBoardsWords(error: unknown): unknown {
  if ((error as { code?: unknown } | null)?.code !== 'STORE_NOT_CONFIGURED' || error instanceof TablesNotConfiguredError) return error
  if (sqlState(error) === '42501') return new HttpError(500, 'no_store', `postgres: ${ROLE_NEEDS}`)
  return new HttpError(500, 'no_store', `postgres: board's tables in this database are missing or from an earlier release: apply ${SCHEMA_FILE}`)
}

/** Why the database couldn't be reached or used, in a few words. */
const unreachable = (error: unknown) => String((error as { message?: unknown }).message ?? error).split('\n')[0]!

/** `blob`, with every key under `folder`. */
const blobUnder = (blob: BlobStore, folder: string): BlobStore => ({
  put: (key, data, contentType) => blob.put(`${folder}/${key}`, data, contentType),
  get: (key) => blob.get(`${folder}/${key}`),
  ...(blob.uploadUrl ? { uploadUrl: (key, options) => blob.uploadUrl!(`${folder}/${key}`, options) } : {}),
  ...(blob.head ? { head: (key) => blob.head!(`${folder}/${key}`) } : {}),
})

/**
 * A board on Postgres (`npm i pg`): its log and its tables in one database, which any number of
 * instances share, and its files in `blob`. Apply `sql/postgres/schema.sql` from the package first.
 * One database keeps a board per `board({ name })`, whatever its case and whatever `board({ team })`
 * says, each `postgres()` on the same `pool` and `blob`: a named board's files are under a folder of
 * its own there.
 */
export function postgres(options: PostgresOptions): PostgresBackend {
  let binding: BoardBinding | null = null
  let made: pg.Pool | null = null
  let opening: Promise<{ backend: ReturnType<typeof a2>; close(): Promise<void> }> | null = null

  function poolOf(): PgPool {
    if (options.pool) return options.pool
    if (made) return made as unknown as PgPool
    const connectionString = options.connectionString ?? process.env.DATABASE_URL ?? process.env.POSTGRES_URL
    if (!connectionString) throw new HttpError(500, 'no_store', 'postgres: no database: pass connectionString, or set DATABASE_URL')
    made = new pg.Pool({ connectionString, max: options.max ?? 10 })
    // A connection the server closes (a restart, a database that scales to zero) is reported here;
    // unheard, it ends the process. The query it cut off fails on its own.
    made.on('error', () => {})
    return made as unknown as PgPool
  }

  /** The board, opened on its first use: binding does no I/O. One that didn't open is tried again on the next call. */
  function open() {
    if (!binding) throw new Error("postgres: this backend isn't serving a board yet: pass it to board({ backend })")
    const bound = binding
    opening ??= (async () => {
      const pool = poolOf()
      try {
        // A database without the tables says which file to apply, before the first query that needs them.
        if (options.autoMigrate) await migrateSchema(pool, POSTGRES_SCHEMA)
        else await checkSchema(pool, POSTGRES_SCHEMA.version)
      } catch (error) {
        throw new HttpError(500, 'no_store', `postgres: ${unreachable(error)}`)
      }
      // Names match as `local()`'s do, whatever their case; the default board is `''`.
      const name = bound.name === null ? '' : bound.name.trim().normalize('NFC').toLowerCase()
      const store = postgresStore(pool, name)
      // Timers in this process, unless it's given a scheduler: what came due while no instance ran, the
      // next one on Vercel catches up on.
      const own = options.scheduler ? null : localScheduler()
      const backend = a2({ store, scheduler: own ?? engineScheduler(options.scheduler!), blob: name === '' ? options.blob : blobUnder(options.blob, localFile(name)), board: name })
      backend.bind(bound)
      return {
        backend,
        async close() {
          // Its timers first: one that fired after would run against a closed pool.
          own?.stop()
          await store.close()
        },
      }
    })()
    // The pool stays when the board can't open: tables() and migrate() are using it, to say what the
    // database lacks and to apply it, and close() ends it.
    opening.catch(() => {
      opening = null
    })
    return opening
  }

  /** The board, asked `ask`: what the log's store says of a database it can't use comes back in board's words. */
  const asked = async <T>(ask: (board: ReturnType<typeof a2>) => T | Promise<T>): Promise<T> => {
    try {
      return await ask((await open()).backend)
    } catch (error) {
      throw inBoardsWords(error)
    }
  }

  // The scheduler's route delivers here, opening the board first.
  if (options.scheduler) attachScheduler(options.scheduler, (request) => asked((board) => board.scheduler(request)))

  const methods = Object.fromEntries(
    METHODS.map((name) => [name, (caller: Caller, input: never, signal: AbortSignal) => asked((board) => (board[name] as (...args: unknown[]) => unknown)(caller, input, signal))]),
  ) as unknown as ProtocolMethods

  return {
    ...methods,
    routes: [],
    // The board lives here: board() lets its people and own deployments in by default.
    keeps: true,
    trust: {
      grants: () => asked((board) => board.trust.grants()),
    } satisfies Trust,
    bind(given: BoardBinding) {
      if (binding) throw new Error('postgres: this backend already serves a board: create one postgres() per board()')
      binding = given
    },
    tables: async () => ({ applied: await appliedVersion(poolOf()), current: POSTGRES_SCHEMA.version }),
    migrate: () => migrateSchema(poolOf(), POSTGRES_SCHEMA),
    async close() {
      const opened = opening
      opening = null
      const board = opened && (await opened.catch(() => null))
      await board?.close()
      const ending = made
      made = null
      await ending?.end()
    },
  }
}
