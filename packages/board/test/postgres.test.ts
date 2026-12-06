import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { http } from '../src/backend-http/index.ts'
import { oidcTokens } from '../src/access/index.ts'
import { conformance } from '../src/conformance/index.ts'
import { postgres, type Scheduler } from '../src/backend-postgres/index.ts'
import { parseSchema, schemaBody, SCHEMA_VERSION_KEY, stampedSchema } from '../src/store/postgres-db.ts'
import { POSTGRES_SCHEMA } from '../src/store/postgres-schema.generated.ts'
import { vercelQueues } from '../src/backend-postgres/scheduler-vercel.ts'
import { boardScheduler } from '../src/scheduler/vercel.ts'
import { fakeQueue } from './queue.ts'
import { memoryBlob } from '../src/server/blob.ts'
import { signingBlob } from './signing-blob.ts'
import { bearer, board, BOARD_URL, personToken } from './harness.ts'
import { caller, deploymentToken, testAuth, testLocal } from './tokens.ts'
import { freshPool, freshPoolWithTables, POSTGRES, SCHEMA, TEST_DATABASE_URL } from './postgres-harness.ts'
import type { PgPool } from '../src/store/postgres-db.ts'
import type { BoardOptions } from '../src/server/board.ts'
import type { BoardEventView } from '../src/api/routes.ts'
import pg from 'pg'

const closers: (() => Promise<void>)[] = []
afterAll(async () => {
  await Promise.all(closers.map((close) => close()))
})

/** A board on `backend`, whose tokens come from the local test issuer, as `localBoard()`'s do. */
const on = (backend: ReturnType<typeof postgres>, options: Pick<BoardOptions, 'name' | 'watch'> = {}) =>
  board({ ...options, backend, authenticate: oidcTokens({ ...testAuth, local: testLocal }), url: BOARD_URL })

/** A handle on the board behind `fetch`, as `vb conformance` checks it, with `token`'s credentials. */
const over = (fetch: (request: Request) => Promise<Response>, token: () => Promise<string>) =>
  board({ backend: http(BOARD_URL, { fetch: bearer((input, init) => fetch(new Request(input, init)), token) }) }).as(null)

/** How many of board's and A2's tables the database has. */
async function tables(pool: PgPool) {
  const { rows } = await pool.query("select count(*)::int as n from pg_tables where schemaname = 'public' and (tablename like 'board_%' or tablename like 'a2_%')")
  return Number(rows[0]!.n)
}

describe("postgres()'s schema.sql", () => {
  it("is the bundled A2 release's schema.sql, then board's tables: run scripts/postgres-schema.ts after changing either", () => {
    const a2 = readFileSync(join(import.meta.dirname, '..', 'node_modules', 'experimental-a2', 'sql', 'postgres', 'schema.sql'), 'utf8')
    expect(SCHEMA).toBe(stampedSchema(schemaBody(a2), POSTGRES_SCHEMA.version).sql)
    expect(POSTGRES_SCHEMA).toEqual(stampedSchema(schemaBody(a2), POSTGRES_SCHEMA.version))
    expect(SCHEMA).toContain(a2.trimEnd())
    expect(SCHEMA).toContain('create table if not exists board_messages')
  })
})

/** The schema the last release shipped: what a database that upgrades to this one has. */
const RELEASED = readFileSync(join(import.meta.dirname, 'postgres-schema-released.sql'), 'utf8')

describe("postgres()'s schema.sql over releases", () => {
  it('only adds to the last release\'s: a drop or rename goes over two releases, so a deployment still on the last one keeps working', () => {
    const released = new Set(RELEASED.split('\n').map((line) => line.trim()))
    const added = SCHEMA.split('\n').map((line) => line.trim()).filter((line) => !released.has(line))
    expect(added.filter((line) => /\b(drop\s+(table|column)|rename)\b/i.test(line))).toEqual([])
  })

  it("is the last release's version when its statements match, and one more when they don't", () => {
    const released = parseSchema(RELEASED)
    const current = parseSchema(SCHEMA)
    expect(current.version).toBe(current.body === released.body ? released.version : released.version + 1)
  })

  it("keeps a board's threads when autoMigrate applies it over the last release's, as the default board's", async () => {
    const pool = await freshPool()
    await pool.query(RELEASED)
    await pool.query(readFileSync(join(import.meta.dirname, 'postgres-board-released.sql'), 'utf8'))
    const root = '2'

    const after = postgres({ blob: memoryBlob(), pool, autoMigrate: true })
    const team = on(after)
    // A board with a name, on the tables the upgrade changed: none of the default board's rows are its own.
    const named = postgres({ blob: memoryBlob(), pool })
    const security = on(named, { name: 'security' })
    try {
      const before = await team.thread(root)
      expect([before.message.text, ...before.replies.map((m) => m.text)]).toEqual(['before the upgrade', 'a reply before it'])
      expect((await team.threads({ label: { kind: 'bug' } })).threads.map((t) => t.message.id)).toEqual([root])
      await team.reply(root, 'after the upgrade')
      expect((await pool.query('select value from board_meta where key = $1', [SCHEMA_VERSION_KEY])).rows).toEqual([{ value: String(POSTGRES_SCHEMA.version) }])
      expect((await security.threads()).threads).toEqual([])
      // Under a post ID the default board has too, which the last release's tables kept to one message.
      await team.post('ops', { text: 'on the default board', id: 'landed' })
      expect((await security.post('dev', { text: "security's own", id: 'landed' })).id).toBe(root)
      expect((await security.posted('landed')).text).toBe("security's own")
      // Applied again, by hand or by a deploy's migration step, it changes nothing.
      await pool.query(SCHEMA)
      expect((await team.channel('dev').messages()).messages.map((m) => m.text)).toEqual(['before the upgrade', 'a reply before it', 'after the upgrade'])
      expect((await security.channel('dev').messages()).messages.map((m) => m.text)).toEqual(["security's own"])
    } finally {
      await Promise.all([after.close(), named.close()])
    }
  }, 20_000)
})

describe(`postgres(), on ${POSTGRES}`, () => {
  it('passes the whole conformance kit, schedules, tasks, and files included', async () => {
    const backend = postgres({ blob: memoryBlob(), pool: await freshPoolWithTables() })
    const team = on(backend)
    try {
      const withHeaders = (headers: Record<string, string>) =>
        over((request) => {
          for (const [name, value] of Object.entries(headers)) request.headers.set(name, value)
          return team.fetch(request)
        }, () => personToken())
      const report = await conformance(over(team.fetch, () => personToken()), { withHeaders })
      // What local() skips too: a viewer's cap and an app, which it has neither of, a member under a lock, and grants across teams.
      expect(report.checks.filter((check) => check.status !== 'passed').map((check) => [check.status, check.name])).toEqual([
        ['skipped', 'caps a person by their team role, so a viewer reads but neither posts nor manages'],
        ['skipped', 'names an app by its slug or client ID, keeps it by client ID, and every app as a group'],
        ['skipped', 'lets a member grant on a pattern after a lock under it'],
        ['skipped', 'lets a project on another team in, in its environments'],
      ])
      expect([...new Set(report.checks.map((check) => check.group))]).toEqual(['core', 'paging', 'search', 'schedules', 'tasks', 'grants', 'schemas', 'attachments', 'watchers', 'sync'])
    } finally {
      await backend.close()
    }
  }, 120_000)

  it('shares one board, files included, between instances on one database and store, and across restarts', async () => {
    const pool = await freshPoolWithTables()
    const blob = memoryBlob()
    // Two instances at once, as two serverless functions would be, on one database and one store.
    const [one, two] = [postgres({ blob, pool }), postgres({ blob, pool })]
    const [first, second] = [on(one), on(two)]
    const [shot, posted] = await Promise.all([first.upload({ data: new TextEncoder().encode('pixels'), name: 'shot.txt' }), second.post('dev', 'from the second')])
    const reply = await first.reply(posted.id, { text: 'from the first', attachments: [shot] })
    expect((await second.thread(posted.id)).replies.map((m) => m.text)).toEqual(['from the first'])
    await Promise.all([one.close(), two.close()])

    const again = postgres({ blob, pool })
    const restarted = on(again)
    try {
      expect((await restarted.channel('dev').messages()).messages.map((m) => m.text)).toEqual(['from the second', 'from the first'])
      expect(await (await restarted.download(reply.attachments[0]!.id)).text()).toBe('pixels')
    } finally {
      await again.close()
    }
  })

  it("on Vercel, sends a scheduled message that came due while no instance ran, once the next one starts", async () => {
    // Each instance of a deployment arms its pending sends again on its first call.
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_postgres_test')
    const pool = await freshPoolWithTables()
    const before = postgres({ blob: memoryBlob(), pool })
    const first = on(before)
    const root = (await first.post('dev', 'deploy')).id
    await first.schedule({ re: root }, { text: 'did it land?', in: '1s' })
    // Long enough for this instance to arm it: closed any sooner, the schedule is left unarmed, and
    // the next instance arms it as a new one, whether or not it takes over.
    await new Promise((resolve) => setTimeout(resolve, 500))
    await before.close()
    // Past its time, with nothing running.
    await new Promise((resolve) => setTimeout(resolve, 1500))

    const after = postgres({ blob: memoryBlob(), pool })
    const next = on(after)
    try {
      await vi.waitFor(async () => expect((await next.thread(root)).replies.map((m) => m.text)).toEqual(['did it land?']), { timeout: 10_000 })
    } finally {
      await after.close()
      vi.unstubAllEnvs()
    }
  }, 20_000)

  it('on Vercel with timers in the process, every new instance arms what is pending, since the last one took its timers with it', async () => {
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_postgres_restarts')
    const pool = await freshPoolWithTables()
    try {
      const first = postgres({ blob: memoryBlob(), pool })
      const one = on(first)
      const root = (await one.post('dev', 'deploy')).id
      await one.schedule({ re: root }, { text: 'did it land?', in: '2s' })
      // Long enough for this instance to arm it, so what's left for the others is a timer that died.
      await new Promise((resolve) => setTimeout(resolve, 500))
      await first.close()
      // An instance that starts, arms it, and stops before it's due.
      const second = postgres({ blob: memoryBlob(), pool })
      await on(second).thread(root)
      await new Promise((resolve) => setTimeout(resolve, 200))
      await second.close()

      const third = postgres({ blob: memoryBlob(), pool })
      const three = on(third)
      try {
        await vi.waitFor(async () => expect((await three.thread(root)).replies.map((m) => m.text)).toEqual(['did it land?']), { timeout: 10_000 })
      } finally {
        await third.close()
      }
    } finally {
      vi.unstubAllEnvs()
    }
  }, 20_000)

  it('says which file to apply to a database without its tables, and leaves a pool of yours open', async () => {
    const pool = await freshPool()
    const bare = postgres({ blob: memoryBlob(), pool })
    await expect(on(bare).post('dev', 'hello')).rejects.toThrow("postgres: board's tables aren't in this database: apply node_modules/@vercel/board/sql/postgres/schema.sql")
    await bare.close()
    expect(await tables(pool)).toBe(0)

    await pool.query(SCHEMA)
    const applied = postgres({ blob: memoryBlob(), pool })
    expect((await on(applied).post('dev', 'hello')).text).toBe('hello')
    await applied.close()
    expect((await pool.query('select 1 as one')).rows).toEqual([{ one: 1 }])
  })

  it('with autoMigrate, applies schema.sql to a database without it, once for instances that start together', async () => {
    const pool = await freshPool()
    const [one, two] = [postgres({ blob: memoryBlob(), pool, autoMigrate: true }), postgres({ blob: memoryBlob(), pool, autoMigrate: true })]
    try {
      const [a, b] = await Promise.all([on(one).post('dev', 'one'), on(two).post('dev', 'two')])
      expect([a.text, b.text]).toEqual(['one', 'two'])
      expect(await tables(pool)).toBeGreaterThan(0)
      expect((await pool.query('select value from board_meta where key = $1', [SCHEMA_VERSION_KEY])).rows).toEqual([{ value: String(POSTGRES_SCHEMA.version) }])
    } finally {
      await Promise.all([one.close(), two.close()])
    }
  }, 20_000)

  it('with autoMigrate, applies schema.sql again when the database has another release\'s, and keeps its data', async () => {
    const pool = await freshPoolWithTables()
    const first = postgres({ blob: memoryBlob(), pool })
    const root = await on(first).post('dev', 'kept')
    await first.close()
    await pool.query("update board_meta set value = '0' where key = $1", [SCHEMA_VERSION_KEY])

    const migrating = postgres({ blob: memoryBlob(), pool, autoMigrate: true })
    try {
      expect((await on(migrating).thread(root.id)).message.text).toBe('kept')
      expect((await pool.query('select value from board_meta where key = $1', [SCHEMA_VERSION_KEY])).rows).toEqual([{ value: String(POSTGRES_SCHEMA.version) }])
    } finally {
      await migrating.close()
    }
  }, 20_000)

  it("leaves a later release's tables alone, and an earlier release's file never moves the version back", async () => {
    const pool = await freshPoolWithTables()
    const later = String(POSTGRES_SCHEMA.version + 1)
    await pool.query('update board_meta set value = $2 where key = $1', [SCHEMA_VERSION_KEY, later])
    await pool.query(SCHEMA)
    const version = async () => (await pool.query('select value from board_meta where key = $1', [SCHEMA_VERSION_KEY])).rows
    expect(await version()).toEqual([{ value: later }])
    const backend = postgres({ blob: memoryBlob(), pool, autoMigrate: true })
    try {
      expect(await backend.tables()).toEqual({ applied: POSTGRES_SCHEMA.version + 1, current: POSTGRES_SCHEMA.version })
      expect((await on(backend).post('dev', 'on a later schema')).text).toBe('on a later schema')
      expect(await version()).toEqual([{ value: later }])
    } finally {
      await backend.close()
    }
  }, 20_000)

  it("without autoMigrate, refuses an earlier release's tables up front, naming board's file", async () => {
    const pool = await freshPoolWithTables()
    await pool.query("update board_meta set value = '0' where key = $1", [SCHEMA_VERSION_KEY])
    const backend = postgres({ blob: memoryBlob(), pool })
    try {
      await expect(on(backend).post('dev', 'hello')).rejects.toThrow(`postgres: board's tables in this database are from an earlier release (version 0, this one needs ${POSTGRES_SCHEMA.version}): apply node_modules/@vercel/board/sql/postgres/schema.sql`)
    } finally {
      await backend.close()
    }
  })

  it('says which schema a database has, and migrates it when asked, without opening the board', async () => {
    const pool = await freshPool()
    const backend = postgres({ blob: memoryBlob(), pool })
    try {
      expect(await backend.tables()).toEqual({ applied: null, current: POSTGRES_SCHEMA.version })
      await expect(on(backend).post('dev', 'too soon')).rejects.toThrow("board's tables aren't in this database")
      await backend.migrate()
      expect(await backend.tables()).toEqual({ applied: POSTGRES_SCHEMA.version, current: POSTGRES_SCHEMA.version })
      const after = postgres({ blob: memoryBlob(), pool })
      expect((await on(after).post('dev', 'after')).text).toBe('after')
      await after.close()
    } finally {
      await backend.close()
    }
  }, 20_000)

  it('keeps files in its blob store, not in the database', async () => {
    const pool = await freshPoolWithTables()
    const store = memoryBlob()
    const backend = postgres({ pool, blob: store })
    const team = on(backend)
    try {
      const file = await team.upload({ data: new TextEncoder().encode('kept in the store'), name: 'note.txt' })
      expect(await (await team.download(file.id)).text()).toBe('kept in the store')
      expect(await store.get(`board/attachments/${file.id}`)).not.toBeNull()
      expect((await pool.query("select to_regclass('board_files') is null as none")).rows).toEqual([{ none: true }])
    } finally {
      await backend.close()
    }
  }, 20_000)

  it('takes a file over 4 MB with a blob store that signs uploads, and refuses it without one', async () => {
    const big = { data: new Uint8Array(5 * 1024 * 1024).fill(7), name: 'big.bin' }
    const onDatabase = postgres({ blob: memoryBlob(), pool: await freshPoolWithTables() })
    const plain = on(onDatabase)
    const signing = postgres({ pool: await freshPoolWithTables(), blob: await signingBlob(closers) })
    const signed = on(signing)
    try {
      await expect(over(plain.fetch, () => personToken()).upload(big)).rejects.toMatchObject({ code: 'no_direct_uploads' })
      expect((await over(signed.fetch, () => personToken()).upload(big)).size).toBe(big.data.byteLength)
    } finally {
      await Promise.all([onDatabase.close(), signing.close()])
    }
  }, 30_000)

  it("sends what's scheduled through the scheduler it's given, delivered to its scheduler route", async () => {
    const queue = fakeQueue()
    const scheduler = boardScheduler(queue.scheduler)
    const backend = postgres({ blob: memoryBlob(), pool: await freshPoolWithTables(), scheduler })
    const team = on(backend)
    try {
      const root = (await team.post('dev', 'deploy')).id
      await team.schedule({ re: root }, { text: 'did it land?', in: '1s' })
      // Nothing runs it in this process: the queue holds it until it's due.
      await new Promise((resolve) => setTimeout(resolve, 1200))
      expect((await team.thread(root)).replies).toEqual([])
      await vi.waitFor(async () => {
        await queue.fire(scheduler)
        expect((await team.thread(root)).replies.map((m) => m.text)).toEqual(['did it land?'])
      }, { timeout: 10_000 })
    } finally {
      await backend.close()
    }
  }, 20_000)

  it('serves one board per scheduler, and its route says so when it serves none yet', async () => {
    const scheduler = vercelQueues({ topic: 'board' })
    expect((await scheduler(new Request('https://queue.test/', { method: 'POST' }))).status).toBe(500)
    postgres({ blob: memoryBlob(), scheduler })
    expect(() => postgres({ blob: memoryBlob(), scheduler })).toThrow('this scheduler already serves a board')
  })

  it("takes vercelQueues() on a topic the scheduler route's trigger can name", () => {
    expect(() => postgres({ blob: memoryBlob(), scheduler: vercelQueues({ topic: 'board' }) })).not.toThrow()
    expect(() => vercelQueues({ topic: 'board scheduler' })).toThrow('vercelQueues() topic must match [A-Za-z0-9_-]+')
  })

  it('outlives a connection the server ends while the board holds it, and answers the next call', async () => {
    const inner = await freshPoolWithTables()
    // The next connection the board takes ends under its first statement after `begin`, as a restart or
    // a failover ends one: a `pg` client says so with an 'error' event, and the statement fails.
    let ending = false
    const pool: PgPool = {
      query: (text, values) => inner.query(text, values),
      end: () => inner.end(),
      async connect() {
        const client = await inner.connect()
        const emitter = new EventEmitter()
        return Object.assign(emitter, {
          async query(text: string, values?: unknown[]) {
            if (!ending || /^begin/i.test(text)) return client.query(text, values)
            ending = false
            const gone = new Error('Connection terminated unexpectedly')
            await new Promise<void>((resolve) =>
              setImmediate(() => {
                resolve()
                emitter.emit('error', gone)
              }),
            )
            throw gone
          },
          release: () => client.release(),
        })
      },
    }
    const uncaught: unknown[] = []
    const heard = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', heard)
    const backend = postgres({ blob: memoryBlob(), pool })
    const team = on(backend)
    try {
      const root = await team.post('dev', 'before')
      // A list holds a connection for its snapshot, and fails with it.
      ending = true
      await expect(team.threads({ channel: 'dev' })).rejects.toThrow()
      // A write holds one for its transaction: whether it lands or fails, the connection ended under it.
      ending = true
      await team.reply(root.id, 'cut off').catch(() => {})
      expect(ending).toBe(false)
      await new Promise((resolve) => setImmediate(resolve))
      expect(uncaught).toEqual([])
      expect((await team.reply(root.id, 'after')).text).toBe('after')
      expect((await team.thread(root.id)).replies.map((m) => m.text)).toContain('after')
    } finally {
      process.off('uncaughtException', heard)
      await backend.close()
    }
  }, 20_000)

  // On a server every connection would need the role; PGlite's one connection takes it once.
  it.skipIf(!!TEST_DATABASE_URL)("tells a role that didn't apply schema.sql what to grant it, not to apply the file again", async () => {
    const pool = await freshPoolWithTables()
    await pool.query('create role board_app')
    await pool.query('grant select, insert, update, delete on all tables in schema public to board_app')
    await pool.query('set role board_app')
    const limited = postgres({ blob: memoryBlob(), pool })
    await expect(on(limited).post('dev', 'hello')).rejects.toThrow(/this database role can't use board's tables: grant it select, insert, update, and delete on them and execute on function a2_batch\(text\[\], jsonb\)/)
    await limited.close()

    await pool.query('reset role')
    await pool.query('grant execute on function a2_batch(text[], jsonb) to board_app')
    await pool.query('set role board_app')
    const granted = postgres({ blob: memoryBlob(), pool })
    try {
      expect((await on(granted).post('dev', 'hello')).text).toBe('hello')
    } finally {
      await granted.close()
      await pool.query('reset role')
    }
  }, 20_000)

  it.skipIf(!TEST_DATABASE_URL)("migrates a database the board can't open yet, while calls to it keep failing", async () => {
    const empty = await freshPool()
    const { rows } = await empty.query('select current_database() as name')
    const url = new URL(TEST_DATABASE_URL!)
    url.pathname = `/${String(rows[0]!.name)}`
    const backend = postgres({ blob: memoryBlob(), connectionString: url.toString() })
    const team = on(backend)
    try {
      // Callers keep asking a board whose tables aren't there, as a live board's do after an upgrade
      // that changed them: each is refused, and none of them may take the page's connection with it.
      let asking = true
      const callers = Array.from({ length: 4 }, async () => {
        while (asking) await team.post('dev', 'too soon').catch(() => {})
      })
      try {
        for (let i = 0; i < 30; i++) expect(await backend.tables()).toEqual({ applied: null, current: POSTGRES_SCHEMA.version })
        await backend.migrate()
        expect(await backend.tables()).toEqual({ applied: POSTGRES_SCHEMA.version, current: POSTGRES_SCHEMA.version })
      } finally {
        asking = false
        await Promise.all(callers)
      }
      expect((await team.post('dev', 'after')).text).toBe('after')
    } finally {
      await backend.close()
    }
  }, 30_000)

  it('registers the same watchers once, however many instances register them', async () => {
    const pool = await freshPoolWithTables()
    for (let instance = 0; instance < 3; instance++) {
      // A deployment registers its watchers on each instance's first use: the same ones again write nothing.
      const backend = postgres({ pool, blob: memoryBlob() })
      const v0 = caller(on(backend).fetch, await deploymentToken('v0', 'prj_v0', 'production'))
      expect((await v0('POST', '/watchers', { watch: { fix: { tail: 'dev' } } })).status).toBe(200)
      await backend.close()
    }
    const { rows } = await pool.query("select count(*)::int as registered from a2_events where event_type = 'watchers.registered'")
    expect(rows).toEqual([{ registered: 1 }])
  }, 20_000)

  it.skipIf(!TEST_DATABASE_URL)('makes a pool from its connection string, and ends it when it closes', async () => {
    const pool = await freshPoolWithTables()
    const { rows } = await pool.query('select current_database() as name')
    const url = new URL(TEST_DATABASE_URL!)
    url.pathname = `/${String(rows[0]!.name)}`
    const backend = postgres({ blob: memoryBlob(), connectionString: url.toString() })
    expect((await on(backend).post('dev', 'hello')).text).toBe('hello')
    await backend.close()
  })

  it('says it has no database when it has no connection string', async () => {
    const backend = postgres({ blob: memoryBlob(), connectionString: '' })
    await expect(on(backend).post('dev', 'hello')).rejects.toThrow(/no database: pass connectionString, or set DATABASE_URL/)
    await backend.close()
  })
})

describe(`postgres() with several boards in one database, on ${POSTGRES}`, () => {
  /** Boards on one pool and one blob store, one `postgres()` each: `null` is the default board. */
  async function boards<const Names extends readonly (string | null)[]>(names: Names, watch: (name: string | null) => BoardOptions['watch'] = () => undefined) {
    const pool = await freshPoolWithTables()
    const blob = memoryBlob()
    const backends = names.map(() => postgres({ blob, pool }))
    const teams = names.map((name, i) => on(backends[i]!, { ...(name === null ? {} : { name }), watch: watch(name) }))
    return { teams: teams as { [K in keyof Names]: ReturnType<typeof on> }, backends, close: () => Promise.all(backends.map((backend) => backend.close())) }
  }
  const texts = (page: { messages: { text: string }[] }) => page.messages.map((m) => m.text)

  it('keeps a board per name: each reads its own messages, threads, labels, channels, and people, under the same channel names and message IDs', async () => {
    const { teams: [a, b, unnamed], close } = await boards(['a', 'b', null])
    try {
      // The same channel, the same post ID, and so the same message ID, on each.
      const [inA, inB, inUnnamed] = await Promise.all([a, b, unnamed].map((team, i) => team.post('general', { text: `hello from ${'ab-'[i]} @sam`, id: 'first' })))
      expect([inB!.id, inUnnamed!.id]).toEqual([inA!.id, inA!.id])
      await a.reply(inA!.id, 'a reply on a')
      await a.label(inA!.id, { set: { kind: 'bug' } })
      await a.post('only-a', 'elsewhere')
      await over(b.fetch, () => personToken()).post('general', 'a person on b')

      expect(texts(await a.channel('general').messages())).toEqual(['hello from a @sam', 'a reply on a'])
      expect(texts(await b.channel('general').messages())).toEqual(['hello from b @sam', 'a person on b'])
      expect(texts(await unnamed.channel('general').messages())).toEqual(['hello from - @sam'])
      expect((await unnamed.threads()).threads.map((t) => [t.replies, t.last])).toEqual([[0, null]])
      expect((await a.posted('first')).text).toBe('hello from a @sam')
      expect((await b.posted('first')).text).toBe('hello from b @sam')
      const thread = await b.thread(inA!.id)
      expect([thread.message.text, thread.replies]).toEqual(['hello from b @sam', []])
      for (const [team, found] of [[a, ['hello from a @sam']], [b, []], [unnamed, []]] as const) {
        expect((await team.threads({ label: { kind: 'bug' } })).threads.map((t) => t.message.text)).toEqual(found)
        expect((await team.threads({ text: 'reply on a' })).threads.map((t) => t.message.text)).toEqual(found)
      }
      expect((await b.threads({ mentions: 'sam' })).threads.map((t) => t.message.text)).toEqual(['hello from b @sam'])
      expect((await a.channels()).channels.map((channel) => channel.path).sort()).toEqual(['general', 'only-a'])
      expect((await b.channels()).channels.map((channel) => channel.path)).toEqual(['general'])
      const people = async (team: typeof a) => (await team.actors()).filter((actor) => actor.kind === 'person').length
      expect([await people(a), await people(b), await people(unnamed)]).toEqual([0, 1, 0])
    } finally {
      await close()
    }
  }, 30_000)

  it("keeps each board's tasks, schedules, files, grants, and schemas to itself", async () => {
    const { teams: [a, b], close } = await boards(['a', 'b'])
    try {
      const { task } = await a.tasks.create('work', 'fix the build')
      expect(await b.tasks.claim({ channel: 'work' })).toBeNull()
      expect((await b.tasks.list()).tasks).toEqual([])
      expect((await a.tasks.claim({ channel: 'work' }))?.task.id).toBe(task.id)

      const root = await a.post('general', 'deploy')
      const onB = await b.post('general', 'deploy')
      await a.schedule({ re: root.id }, { text: 'did it land?', in: '1s' })
      expect((await a.schedules()).map((schedule) => schedule.text)).toEqual(['did it land?'])
      expect(await b.schedules()).toEqual([])
      // Both due at once: each sends its own, on its own thread.
      await b.schedule({ re: onB.id }, { text: 'did it land on b?', in: '1s' })
      await vi.waitFor(async () => {
        expect((await a.thread(root.id)).replies.map((m) => m.text)).toEqual(['did it land?'])
        expect((await b.thread(onB.id)).replies.map((m) => m.text)).toEqual(['did it land on b?'])
      }, { timeout: 10_000 })
      expect(texts(await b.channel('general').messages())).toEqual(['deploy', 'did it land on b?'])

      const file = await a.upload({ data: new TextEncoder().encode('pixels'), name: 'shot.txt' })
      expect(await (await a.download(file.id)).text()).toBe('pixels')
      await expect(b.download(file.id)).rejects.toMatchObject({ status: 404 })
      await expect(b.post('general', { text: "a's file", attachments: [file.id] })).rejects.toThrow()

      const grants = async (team: typeof a) => (await team.grants()).map((grant) => grant.id)
      const before = await grants(b)
      await a.createGrant({ principals: [{ kind: 'user', userId: 'u_x' }], can: { 'vault/': 'all' } })
      expect((await grants(a)).length).toBe(before.length + 1)
      expect(await grants(b)).toEqual(before)
      await a.createSchema({ name: 'sandbox', version: 1, schema: { type: 'object' } })
      expect((await a.schemas()).map((schema) => schema.id)).toContain('sandbox@1')
      expect((await b.schemas()).map((schema) => schema.id)).not.toContain('sandbox@1')
    } finally {
      await close()
    }
  }, 30_000)

  it("answers each board's events with its own, and a wait only for them", async () => {
    const { teams: [a, b], close } = await boards(['a', 'b'])
    try {
      await a.post('general', 'on a')
      const { cursor } = await b.poll({ wait: 0 })
      expect((await b.poll({ after: '0' })).events).toEqual([])
      // A post on another board doesn't end the wait, and one on its own does.
      const waiting = b.wait({ after: cursor }, { timeout: '20s' })
      await a.post('general', 'on a again')
      await new Promise((resolve) => setTimeout(resolve, 1000))
      await b.post('general', 'on b')
      expect(await waiting).toMatchObject({ type: 'message.posted', message: { text: 'on b' } })
      expect((await a.poll({ after: '0' })).events.map((event) => ('message' in event ? event.message?.text : null))).toEqual(['on a', 'on a again'])
    } finally {
      await close()
    }
  }, 30_000)

  it("runs a board's watchers on that board's events only, a match another board's instance left to retry included", async () => {
    const ran: BoardEventView[] = []
    let failed = 0
    // Both boards name their watcher the same: a's fails, b's records what it ran on.
    const { teams: [a, b], backends, close } = await boards(['a', 'b'], (name) => ({
      triage: { tail: 'general', run: ({ event }) => (name === 'a' ? Promise.reject(new Error(`failed ${++failed}`)) : void ran.push(event)) },
    }))
    const ranOn = () => ran.map((event) => ('message' in event ? event.message?.text : null))
    try {
      await b.post('general', 'on b')
      await vi.waitFor(() => expect(ranOn()).toEqual(['on b']), { timeout: 10_000 })
      // a's instance stops with its match still to retry, and the retry comes due.
      await a.post('general', 'on a')
      await vi.waitFor(() => expect(failed).toBe(1), { timeout: 10_000 })
      await backends[0]!.close()
      await new Promise((resolve) => setTimeout(resolve, 1500))
      await b.post('general', 'on b again')
      await vi.waitFor(() => expect(ranOn()).toContain('on b again'), { timeout: 10_000 })
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(ranOn()).toEqual(['on b', 'on b again'])
    } finally {
      await close()
    }
  }, 30_000)

  it('matches a name whatever its case, as local() does', async () => {
    const { teams: [written, read], close } = await boards(['Security', ' security'])
    try {
      await written.post('general', 'hello')
      expect(texts(await read.channel('general').messages())).toEqual(['hello'])
    } finally {
      await close()
    }
  })

  it('passes the whole conformance kit on a named board, beside another board with messages of its own', async () => {
    const { teams: [other, team], close } = await boards([null, 'security'])
    try {
      await other.post('dev', 'on the default board')
      const withHeaders = (headers: Record<string, string>) =>
        over((request) => {
          for (const [name, value] of Object.entries(headers)) request.headers.set(name, value)
          return team.fetch(request)
        }, () => personToken())
      const report = await conformance(over(team.fetch, () => personToken()), { withHeaders })
      // The same four the default board skips.
      expect(report.checks.filter((check) => check.status !== 'passed').map((check) => check.status)).toEqual(['skipped', 'skipped', 'skipped', 'skipped'])
      expect([...new Set(report.checks.map((check) => check.group))]).toEqual(['core', 'paging', 'search', 'schedules', 'tasks', 'grants', 'schemas', 'attachments', 'watchers', 'sync'])
      expect(texts(await other.channel('dev').messages())).toEqual(['on the default board'])
    } finally {
      await close()
    }
  }, 120_000)

  // PGlite has one connection, whoever asks: only a server can show how many a pool opens.
  it.skipIf(!TEST_DATABASE_URL)('holds no connection per board: fifty named boards, idle, stay within one pool of five', async () => {
    // A pool of its own on a fresh database, so every connection the database has is one of its five.
    const pool = new pg.Pool({ ...((await freshPool()) as unknown as pg.Pool).options, max: 5 })
    await pool.query(SCHEMA)
    const blob = memoryBlob()
    const backends = Array.from({ length: 50 }, () => postgres({ blob, pool: pool as unknown as PgPool }))
    try {
      const posted = await Promise.all(backends.map((backend, i) => on(backend, { name: `team-${i}` }).post('general', `from team ${i}`)))
      expect(new Set(posted.map((message) => message.id)).size).toBe(1)
      // Once what each post set off has run.
      await new Promise((resolve) => setTimeout(resolve, 2000))
      const { rows } = await pool.query('select count(*)::int as open from pg_stat_activity where datname = current_database()')
      expect(rows[0]!.open).toBeGreaterThan(0)
      expect(rows[0]!.open).toBeLessThanOrEqual(5)
    } finally {
      await Promise.all(backends.map((backend) => backend.close()))
      await pool.end()
    }
  }, 60_000)
})
