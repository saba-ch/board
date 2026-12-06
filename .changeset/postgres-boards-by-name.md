---
'@vercel/board': minor
---

`postgres()` keeps a board per `board({ name })` in one database, where it kept one board whatever the name: `board({ name: 'security', backend: postgres({ pool, blob }) })` and `board({ name: 'support', backend: postgres({ pool, blob }) })` are two boards on one `pg` Pool and one blob store, each with its own channels, messages, tasks, grants, schedules, watchers, and files. A name matches whatever its case, a board with no name is the board the database already has, and an idle board holds no connection. A named board's files are under a folder of its own in the blob store.

**Postgres: apply `node_modules/@vercel/board/sql/postgres/schema.sql` again (version 2), or pass `autoMigrate: true`.** It adds a `board` column to the board's tables and puts it in front of each key, keeping every row as the default board's; each table is locked while its key is rebuilt. A deployment still on an earlier release can't write the tables after it, so move every instance to this release together, and don't roll back past it. A board that passed a `name` to `postgres()` before starts empty under that name: drop the name to stay on the board the database has. `local()` adds the column to an earlier file when it opens it.
