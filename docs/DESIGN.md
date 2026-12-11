# Quel - design

Quel is a desktop database client: a day-to-day workhorse for writing SQL
and browsing database structure, in the spirit of TablePlus with a touch of
the JetBrains database console. It is free to use. macOS comes first; Linux
and Windows follow when the stack allows.

This document records the decisions made before the first line of code and
the reasons behind them. It is the reference for the implementation plans
in `docs/plans/`.

## Goals

- **SQL editor**: syntax highlighting and schema-aware autocomplete; run
  the statement under the cursor, the selection, or the whole script.
- **Structure browser**: schemas, tables, views, columns, indexes, keys,
  constraints, functions and procedures - whatever each engine has.
- **Results**: a fast grid that pages through large results, several result
  tabs, and pinning to keep a result while running new queries.
- **Structure export**: the DDL of one object or a whole schema, viewed or
  saved to a file.
- **Diagrams**: ER diagrams of a schema's tables, exportable.
- **Safety**: a run policy per connection profile: never ask, ask before
  a statement that changes data or structure, ask before every query, or
  read-only.
- **Robust**: a runaway query can always be cancelled, a huge result never
  freezes the app, and a lost connection is reported, not fatal.

## Non-goals (for now)

- Inline cell editing that generates `UPDATE`s. It needs primary-key
  detection and change tracking, and it is the riskiest feature in this
  class of app; it comes after the read path is solid.
- Database administration: users, grants, server settings, monitoring.
- Visual query builders, schema migration tooling, data import wizards.
- Windows: let-go does not build for `GOOS=windows` yet.

## Engines, in priority order

| Priority | Engine | Driver (letgo-packages) | Notes |
|---|---|---|---|
| 1 | Redshift | `postgres` (pgx, pure Go) | Postgres wire protocol, its own catalog |
| 1 | SQLite | `sqlite` (modernc, pure Go) | a file, opened by path |
| 2 | PostgreSQL | `postgres` (pgx, pure Go) | |
| 2 | DuckDB | `duckdb` (cgo) | a file, or `:memory:` for a scratch database; done 2026-11-12 |
| later | Redis | `go-redis` (new package) | a key browser, not a SQL client |

Redshift and SQLite are the first targets. Postgres comes almost free once
Redshift works (same driver, a different catalog). DuckDB is cgo and adds
about 75 MB to the binary. Wails is cgo already, so on macOS the cost is
size. On Linux every build, server mode included, now runs with
`CGO_ENABLED=1` and needs a C compiler and the GTK4/WebKitGTK headers: a
few Wails packages build on `linux && cgo` without a `!server` guard. CI
installs them. Through DuckDB's own SQL (`select * from 'data.csv'`,
`read_json_auto(...)`), a DuckDB profile also queries CSV, JSON and
Parquet files in place.

## Stack

| Layer | Choice |
|---|---|
| Language | [let-go](https://github.com/nooga/let-go), managed by [lgx](https://github.com/abogoyavlensky/lgx) |
| Desktop shell | [Wails v3](https://v3.wails.io) through the `wails` package in letgo-packages |
| Database access | the `sql` layer and its driver packages in letgo-packages |
| App wiring | integrant |
| App storage | SQLite in the per-user data dir, migrated with ragtime |
| Frontend build | Vite, TypeScript, React |
| UI components | shadcn/ui (Tailwind) |
| Grid | TanStack Virtual (rows and columns), a hand-written column model |
| App state | zustand; TanStack Query for metadata reads (from the structure browser on) |
| SQL editor | CodeMirror 6 with `@codemirror/lang-sql` |
| Diagrams | React Flow (`@xyflow/react`) with elkjs for layout |

`examples/wails-tasks` in the lgx repo is the reference for how these
pieces fit: integrant system, handlers registered by var, menu as data,
an nREPL inside the running app under `lgx run`.

### Why this stack

The alternatives considered were Go + Wails, Rust + Tauri and Rust + egui.

- **egui was rejected** because the editor is the heart of the app and
  egui has no mature code editor: completion popups, undo grouping, IME
  and macOS-native text behaviour would all be hand-built. A webview gets
  CodeMirror for free.
- **Tauri** is the more mature shell and was the pick for a pure "just the
  tool" decision. **let-go + Wails** won because Quel is also meant to be
  a real application on the let-go stack: every gap it hits becomes an
  improvement to letgo-packages or lgx rather than app-local glue.

### All application code is let-go

The app has no Go code of its own. What let-go cannot reach goes into
letgo-packages as a reusable package feature (see
[Upstream work](#upstream-work)). The `sql` layer already exposes what a
database client needs below `execute!`: `shim/Query` returns a live
`*sql.Rows`, `shim/ScanRow` returns one row as a vector in column order,
and `.Columns`, `.Next` and `.Close` are callable from let-go. Quel builds
its own cursor on those instead of `sql.core/execute!`, whose
vector-of-maps result loses column order and collides on duplicate column
names (`select a.id, b.id`).

Performance is not a reason to drop to Go: results are fetched in pages of
a few hundred rows, so per-cell work is small, and query time is spent
waiting on the network inside Go, not in bytecode.

## Architecture

```
┌──────────────────────────── Quel.app ────────────────────────────┐
│  WKWebView                                                       │
│  React + shadcn + TanStack + CodeMirror  (resources/public)      │
│           │  Call.ByName(bridge, name, args)   ▲ Events          │
│           ▼                                     │                │
│  wails package bridge ─── handlers (quel.api, by var) ───────────│
│                              │                                   │
│   quel.store   quel.secrets  quel.conn   quel.exec   quel.meta.* │
│   (app sqlite) (Keychain)    (sessions)  (cursors)   (catalogs)  │
│                              │                                   │
│        letgo-packages: sql, sqlite, postgres, duckdb             │
└──────────────────────────────┼───────────────────────────────────┘
                               ▼
              Redshift · SQLite · PostgreSQL · DuckDB
```

### Namespaces

| Namespace | Responsibility |
|---|---|
| `quel.app` | Entry point: starts the system, runs the Wails loop. Not `main` - see [Builds](#builds). Required by nothing: it ends in `(-main)`, so loading it starts the app. |
| `quel.shell` | The Wails app and window components. |
| `quel.system` | The integrant config and the running system (`defonce`). |
| `quel.store` | App database: connection profiles, query history, saved workspace. Migrations in `quel.migrations`. |
| `quel.window` | The zoom ladder; the zoom level, the window state and the normal window's frame in the app database; fitting a frame to a screen's work area. Calls no Wails. |
| `quel.workspace` | Each profile's saved editor tabs and recently closed tabs, and the selected profile, in the app database. |
| `quel.secrets` | Passwords in the macOS Keychain, keyed by profile id. Never in the app database. |
| `quel.conn` | Opens a pool per connected profile, hands out sessions, tracks connection state. |
| `quel.exec` | Runs statements, owns the result registry, paging and cancellation. |
| `quel.cells` | Converts driver values into the cell encoding the grid renders. |
| `quel.meta` | The introspection protocol: a multimethod per operation, dispatched on `:engine`. |
| `quel.meta.redshift`, `.sqlite`, `.postgres`, `.duckdb` | Catalog SQL and DDL generation per engine. `quel.meta.postgres` covers Redshift too until Redshift-only catalog work (dist and sort keys, external schemas) needs `quel.meta.redshift`. |
| `quel.export` | Writing DDL and results to files. |
| `quel.api` | The handlers the frontend calls, registered by var so the nREPL can redefine them. |
| `quel.menu` | The application menu as data; items emit events the frontend acts on. |
| `quel.updates` | New versions from GitHub Releases through the wails package's updater; the skipped version. See [Updates](#updates). |
| `quel.version` | The version this build is; a test keeps it equal to `VERSION`. |
| `quel.dev` | nREPL and the window reload on frontend rebuilds, under `lgx run` only. |

Integrant components: `:quel.store/db`, `:quel.conn/registry`,
`:quel.exec/registry`, `:quel.export/registry`, `:quel.api/handlers`, `:quel.shell/app`,
`:quel.shell/window`, `:quel.menu/menu`, `:quel.updates/updater`, `:quel.dev/loop`. Halting the system
cancels running queries, closes open cursors, drops unfinished exports' part
files, closes every pool, then the app database. `:quel.exec/registry` refs `:quel.conn/registry` to fix that
order: closing a session that is still running a query waits for it.

## Connections and sessions

A **profile** is the saved description of a database: name, engine, host
/ port / database / user or a file path, SSL mode, a colour tag
(e.g. red for production) and the run policy (see [Write
safety](#write-safety)). The
password lives in the Keychain under the profile id: the item's service is
`Quel` and its account the profile id. The profile row keeps only
`has_password`, so a profile without one never asks the Keychain, and a
SQLite profile never has one. Names are unique, ignoring case. The run
policy arrived in migration 003 (`run_policy`, default `never`).

A Postgres or Redshift profile connects through a key/value DSN built
from its fields, every value quoted (`quel.conn/dsn-quote`), so no URL
encoding is involved. A profile with no saved password leaves the key out,
and pgx's `PGPASSWORD` and `.pgpass` fallbacks apply as in `psql`. Errors
are redacted with the password in its raw and DSN-escaped forms, and pgx's
own parse errors drop the DSN it quotes. Every SQLite file opens as a
`file:` URI, so a `?` or `#` in its path stays part of the name.
The UI connects only through profiles, made with New Connection (the
sidebar's +, the File menu, the Command Palette); for a SQLite file,
Browse… names an unnamed one after the file. The `open-db` handler still
opens a bare path or URL, for the smoke test.

Every dial runs under a cancellable context, so a host that never
answers does not hold the UI until pgx's connect timeout (10 s per
resolved address):

- Connect and Test send an attempt id, and `cancel-connect` stops that
  attempt. The attempt is registered before the Keychain read, so a
  cancel during the read stops the dial before it starts.
- While a profile connects, its row's button is an ×, and the empty tab,
  the structure tree and the Command Palette offer Cancel. While a Test
  runs, its button reads Cancel test. Closing the dialog or editing the
  form cancels it too.
- A cancelled connect leaves the row not connected, with no error, at
  once. The frontend does not wait for the backend: a connection that
  lands anyway (the cancel arrived before its attempt registered) is
  closed. Deleting a profile while it connects cancels the connect.
- A tab's first run takes its session under the run's own context, and
  the reconnect after a lost session under a fresh one put in the run's
  entry, so Stop ends either dial. A reconnect after a page read cannot
  be stopped: the read's entry is gone by then.

### The app database

`quel.store` keeps SQLite at `~/Library/Application Support/Quel/quel.db`
on macOS (`$XDG_DATA_HOME/quel` or `~/.local/share/quel` elsewhere;
`QUEL_DATA_DIR` overrides both), migrated on start with ragtime from
`quel.migrations`, whose SQL is inline. The pragmas (`foreign_keys`,
`busy_timeout`, WAL) are in the DSN, so every pooled connection gets them.
Profile saves and deletes are serialised, since each changes the Keychain
and the table together. `QUEL_SECRETS=memory` swaps the Keychain for an
in-memory store; the smoke and e2e runs set it, with a temporary
`QUEL_DATA_DIR`.

Besides `profiles`, it has `editor_tabs` (each profile's tabs: title,
text, pinned, position, selection, and `closed_at`, set while the tab is
in the recently closed list), `workspaces` (each profile's active tab and
next "Query N" number) and `settings` (app-wide values: the selected
profile, the zoom level, the window state). Tabs and the workspace row go
with their profile (`on delete cascade`). See [Saved tabs](#saved-tabs).

Connecting a profile opens one `database/sql` pool. Two kinds of work use
it:

- **Metadata** (the structure tree, completion, DDL) takes any pooled
  connection.
- **Each editor tab gets its own session**: a dedicated `*sql.Conn` taken
  on the tab's first run and held while the tab is open; the tab's id is
  its session-id. Session state (`BEGIN` ... `COMMIT`, `SET search_path`,
  temp tables) therefore behaves the way it does in `psql`. The editor is
  to show when a tab's session is inside an open transaction, and closing
  such a tab is to ask first; that needs the driver's transaction state
  through a shim (backlog: `open-transaction-indicator.md`).

Sessions come from a second pool per connection that keeps no idle
connections (`SetMaxIdleConns 0`). Closing a session then closes its
connection rather than parking it, so a closed tab's settings, temp tables
or (on SQLite) open transaction never reach whoever takes that connection
next. pgx alone discards a connection returned inside a transaction, but
not one with changed settings, and modernc discards neither.

A closed tab's session-id is retired, and the backend refuses it from then
on. Bridge calls run concurrently, so a run the frontend sent just before
closing the tab can arrive after the close; without the tombstone it would
open a session nothing owns. Closing a session goes in this order: retire
the id, close its query or cursor, then close the connection.

Statements run in autocommit unless the user opens a transaction.

SQLite and DuckDB profiles are file paths. A DuckDB path may also be
`:memory:`, a scratch database.

A DuckDB target opens **one** pool, with no idle connections, and uses it
for browsing and for sessions alike. An in-memory DuckDB belongs to the
instance that opened it, so the two pools SQLite gets would be two
separate, empty databases. With one pool, every tab and the structure tree
see the same scratch database. A tab's session is still its own
connection, closed with the tab, so its temp tables and `SET`s go with it.
DuckDB locks a file for the process, but a second open of the same file
(two profiles, or Test while connected) is safe: duckdb-go keeps one
instance per path, process-wide, and a second pool shares it.

The driver reads everything after a `?` in its DSN as options, and
url-parses the rest. So a DuckDB path with a `?`, or with a `%` that does
not start an escape, is refused (`quel.conn/duckdb-path-error`, in profile
validation and when opening). `#`, spaces and a valid `%20` open as
themselves.

## Query execution

### Splitting and what gets sent

The frontend owns splitting because it knows the cursor: `Cmd+Enter` runs
the statement under the cursor (or the selection), `Cmd+Shift+Enter` runs
the whole script. The splitter is a small tokenizer that respects
`'...'`, `"..."`, `$tag$...$tag$` (Postgres and Redshift procedure
bodies), and `--` / `/* */` comments. The backend always receives a list
of single statements. The editor marks the statement `Cmd+Enter` will run
with a soft block behind its lines, as wide as the longest line (none while
text is selected). The editor's face is JetBrains Mono (bundled, OFL). The Run
button in the editor runs it too, and becomes Stop (`Cmd+.`) after 300ms
of a run.

Find (`Cmd+F`, with replace behind a chevron) and Go to Line
(`Cmd+Alt+G`) are CodeMirror panels docked at the top of the editor, clear
of the Run button. The Run button keeps 16px from the right and 12px
from the bottom inside the editor's scrollbars (`useScrollbarInset`), so
it never covers them. Run and Stop are opaque: Run's tint is mixed over
the editor's background, so no SQL shows through. CodeMirror owns their lifecycle, and React draws their
controls into them through portals (`editor/panels.ts`,
`editor/EditorPanels.tsx`). Only one is open at a time. Each tab keeps its
own query and open panel, which a tab switch restores without taking the
editor's focus. Select all matches is left out: the editor has a single
selection.

### Running

`run` takes the tab's session-id and a frontend-generated `query-id`, so
the query can be cancelled before its first row arrives:

1. The frontend has already checked the run against the profile's run
   policy, asked or refused (see [Write safety](#write-safety)). The
   backend does not classify statements.
2. A cancellable context is created and stored under `query-id`.
3. The statement runs on the tab's session. Row-returning statements open
   a cursor; others return an update count. `quel.exec/rows?` decides:
   the `sql` layer's `returns-rows?` heuristic, corrected for the cases it
   misses (SQLite `PRAGMA`, a `WITH` whose outer statement writes).
4. The first page (default 500 rows) and the column metadata come back in
   the reply, with `:has-more`.

`fetch-page` reads the next page from the open cursor. `cancel` calls the
stored cancel fn. On SQLite, modernc interrupts the statement. On
Postgres and Redshift, pgx sends a protocol cancel request, so the query
stops server-side. pgx's default would then close the connection, killing
the tab's session (its temp tables, `SET`s, open transaction). Quel opens
pools with `{:postgres/cancel :request}` (letgo-packages `postgres-v0.4.0`),
which keeps the connection, as `psql` does after Ctrl+C.

After any failed run or page read, Quel probes the session with
`select 1` (bounded by 5 s). The failed call's own error cannot be
trusted to say whether the connection survived: pgx may report a server
`FATAL` or an EOF first. Any probe failure other than a dead connection,
such as an aborted transaction's SQLSTATE 25P02, keeps the session, since
the user still has to `ROLLBACK`.

A dead connection (laptop sleep, a dropped network, a server timeout or
restart) is replaced at once: Quel takes a new session for the tab
before it replies. Connecting is bounded by pgx's connect timeout,
10 s per resolved address unless the profile sets `connect_timeout`,
and Stop ends it sooner (except after a page read, whose query is already
gone). The error then says:

- whether the statement ran. It was not run when the driver's message
  shows nothing took effect on the server: a failed write (`write
  failed:`), `driver: bad connection`, `sql: connection is already
  closed`, or the server ending an idle session (SQLSTATE 57P05, 25P03).
  A partial write could deliver pgx's `Execute` without its `Sync`, but
  Postgres commits an implicit transaction only at `Sync` and aborts it
  when the connection drops. Anything else, and any cancel, may or may
  not have completed;
- whether Quel reconnected, or why not (the next run then tries again);
- that any open transaction, `SET` values and temp tables are gone.

Quel never runs the statement again by itself. The new session has lost
the old one's settings, `search_path` among them, so a re-run could
quietly query another schema (`quel.exec/lost-message` builds the text).

The error's data says the same as `:lost` (`not-run`, `reconnected`,
`page`, `canceled`, the driver's message), and the wails bridge sends
ex-data to the frontend as the error's `cause` (from `wails-v0.8.0`).
A loss Quel recovered from is then a calm notice in the statement's
result tab and in the messages, not a red error: what happened, that the session's state was reset, and
the driver's message under Details. A toast says the same. When the
statement was not run, both offer Run again, for that statement and the
rest of its script. That is a normal run, so the profile's run policy
judges it again, and it does nothing once the tab has run something
since. A failed reconnect stays an error, and a cancel stays a cancel.

### Cursor lifetime

An open cursor holds its session's connection, cluster resources on
Redshift, and a read lock on SQLite. The latter means a write from another
tab gets `SQLITE_BUSY` until the cursor is gone. A result with more rows
than its first page keeps its cursor open under its query-id, and
`fetch-page` reads on from it. A session has one cursor at most, since a
connection with open rows cannot run another statement. The cursor closes
when:

- it is read to the end;
- the session runs another statement, so a script's earlier results keep
  the rows they have;
- its result tab is closed or replaced (`close-result`), or its tab closes;
- the database closes;
- it sits unread for five minutes (a sweeper checks every 30 s).

A result whose cursor closed early stays visible and says "Showing N rows:
run again for more".

Closing a cursor differs by engine. SQLite resets the statement, which is
instant. pgx's `Rows.Close` reads and discards the rest of the result. A
cancel would be faster, but inside an explicit transaction it aborts the
transaction, and a script of `begin; select <big>; insert ...` must not
fail because the insert closed the select's cursor. So Quel drains first
and cancels only if draining takes more than a second. A cursor with a lot
left unread is then cancelled after all. Inside a transaction the user
then sees "current transaction is aborted" on the next statement, as after
a cancel in psql. A page that is being read when its cursor closes is
cancelled at once.

### Results and pinning

Each statement of a run gets its own result tab when it starts. The tab
stays empty while the statement runs (the footer says "Running…"), then
shows what it came to: its rows, the rows affected, the error, or "Query
canceled." All kinds of tab pin and close alike; closing a running one
cancels the run. Close All, in the right-click menu of the result tabs and
of Messages, or the palette's Close All Results, closes every result of the
editor tab at once, kept ones too, and leaves Messages with its log; it
shows only while there are results. A run first drops the editor tab's unpinned results, so a
script's results are replaced together. A **pinned** tab is never replaced
and keeps its rows until closed; its cursor closes on the next run in its
tab, as above.

A result tab shows its statement until it is given a name: double-click it,
or right-click for Rename, Keep result, Close and Close All. The name is shown in the UI
font, not the SQL one, and the tooltip is always the statement. A blank name
gives the statement back. The name lives in memory with its result, through
the change from running to what the statement came to. Renaming does not
keep a result: a named tab that is not kept is replaced by the next run like
any other.

A kept tab can be dragged to a new place in the strip. It moves among the
result tabs, between unkept ones too (keeping a result does not move it),
and the tabs reorder in place as the pointer passes a neighbour's middle;
Escape puts it back. Unkept tabs and Messages cannot be picked up, and a
drag never changes which result is shown. The order lives in memory, and
a run keeps the kept tabs in it.

A run's first statement takes focus, from a pinned tab too. A later one
takes it only from the statement before it, so a user who picked another
tab mid-script stays there, until an error or a cancel takes focus. Every
statement's outcome also goes to the tab's Messages log, the history of
what ran there. Messages also shows, merged in by time, the queries Quel
itself sent on the connection (see [Quel's own queries](#quel-s-own-queries)).
An update count shows only for statements that write rows:
SQLite leaves its change counter alone for DDL, and Postgres answers 0.
Others say "Done". The first error, or a cancel, stops a script. A result
loads at most 100,000 rows; past that, its cursor is closed and the result
says so.

### Cell encoding

The grid receives arrays, not maps:

```json
{"columns": [{"name": "id", "type": "INT8"}, {"name": "id", "type": "INT8"}],
 "rows": [[1, 7], [2, null]],
 "has-more": true, "elapsed-ms": 412}
```

`quel.cells` converts every value before it crosses the bridge:

- integers beyond ±2^53 become strings, so JavaScript does not round them;
- `numeric` / `DECIMAL` stay exact strings;
- dates and timestamps (pgx hands them over as Go `time.Time`) become
  ISO-8601 strings shaped by the column type: `DATE` as `2026-10-21`,
  `TIMESTAMP` as `2026-10-21T10:00:00.5`, `TIMESTAMPTZ` with its offset;
- binary values (`BYTEA`, and a SQLite column declared `BLOB`) become
  Postgres-style hex, `\x` and two lowercase digits per byte. let-go boxes
  a `[]byte` as a Go string with the same bytes, so `(bytes s)` gets them
  back. The whole value goes out, so exports and the row details panel
  have the real data; the grid cuts what it shows. Past 64 KiB a value
  is `(binary, N bytes)` instead. Only strings are encoded this way (a
  number in a `BLOB` column stays a number), and a blob in a SQLite
  column with no declared type is missed: it cannot be told from text
  once boxed (see the backlog);
- text longer than 64 KB is truncated, with a flag, and the full value is
  fetched on demand;
- anything opaque falls back to its string form, never an error.

## Introspection

### Quel's own queries

For transparency, Messages shows every query Quel itself sends on the
connection: the catalog reads behind the structure tree and completion,
and the `select 1` that opens a Postgres, Redshift or DuckDB connection.
Every catalog query goes through `quel.meta/execute!`, which records
`{:sql :params :ms :rows}` (or `:error`) when the db value carries a log
at `::meta/queries`. `quel.api` attaches one per catalog call and replies
`{:result r :queries [...]}`; a failed call keeps its message and carries
the queries as ex-info data, which the bridge hands the frontend as the
error's cause. `connect` returns the ping as `:queries`. In the frontend,
`lib/api.ts` hands catalog queries to a sink (`state/quelLog.ts`), which
appends them to the workspace with that conn-id; `connect` appends the
ping once the conn-id is set. Each workspace keeps its own log in memory
(at most 500, across reconnects), and every tab's Messages merges it in
with a muted Quel label; an entry opens to its full SQL. They show by
default: someone who never finds the toggle should still see what Quel
sends, and since catalog reads never refetch on their own they stay few.
The Messages header's checkbox or the palette hides them, saved app-wide
as the `quel-queries-hidden` settings row. Not shown yet: the liveness
`select 1` after a failed run and the ping of a failed connect
(`docs/backlog/quel-queries-failure-paths.md`).

`quel.meta` defines operations as multimethods on the profile's
`:engine`: `schemas`, `objects` (tables, views, materialized views,
functions, procedures, sequences - per engine), `columns`, `indexes`,
`constraints`, `foreign-keys`, `table-info`, `ddl`, and
`completion-schema`. Catalog queries are plain SQL strings in the engine
namespaces, not resources, so they survive a `:native` build.

| | Redshift | SQLite | PostgreSQL | DuckDB |
|---|---|---|---|---|
| Schemas | `svv_all_schemas` (local, external, datashare) | `pragma_database_list` (main, temp, attached) | `pg_namespace` | `duckdb_schemas()` |
| Tables, views | `svv_all_tables`, `pg_class` | `sqlite_schema` | `pg_class` | `duckdb_tables()`, `duckdb_views()` |
| Columns | `svv_all_columns`; `pg_get_late_binding_view_cols()` for late-binding views | `pragma_table_info` | `pg_attribute` | `duckdb_columns()` |
| Indexes | none - dist style, dist key and sort keys instead | `pragma_index_list` | `pg_index` + `pg_get_indexdef` | `duckdb_indexes()` |
| Keys | `pg_constraint` (declared, not enforced) | `pragma_foreign_key_list` | `pg_constraint` | `duckdb_constraints()` |
| Functions | `pg_proc`; procedures via `pg_proc_info` | `pragma_function_list` (built-ins only) | `pg_proc` + `pg_get_functiondef` | `duckdb_functions()` |
| Table info | `svv_table_info`: rows, size, skew, unsorted % | page count | `pg_class` stats, `pg_total_relation_size` | `duckdb_tables()` estimated size |
| DDL | `SHOW TABLE` / `SHOW VIEW` / `SHOW PROCEDURE` | `sqlite_schema.sql` | assembled from the catalog | `sql` column of `duckdb_tables()` |

Redshift specifics worth designing around:

- `pg_table_def` only lists schemas on the `search_path`; do not use it
  for browsing.
- `svv_table_info` omits empty tables; join it, never drive from it.
- The structure tree shows "Dist / sort keys" where other engines show
  "Indexes": the section list is engine-defined, not fixed.

For now Redshift is read through the same `pg_catalog` queries as
Postgres, written in the subset both accept, rather than the `svv_all_*`
views above: Redshift can only be tested once Quel ships as a Homebrew
package, and a wrong query would stay broken for a release cycle. The
Postgres tests run those queries against Postgres. What `pg_catalog`
misses on Redshift (external schemas and datashares, late-binding view
columns) is in `docs/backlog/`, waiting for a cluster.

The structure tree shows, under a schema, Tables, Views, Functions, Types
(enums with their values, domains with their base type, composite types)
and the Sequences no column owns; under a table or view, its columns with
PK and FK badges, then Indexes, Keys (primary, unique, foreign, check)
and the Sequences its columns own. A group or section shows only when it
has members, so each engine shows what it has: SQLite has indexes and
keys (no check constraints, which live only in its schema SQL), Redshift
functions and keys (no indexes; dist and sort keys are backlogged).
Whatever belongs to an extension is hidden. Opening a schema makes one
call (`describe-schema`), opening an object one more (`describe-object`);
nothing reads the whole database but completion.

The structure tree loads lazily, one level per expand. Its queries run on
the connection's pool, not a tab's session, so temp tables and SQLite
`ATTACH`es made in a tab do not show (backlogged). `completion-schema`
returns `{schema {table [columns]}}` for the connected database. From it
the editor completes schema, table and qualified column names (`lang-sql`),
and the bare columns of the tables in the statement under the cursor
(`editor/columns.ts`). Schemas and tables carry their kind, so the popup
marks database objects (S, T, C) and leaves keywords bare. The frontend
caches it and the
tree's levels per connection (TanStack Query) and reloads them only with
the tree's refresh button: running DDL does not refresh anything.

An input above the tree filters it to the tables and views whose names
hold the text, ignoring case. Each schema with a match shows open, with
only its Tables and Views groups, open and counting the matches, and the
matched part of each name marked. Matched objects open to their columns
as usual. Schemas and groups open and close in a set of the filter's own,
dropped when the text changes, so clearing the filter gives back the tree
as it was. The schemas the filter loads are the open ones and those whose
completion names have a match: completion is already cached, so typing
runs no query, and each such schema costs one `describe-schema`, cached
like any other. Completion stops at 50,000 columns and leaves out objects
without columns; such a table is found only once its schema is open
(backlogged). The text is kept per profile, in memory only. Escape clears
it, ArrowDown moves into the tree, and ⌘F in the tree comes back to it.

## Write safety

Each profile has a **run policy**, stored in the app database
(`run_policy`) and set in the profile dialog's Safety select:

| Policy | Before a run |
|---|---|
| `never` (Never ask, the default) | Runs. |
| `writes` (Ask before changes) | Asks if a statement is `write` or `unknown`. |
| `always` (Ask before every query) | Asks, listing every statement, `SET` and `BEGIN` included. |
| `read-only` | Refuses the run if a statement is `write`, naming it; asks if one is `unknown`. |

The colour tag implies no policy. The title bar's connection pill shows a
policy other than Never ask (an icon and a word, in neutral ink: colour
belongs to the tag).

The frontend decides, before anything is sent. `runStatements`
(`state/runner.ts`) is the one place every run goes through, and it
judges the run as a whole: the statement under the cursor, the selection
or the script gets one question, and a refused script never half-runs.
A refusal is a toast and an error in the tab's messages; the results stay
as they are, as nothing ran. The question is an alert
dialog naming the profile, listing up to five statements, with Cancel
focused, so a reflexive Enter runs nothing. While it is open, other runs
and the global shortcuts are held off. The policy is read from the
profile at run time, so a change applies to the next run, with no
reconnect.

`frontend/src/sql/classify.ts` classifies a statement from its words
(`tokens` in `split.ts`, which skips literals, comments and dollar
bodies like the splitter) as `read`, `session` (`SET`, `BEGIN`, `COMMIT`,
...), `write` or `unknown` (`CALL`, `DO`, `COPY`, ...). `SELECT ... INTO`
writes; a `WITH` writes if an `INSERT`, `UPDATE`, `DELETE` or `MERGE`
appears in it (`FOR UPDATE` aside); `EXPLAIN` is a read unless it
analyzes, when it is what it explains; SQLite `PRAGMA x = y`, `PRAGMA
x(y)` (other than the reading ones such as `table_info`) and the acting
pragmas (`optimize`, ...) write. `guard.ts` turns the policy and the
classes into run, ask or refuse.

Read-only is a seatbelt against one's own mistakes, not a lock: Quel
refuses before sending, and the connection itself is unchanged. It
misses writes it cannot see, such as `select f()` where `f` writes. The
real lock is a database role without write grants. Engine-level
read-only was considered and left out:
`default_transaction_read_only` as a startup parameter makes connections
through PgBouncer fail (it refuses unknown ones), a `SET` after
connecting leaks into other clients' sessions under transaction pooling,
Redshift may not take it, and SQLite's `mode=ro` fails to open some WAL
databases. And a `SET` from the editor would turn the Postgres setting
off again anyway.

## Frontend

The frontend is a Vite project in `frontend/` that builds into
`resources/public`. It talks to the backend through `@wailsio/runtime`'s
`Call.ByName` on the wails package's bridge, wrapped in one typed
`call(name, ...args)` helper; every handler is a TanStack Query query or
mutation.

Layout, in resizable panes (shadcn `Resizable`):

```
┌─────────────────────────────────────────────────────────────────────────┐
│ ● ● ●                     ( ● Prod  Redshift )             [Update]     │
├──────────────┬───────────────────────────────────────────┬──────────────┤
│ ● Prod   🔌  │ [Query 1 ×] [Query 2 ×] [+]          [◫]  │ Row 3 of 500 │
│ ○ Local  🔌  │  CodeMirror editor                         │ [filter]     │
│ (selected:   ├───────────────────────────────────────────┤ id           │
│  its tabs →) │ [Messages] [select … 📌 ×] [select … ×]    │ 3            │
│ structure    │  virtualized grid                          │ doc  jsonb ⧉ │
│ tree         │                                           │ { … }        │
│              │ 500 rows              Export ▾   12 ms    │              │
└──────────────┴───────────────────────────────────────────┴──────────────┘
```

There is no status bar: each state shows where it belongs. The strip
across the top names the selected connection and, unless it is
connected, says how it is ("Not connected", "Connecting…"); a newer
version shows as a button at its right end. The editor has a Run/Stop
button at its bottom right. The results footer has the rows or the rows
affected and the time, and while a run lasts "Running…" and the time so far. Notices are toasts
at the bottom right.

### Look

- **Layout.** The workspace (tabs, editor, results) is white. The
  sidebar and the top strip share one light grey,
  `--chrome`, with hairlines between them. There are no cards; rounding
  is for small pieces: the editor tabs' track, the result chips, the
  statement block, the Run button, the selected connection.
- **One accent.** Indigo is `--primary`. It marks selection, focus, the
  caret, the active result chip, the selected row and connection, and
  Run, a soft indigo tint like the active chip. Toasts, dialogs and menus
  share the same card shape and the soft accent for their actions. The
  Update button in the top strip is the one solid use: it is the one
  thing asking for action, and a soft tint gets lost on a tag's tint.
- **Tag colours.** A profile's tag shows as its dot everywhere, and as a
  tint only in the top strip, where it also colours the name. Text uses
  the tag's ink token (`--color-tag-*-ink`, about L 0.5), because the
  tags are tuned as dots and yellow cannot be read as text. Selection
  and focus never take a tag's colour.
- **Sizes.** Small text is 14.5px (`--text-xs`) and body text 15.5px
  (`--text-sm`). The editor is JetBrains Mono at 16px with ligatures
  off, so `<>` and `>=` read as typed. Grid rows are 34px with every
  other row banded; tree rows 32px; connection rows 38px.
- **Zoom.** View > Zoom In, Zoom Out and Actual Size (⌘=, ⌘-, ⌘0, also
  in the Command Palette) step through 100, 110, 125 and 150%. It is the
  webview's own zoom, which scales everything, pixel values included, so
  the virtualizers need nothing; CSS `zoom` would break their scroll math.
  Quel keeps its own ladder (`quel.window`) and never reads the level
  back. It starts at 100% because Wails clamps anything lower
  (`docs/backlog/zoom-below-100.md`), and stops at 150%, where the
  minimum window is 480×320 CSS px and the top strip's 24px pill still
  fits. The keys are native menu items only: a step cannot take the
  double delivery that Run and the palettes tolerate. macOS ignores a
  level set before the window runs, so the frontend asks for the saved
  level at start (`restore-zoom`). Steps run one at a time on a promise
  chain in `state/window.ts`.
- **Connections.** Each row always shows its button: a plug to connect,
  a grey stop to disconnect (play is Run's icon, so it is not reused). The pencil shows on hover, and a
  right-click offers Connect or Disconnect, Edit… and Delete….
- **The window.** On macOS the title bar is hidden (`:mac-title-bar
  :hidden-inset-compact`): the top strip is the drag area
  (`--wails-draggable: drag`) and the traffic lights float over its left
  end. That preset (the wails package's, from `wails-v0.7.0`) adds an
  empty toolbar in AppKit's compact style, and macOS centres the lights in
  its 38px band; the strip is 38px to match, so the lights sit on its
  centre line. Wails cannot place the lights itself. Its
  content is centred with the same wide padding on both sides, so the
  pill clears the lights and the Update button at the right end, and
  fullscreen needs nothing. The button opts out of the drag area
  (`--wails-draggable: no-drag`), so a click on it is a click. Zoom
  scales the page but not the lights, so on macOS the strip's height
  divides by `--zoom`, set on the root element: it is 38pt rather than
  38px. The padding stays, since it only grows in points and on the right
  it clears the button, which scales with the page.
- **Window state.** A window left maximised or fullscreen opens that way
  on the next run; macOS's green button enters fullscreen, so both count.
  A debounced `resize` listener calls `save-window-state`, which asks the
  window and writes the `window-state` row in `settings`, there only away
  from normal. A resize covers every way in and out. Saving at shutdown
  cannot work: the window is gone by then and reads as not maximised. The
  state goes to `w/new-window` as `:start-state`.
- **Window frame.** A normal window opens at the size and position it was
  left at, so one filled with macOS's Fill or tiling (which is not
  "zoomed") opens filling the screen again. The `window-frame` row in
  `settings` holds `x,y,width,height` in Wails' units (points from the
  primary screen's top-left on macOS). `save-window-state` writes it only
  while the window is normal, so a maximised session keeps the frame it
  goes back to. A move fires no `resize`, so the same debounced listener
  also hears Wails' `common:WindowDidMove` (GTK4 sends none). Restoring
  takes two steps. `w/new-window` gets the frame's size, and its position
  only for a normal start: Wails positions after applying the start
  state, which would knock a zoomed window off its frame. Then, once the
  window runs, the frontend calls `restore-window-frame`: the window goes
  to the saved frame, which puts it on that frame's display, and then the
  frame is fitted into that screen's work area (or the primary screen's,
  when its display is gone). This cannot happen at creation: Wails knows
  the screens only after launch, and creates the window slightly off the
  size asked for. Coming back to normal from fullscreen also puts the
  saved frame back: in a session that started fullscreen, macOS would
  restore the frame the window was created with. Coming back from
  maximised does not, since dragging a zoomed window's edge also reads as
  normal and must be kept; after a maximised start, un-zooming returns to
  the saved size, centred.
- **Light only**, for now; themes come later as a setting
  (`docs/backlog/themes-setting.md`). Mix colours in `oklab`: an `oklch`
  mix of a tag into the cool grey swings the hue through blue.

The values live in `frontend/src/index.css`.

The right-hand column is the row details panel, there only while open
(see [Row details](#row-details)).

The left-hand column, the sidebar, can be hidden: ⌘B, the `PanelLeft`
button in the editor tab strip (next to the row details button, so the
panel buttons sit together), or the Command Palette. Like the row details
panel it is drawn or left out, never collapsed; the panel ids keep the
other panels' sizes. The choice is saved app-wide in the `settings` table
(`sidebar-hidden`, a row while hidden), read at start-up without holding
up the first render, and saved in order, one save at a time
(`state/layout.ts`). The sidebar always shows when there is no tab strip
(no connections, a failed tab load, tabs loading): the button lives in
the strip, so nothing else could bring it back. Hiding it with focus
inside moves focus to the editor.

The sidebar's Structure section collapses to its header, as a VS Code
sidebar section does: the header is a disclosure button (a chevron and
"Structure"), and the Refresh button shows only while expanded. Collapsed,
the section is left out of the sidebar's split, not collapsed in it: the
connections take the column and the header sits under them, so no
structure query runs. The split's panels have ids and the default size
sits on Structure, so a dragged split comes back. The choice is saved
app-wide like the sidebar's (`structure-collapsed`, a row while
collapsed), read at start-up and saved in the same chain. A toggle moves
the header, and focus inside the section follows it.

The results pane can be hidden too, so the editor takes the workspace: ⌘J,
the `PanelBottom` button between the other two panel buttons, or the
Command Palette. It is also drawn or left out, and the editor and results
panels have ids, so a dragged split comes back. The choice is app-wide and
in memory only (`state/layout.ts`), because a run shows the results again:
a run that starts, and a refusal (not connected, read-only), as both report
there. A declined confirm, an empty editor and a run already in flight
leave them hidden. Hiding them with focus inside moves focus to the editor.
Hiding loses the grid's scroll position and hand-set column widths, as
switching result tabs does; the selected row stays in the store.

The sidebar lists the saved profiles, each with its status mark (filled
when connected, a hollow ring when not, pulsing while connecting) and a
Connect/Disconnect button.

App state lives in a zustand store. The run flow (`state/runner.ts`) is
plain async functions over it and the handlers, so menu events and
keymaps call the same code and tests mock only the bridge. One statement
or page is in flight per editor tab: a run while one is in flight is
dropped, which also makes a shortcut that both the native menu and the
editor see harmless. After every await, the runner checks that the tab
still exists, and a closed tab's late reply is dropped. Each tab's
CodeMirror `EditorState` (document, selection, undo history) is kept
outside the store and swapped into the one editor on tab change.
TanStack Query is for metadata reads, from the structure browser on.

The frontend splits statements itself (`sql/split.ts`): quotes,
dollar quotes, comments, Postgres arrays versus SQLite `[identifiers]`,
and the bodies of SQLite triggers and `BEGIN ATOMIC` functions, where a
`;` does not end the statement.

- `Cmd+K` (shadcn `Command`) jumps to any table, view or function and
  opens its structure, data or DDL.
- Context menus on tree nodes: "Select top 100", "Show DDL", "Copy name",
  "Show in diagram".
- Context menus on the grid: copy cell / row / column, copy as CSV, JSON
  or `INSERT`.
- Workspace state - open tabs, their text, the selected profile - is
  saved to the app database (debounced) and restored on launch; see
  [Saved tabs](#saved-tabs).
- The schema tree is built with a headless tree on shadcn primitives;
  shadcn has no tree component.

### Row details

A click on a result row selects it, and ↑/↓ move the selection while the
grid has focus. The selection belongs to the result (`selectedRow`, in
memory): each result tab keeps its own, a pinned result keeps it across
runs, and a new run's results start without one.

The row details panel shows the selected row of the active result, one
read-only block per column, and follows the selection, the result tab,
the editor tab and the profile. It opens and closes with the tab bar's
button, `⌘I` (`Ctrl+I`), a double-click on a row, or Enter while the grid
has focus and a row is selected. The last two only open. A single click
never opens it. `⌘I` is caught on `window` in the capture
phase rather than made a native menu item: CodeMirror binds `Mod-i`
itself, and a toggle cannot take the double delivery (menu plus page)
that Run tolerates. The panel's open state is app-wide and in memory.

JSON values are formatted and highlighted: values of `JSON`, `JSONB` and
`SUPER` columns, and in SQLite text that starts with `{` or `[`.
Formatting re-indents the value's own text (`grid/json.ts`) instead of
`JSON.stringify(JSON.parse(v))`, which would round big integers and
rewrite `1.10` as `1.1`; `JSON.parse` only checks validity. Values over
256 KiB, or whose formatted text would pass 1 MiB (deep nesting), show
as plain text. Highlighting is `@lezer/json` through `highlightCode`
with the SQL editor's colour variables.

The filter ("Filter columns and values") keeps a field whose column name
or shown value contains the text, ignoring case, and highlights the
matches inside values, inside the coloured JSON tokens too. It searches
what the panel shows: a JSON value as formatted, so `"status": "x"` finds
a stored `{"status":"x"}`; anything else as its text. NULL never matches.
The ✕ in the field, there while it has text, and Escape empty it, as in the
structure tree's filter.

Each value's copy button copies it as stored (never the formatted
JSON) and is disabled for NULL. "Copy row as JSON" maps column names to
cells, with a suffix on repeated names (`id`, `id_2`). Copying tries
`navigator.clipboard` and falls back to the Wails runtime's clipboard.

### Sort and find in results

A click on a column header sorts the result by it: ascending, then
descending, then back to the order the rows came in. A click on another
column starts it at ascending. One column sorts at a time, and the header
shows an arrow and `aria-sort`. The resize handle stops its click, so a
resize never sorts.

The sort runs in the app and never runs the statement again, so it works
for anything that returns rows. An `open` result loads the rest first,
as Export does (`loadAll`, up to `MAX_ROWS`). The footer shows "loading
more…" and a Cancel button. Sort and Export share one lock per tab
(`tab.exporting`, action `"sort"`), so they never load at once. A cancel,
or a load that cannot finish, sorts nothing and says so in a toast.

The sorted rows replace `rows` in the store, and `unsorted` keeps the
arrival order. A re-sort starts from it, and the sort is stable. Row
numbers, ↑/↓, the row details panel and Export all follow the shown
order. The selected row stays selected. A sorted result's cursor is never
`open`, so no page is appended to sorted rows. Values compare raw
(`grid/sort.ts`). Kinds go boolean, number, text, NULL. NULL is the
largest value, so it is last ascending and first descending, the
Postgres default. Numeric strings in numeric columns (big integers,
decimals) compare exactly. Text uses one `Intl.Collator`.

⌘F (Ctrl+F) while the result grid has focus opens a find bar over the
result. It is the editor's Find without replace: Match case, Match whole
word, regular expression, a count, previous/next. A match is a whole
cell, tested on its raw value (NULL never matches), and the matching
cells are highlighted with the editor's `--search-match` tokens. Enter
and Shift+Enter, or ⌘G and ⇧⌘G, move to the next or previous match. The
search runs row by row in the shown order and wraps at the ends. A move
selects the match's row and scrolls the cell into view. Find covers the
loaded rows only ("… in loaded rows" while more are available), and
counting stops at 1,000. Escape closes the bar and focuses the grid. The
query lives on the result (`RowsResult.find`, in memory), so it survives
tab switches. Closing keeps it.

### Export

The grid footer has an **Export** button that opens a popover: a format
(CSV, JSON or Markdown, one always chosen), for CSV a separator (comma,
semicolon or tab), and **Copy** and **Save**. The choice is app-wide and
in memory (`AppState.export`), so the popover opens as it was left.

Which rows go out is decided at the click, in the order the grid shows
them (a sorted result goes out sorted). An `open` result loads the rest
first, page by page with `fetchMore` (the footer shows the progress, Cancel
stops it). If the cursor ends `done` or `capped` the rows are exported; if
it ends `closed` (a cancel, an error, a disconnect), or another statement
runs in the tab, nothing is exported and a toast says so. A `done`,
`capped` or already `closed` result exports what it holds. The cap is
`MAX_ROWS`, 100,000; a toast says "the first 100,000 rows" when it applies
and "the N loaded rows" for a result that was closed before the click.

A tab exports one result at a time, from the click on, and Copy and Save are
disabled until it is done. Once rows are moving, the left end of the results
footer shows how far it has come ("Saving 12,500 of 100,000 rows…", "Copying
…"), after the same 300 ms delay as "Running…". A **Cancel** button sits
beside it, and beside the rows text while the rest of the result loads. It stops
at the next page or chunk and nothing goes out: a loading result keeps its
cursor open, and a file being saved is dropped, leaving the target as it was.

The formats are pure functions over the columns and rows (`grid/export.ts`).
`formatChunks` makes the file a chunk at a time as it is read, so a large
export neither holds the main thread nor keeps the whole text in memory:

- **CSV**, RFC 4180: a header row, `\r\n` after every record, a field quoted
  when it holds the separator, `"`, CR or LF. NULL is an empty field. UTF-8,
  no BOM.
- **JSON**: an array of objects with two-space indent. Keys are the ones
  "Copy row as JSON" uses (`jsonKeys`: repeated names get `_2`, `_3`). A
  valid `JSON`, `JSONB` or `SUPER` cell goes in as raw JSON, its own text
  re-indented, so big numbers keep their digits; other cells go in as they
  are.
- **Markdown**: a GitHub-flavoured table, `---:` for numeric columns. `\`
  and `|` are escaped, line breaks become `<br>`, NULL is `*NULL*`.

Saving (`lib/save.ts`): in the app's webview the backend opens the native
save dialog and writes the file (Wails' macOS webview handles no browser
downloads). Wails caps one runtime call at 64 MiB, so the frontend sends the
file in chunks of at most `CHUNK_UNITS` code units. They go to
`<path>.<id>.part` beside the target, which replaces the target only when the
whole file is written, so a failed export leaves an existing file as it was.
That needs write access to the target's directory: an App Sandbox would mean
revisiting it. In server mode and in a plain browser Wails' dialogs are
unavailable, so the browser downloads a `Blob`. The suggested name is
`result-YYYY-MM-DD-HHMM.<ext>` in local time.

### Palettes and keys

| Key (macOS / other) | What it does |
|---|---|
| ⇧⌘P / Ctrl+Shift+P | Opens the **Command Palette** |
| ⌘P / Ctrl+P | Opens **Go to Connection** |
| ⌘E / Ctrl+E | Focuses the current tab's editor, wherever focus is |
| ⌘R / Ctrl+R | Focuses the grid of the result the current tab shows, showing hidden results first (nothing on Messages or a result with no rows); the selected row stays |
| ⌘B / Ctrl+B | Hides or shows the sidebar |
| ⌘J / Ctrl+J | Hides or shows the results pane |
| ⌘1–⌘8 / Ctrl+1–8 | Selects editor tab N, if there is one, and focuses its editor |
| ⌘9 / Ctrl+9 | Selects the last editor tab, as browsers do |
| ⌘PageUp, ⌘PageDown / Ctrl+PageUp, Ctrl+PageDown | Selects the previous or next tab, wrapping: the result tabs (Messages first) while focus is in the results, else the editor tabs. Focus follows: the editor, or the result's grid, or the result tab itself when it has no grid |
| ⌘F / Ctrl+F | Opens Find: in the editor (with replace), or in the result when its grid has focus; in the structure tree, focuses its filter |
| ⌘G, ⇧⌘G / Ctrl+G, Ctrl+Shift+G | Next and previous match, in the editor or the result |
| ⌥⌘G / Ctrl+Alt+G | Opens Go to Line |
| ⌘, / Ctrl+, | Opens **Settings** |

Tabs count left to right as the tab bar shows them (pinned first). A digit
past the last tab does nothing.

**One registry of commands and keys.** Every command is an entry in
`state/keymap.ts`: an id, a group, the name Settings lists, its keys and
where they are caught. Keys are written per platform with the modifier
that platform uses (`keys.mac` with `Cmd`, `keys.other` with `Ctrl`),
both in full, so a platform can differ where it should and a rebinding
(`docs/backlog/custom-keybindings.md`) changes only the current
platform's list. `components/keys.ts` parses a binding (`Cmd-Shift-p`),
formats its label (`⇧⌘P`, `Ctrl+Shift+P`) and matches a keydown against
it. The registry is data only: the find bars read labels from it, and an
import of the runner would put them in cycles. What a command does is
attached by id: the Command Palette's entries in `state/commands.ts`
(when an entry can run, its title by state, what it runs; its key label
comes from the registry) and the page's key actions in
`state/pageKeys.ts`. Tests check both line up with the registry.

A key is caught in one or two of three places, and the entry says which:
`page`, the page's one listener; `menu`, the native menu's accelerator
(`src/quel/menu.lg`); `local`, CodeMirror or a component's own
`onKeyDown` (Run, Find, Go to Line), which the registry only labels. The
menu's accelerators are a second copy of the `menu` keys, and
`keymap.test.ts` reads `menu.lg` and checks that both sides have the
same set.

The palettes are two separate shadcn `CommandDialog`s
(`CommandPalette.tsx`, `GoToConnection.tsx`), not one palette with
modes. The palette repeats some menu actions on purpose: it calls the
same runner functions. The `⌘K` object jump stays a separate, later
feature.

**Go to Connection only selects.** Enter does what a click in the sidebar
does (`selectProfile`) and puts the cursor in that workspace's editor. It
never connects; Connect is a command in the Command Palette.

**Hide, don't grey.** An entry shows only when it can run: Cancel only
while the tab runs, Connect only on a disconnected profile, Close Tab not
on a pinned tab. Search matches the keywords (the title; a connection's
name and engine), not the ids that stand in as cmdk values
(`keywordsFilter`).

**Keys.** One capture-phase `window` listener (`useKeys` in `App.tsx`,
`onPageKey` in `state/pageKeys.ts`) matches the registry's `page` keys
with `keyFor`, and stops only a key it has an action for. Modifiers must
match exactly; digits go by `e.code`, because Shift or the layout changes
`e.key`. It catches ⌘P
before the webview prints, and ⌘R before a browser reloads (server mode).
None of the keys collide with CodeMirror's keymaps (its only `b` binding
is the macOS emacs-style `Ctrl-b`); ⌘I is CodeMirror's too, but the
capture phase gets it first. ⌘. (Cancel) and the palettes also have
native menu items, which is safe because both can run twice; nine "Tab N" items would be clutter, ⌘PageUp and
⌘PageDown act on the focused area, which a menu or palette would take
focus from, ⌘B and ⌘J are toggles that cannot take a double delivery (as
⌘I), and server mode has no native menu. In server mode in a real
Chromium on Linux or Windows, the browser keeps Ctrl+PageUp and
Ctrl+PageDown for its own tabs and the page never sees them; the app
window and Playwright get them. If the menu
and the page both see a key, the palette opens twice, which is harmless:
opening sets the state, it does not toggle it.

**Dialog guards.** At most one palette is open (`store.palette`); opening
the other switches to it. A palette does not open over the profile,
update, run-confirm or Settings dialog, and ⌘E, ⌘R, ⌘B, ⌘J, ⌘1–9, ⌘PageUp and ⌘PageDown do nothing while any
dialog or palette is open: in those, the keys belong to the dialog. Picking an entry closes the
palette first and runs the action on the next tick, so actions that open
the profile dialog are not refused.

**Focus.** Radix gives focus back only to a dialog's trigger, and these
have none, so `palette.ts` keeps the element that had focus before the
first palette opened and puts it back on a dismissal (Escape, a click
outside), or the editor if it is gone. After an entry runs, the action
decides: those that move focus (a new tab, a connection, a dialog) do, and
the rest (`keepsFocus`: Run, Cancel, Connect, Close Tab...) get the old
element back. Switching between the palettes restores nothing.

**Settings.** A dialog (`SettingsDialog.tsx`, `state/settings.ts`),
opened with ⌘, or the palette's Settings…, not under another dialog or a
palette. It has one section for now, Keyboard Shortcuts: every registry
entry by group, with its key label or a dash, read-only. The sections
are a list, so a side navigation comes with the second one; the backlog
has rebinding (`custom-keybindings.md`), an editor font size
(`editor-font-size.md`) and themes (`themes-setting.md`). Zoom is not a
setting: View and the palette have it. ⌘, is caught by both the page and
Quel > Settings…; opening twice is harmless. On close, focus goes back to where it was,
or to the editor when that is gone or was the body (after a pick from the
palette).

**The app menu.** Quel builds its own first menu (on macOS the app menu,
whatever its label) instead of Wails' fixed `:app-menu`, which takes no
items: About Quel…, Check for Updates…, Settings… ⌘,, then on macOS only
Services, Hide Quel, Hide Others and Show All (roles from
`wails-v0.11.0`; elsewhere they would do nothing), then Quit. There is no
Help menu. About Quel opens a dialog (`AboutDialog.tsx`,
`state/about.ts`): the icon, the version, OS and architecture from
`app-info`, Check for Updates (which closes it first), GitHub and release
notes links, Copy version info, and the license. The palette's About Quel
opens it too, so server mode and e2e reach it.

**Pointing to the palette.** The empty results pane of a connected tab
says, under "Run the statement under the cursor with ⌘↵", "All commands:
⇧⌘P", above Quel's own queries when there are any.

### Workspaces

Each profile has a **workspace**: its connection status and conn-id, its
editor tabs, and each tab's results and messages. Workspaces live in
memory for the app's run; a profile's is loaded from the app database the
first time it is selected and dropped when the profile is deleted. Its
tabs are saved as they change (see [Saved tabs](#saved-tabs)); its
results, messages and connection are not.

- **Select** (a click on a profile row) shows that workspace, connected
  or not; it never connects. The editor's dialect comes from the
  profile's engine, so a disconnected workspace is still editable.
- **Connect** and **Disconnect** (the row's button, or the structure
  panel's Connect) act on one profile and leave the selection and every other
  workspace alone, so several profiles can be connected at once.
  Disconnecting closes the profile's database on the backend (its
  sessions, cursors and pool) and marks its open results closed; the tabs
  and their text stay.
- **Running** (⌘Enter, ⌘⇧Enter, the Run button, the menu) on a workspace
  that is not connected sends nothing and says so, at once in a toast with
  a Connect button, and in the results: the
  empty tab's message, or a banner above the results, with a Connect
  button that only connects. The banner stays until the profile connects.
  While connecting, a run is dropped.
- The menu's tab actions (new, close, run, cancel) act on the selected
  workspace's active tab.
- A connect error shows under its profile's row.

Tab ids stay globally unique (they are backend session ids), so the
runner addresses a tab by id and finds its workspace by scanning. A run
checks the tab's own workspace's conn-id after every await: if the
profile disconnected (or reconnected) meanwhile, its cursor is gone.

Every editor tab that has run something holds one backend session, and
so one connection, per connected profile. Disconnecting a profile
releases all of them; there is no idle release yet.

### Saved tabs

Per profile, `quel.workspace` keeps each open tab's id, title, text,
pinned flag, position and selection; the active tab; the next "Query N"
number; and the 20 most recently closed tabs. App-wide, it keeps the
selected profile. Results, messages, undo history and running state are
not saved, and nothing connects on launch: the last selected profile's
workspace shows, disconnected (the first profile when that one is gone).

- **Loading.** A workspace's tabs are read the first time its profile is
  selected; each is seeded with its text and selection, which become its
  CodeMirror state when it is first shown. If the read fails, the
  workspace shows the error and a Retry, and is never saved, so a failed
  read cannot overwrite the saved tabs.
- **Saving.** Each profile has a queue of operations (save, close,
  reopen) that run in order, one at a time. An edit, a selection change
  or any tab change schedules a save 800 ms later; the save is built from
  the state when it runs. Pending saves go out at once when the window
  hides or the page goes away. A failed save shows as a toast that stays
  until a save of that profile works (one per profile), and is retried
  on the next change. The selected profile is written only on
  a user's click, never by the start-up fallback.
- **Closing** sends the tab's title and text as they are at that moment
  (`close-tab`), after any pending save, so the text typed just before
  closing is what is kept; a blank tab is deleted rather than kept. A run
  in flight is cancelled, and the tab's session closes only once the
  close has worked: if it fails, the tab comes back as it was.
- **Reopening** (the history menu at the end of the tab bar, or ⌘⇧T for
  the most recent) runs on the same queue, after the close that listed
  the tab. The backend gives the tab a new id: the old one is a retired
  session id on a connection that may still be open.
- **Pinned** tabs come first and cannot be closed (⌘W, the middle click
  and Close show a toast, "Unpin the tab to close it.", which unpinning
  takes away). Tabs are renamed by a
  double-click or the tab's context menu; names need not be unique.

### Diagrams

The diagram view takes a schema (or a selection of tables), loads
columns and foreign keys through `quel.meta`, lays them out with elkjs
and renders them with React Flow. Export: SVG and PNG of the view, and
text as Mermaid `erDiagram` or DBML. Redshift keys are informational but
declared, so its diagrams work the same way.

## Handler API

The bridge contract. Arguments arrive as let-go values (objects as maps
with string keys); errors reject the frontend's promise with the message.

| Area | Handlers |
|---|---|
| Profiles | `list-profiles`, `save-profile`, `delete-profile`, `test-connection` (the form as it stands, saved or not, and an optional attempt id; saves nothing), `choose-file` (a SQLite file, through a native dialog) |
| Connections | `connect` (a profile id and an optional attempt id), `cancel-connect` (an attempt id: stops that connect or test), `close-db` (disconnect), `connection-status`; `open-db` (a bare path or URL, used by the smoke test, not the UI) |
| Structure | `list-schemas`, `describe-schema` (a schema's tables, views, functions, types and sequences), `describe-object` (an object's columns, indexes, keys and sequences), `completion-schema`; later `object-ddl`, `schema-ddl`, `diagram-model` |
| Execution | `run`, `fetch-page`, `cancel`, `close-result`, `close-session` |
| Export | `export-begin` (the format and a suggested file name; a save dialog; an id, or nil when canceled), `export-append` (the id and a chunk of text), `export-finish` (the id; the path), `export-abort` (the id); `export-ddl` is planned and will open a save dialog too |
| History | `list-history`, `clear-history` |
| Workspace | `load-workspace`, `save-workspace` (a profile's tabs), `close-tab` (a tab into the closed list, with its final text), `reopen-tab` (out of it, under a new id), `selected-profile`, `select-profile`, `sidebar-hidden`, `set-sidebar-hidden`, `structure-collapsed`, `set-structure-collapsed` |
| Updates | `check-update` (the current version, whether this copy can install, a newer release or nil, whether it is the skipped one), `skip-update`, `download-update` (blocks until staged and verified), `restart-to-update` |

Backend-to-frontend events: menu actions (`menu:new-tab`, `menu:run`,
`menu:check-updates`, ...), `wails:updater:download-progress` while an
update downloads, `connection-lost`, `query-finished` for runs the user navigated
away from.

## Development and builds

### Dev loop

`lgx run` starts the app with an nREPL inside it (as in wails-tasks), so
backend handlers are redefined from the editor without a restart. On the
frontend side, `lgx dev` runs Vite's dev server and the app with
`FRONTEND_DEVSERVER_URL` pointing at it. The wails package (v0.3.0) then
proxies the page's assets from Vite through Wails' own handler, so the
page keeps Wails' origin and reaches the bridge, while Vite's HMR
websocket goes to Vite directly (`server.ws.clientPort`). An edit applies
in place and keeps React state. Without the dev server, `lgx fe-watch`
rebuilds into `resources/public` and the running app reloads the window,
about a second per edit.

### Builds

`lgx build` compiles the app natively (`:target :native`, lgx 0.5.2): let-go
lowers Quel's own namespaces to Go, its dependencies run as embedded
bytecode, and `go build` links the result with the custom runtime's Go
packages. The binary is a plain Go executable, so it can be codesigned;
an `lg -b` bundle appends its payload after the executable and fails
`codesign --verify --strict`. `resources/public` is embedded through
`go:embed`, and the `production` build tag (`:go/build-tags`) drops Wails'
devtools and dev asset server and makes the wails package ignore
`FRONTEND_DEVSERVER_URL`. `:lg-version` pins a let-go `main` commit, because
`lg compile -module` and `-import` came after 1.13.0.

Only Quel's namespaces are lowered (lgx's default `:lower :project`).
Lowering a dependency that uses syntax-quoted macros from its own namespace
fails to compile today (nooga/let-go#1098). `lgx run`, `dev` and the tests
run bytecode, so a native-only failure shows up in `lgx build`.

The code has to stay compatible with the native build:

- the entry namespace is `quel.app`, not `main` (`lg compile` rejects a
  namespace whose last segment is `main`);
- `:main` starts with an `ns` form and calls `(-main)` inside
  `(when-not *compiling-aot* ...)`;
- no `with-redefs` / `alter-var-root` in application code;
- no SQL or other runtime data loaded from resources.

### Releases

Quel ships as a signed and notarized `Quel.app` for Apple Silicon and
macOS 15+, installed through a Homebrew cask in `abogoyavlensky/homebrew-tap`;
[RELEASE.md](RELEASE.md) is the procedure. `lgx package-macos` wraps the
native binary into the bundle (bundle ID `io.github.abogoyavlensky.quel`,
version from `VERSION`, deployment target 15.0 for cgo, the linker and
`Info.plist` alike, the icon from `build/macos/icon.png`).
`scripts/sign-macos.sh` signs with Developer ID, hardened runtime and a
secure timestamp, with no entitlements: none proved necessary. It
notarizes, staples, and only then writes the zip and `checksums.txt`. A
`v*` tag runs it on a `macos-15` runner with the certificate in a
temporary keychain, publishes the GitHub Release and regenerates
`Casks/quel.rb`. The cask has no `zap`, so an uninstall keeps profiles,
tabs and passwords, and it has `auto_updates true`: Quel updates itself
(below), so a plain `brew upgrade` leaves it alone and `brew upgrade
--cask quel` still upgrades it. The release fails if the zip holds
anything but `Quel.app` at its top level, which the updater requires. No
Intel or universal build, DMG or App Store.

### Updates

Quel checks GitHub Releases for a newer version 10 s after the window
opens and every 6 hours, and on Quel → Check for Updates…. A newer one
shows as a button at the right end of the top strip; its dialog skips
the version, leaves it for later, or downloads it and restarts into it.
The tabs are saved first; a failed save stops the restart unless the
user restarts anyway.

The work is Wails' own updater (`pkg/updater`), through the wails
package (`wails-v0.6.0`): it downloads the release's
`quel_VERSION_darwin_arm64.zip`, checks it against `checksums.txt`, swaps
`Quel.app` with a backup and relaunches through a helper (the same binary,
which the package's Go `init()` handles before any let-go code runs). The
package adds what Wails lacks: the staged bundle must satisfy the running
app's designated requirement, so only an update signed with Quel's
Developer ID goes in, and a release without a checksum line is refused.
Only a Developer ID-signed `.app` in a folder the user can write installs
in place; anywhere else (dev, server mode, an ad-hoc build) the dialog
gives the `brew upgrade --cask quel` command and the release page.

`quel.updates` keeps the skipped version in the `settings` table (Wails'
skip lasts only until quit): the automatic check hides it, a manual one
shows it, and a newer release is offered as usual. `QUEL_UPDATES=off`
turns the checks off (server-mode runs set it), and `QUEL_UPDATES_URL`
replaces `https://api.github.com` (e2e points it at a stub). The binary's
version is `quel.version/version`, kept equal to `VERSION` by a test.

### Testing

- **Backend**: `lgx test` against SQLite and DuckDB in-process (DuckDB in
  memory, or in temp files).
  `lgx test-pg` runs the same suite with a throwaway Postgres in Docker
  (`scripts/with-postgres.sh` sets `QUEL_PG_URL`); without it the Postgres
  tests skip. CI runs `test-pg`.
- **Redshift**: no Docker image runs it. LocalStack's Redshift is a paid
  plan that emulates the AWS API, not the SQL engine. Postgres covers
  what Quel does over pgx (connect, query, sessions, cancel, value types);
  the Redshift-specific questions under [Unverified](#unverified) wait for
  a real cluster.
- **Frontend**: Vitest for logic: the splitter, statement targeting, cell
  display and widths, the runner against a mocked bridge, and the key
  matching, command list and palette state of
  [Palettes and keys](#palettes-and-keys).
- **End to end**: `lgx smoke` drives the app in Wails' server mode over
  HTTP; `lgx smoke-pg` adds Postgres (open, cancel, the session
  surviving, paging). `lgx e2e` drives the UI with Playwright in server
  mode: paging as the grid scrolls, scripts, pinning, cancel, one
  session per tab, and the palettes and their keys (headless Chromium
  hands Ctrl+1–9 to the page). CI runs all three.
- **The macOS app**: server mode never compiles the desktop build, so it
  is checked on its own. `lgx package-macos && lgx verify-macos` on an
  Apple Silicon Mac builds the real app, checks the bundle, architecture,
  deployment target, linked libraries and build tags, and launches an
  ad-hoc signed copy with `QUEL_SECRETS=memory` and a scratch
  `QUEL_DATA_DIR`. CI's `macos` job runs it on every PR. The launch
  check is liveness only; the window, frontend and bridge need a manual
  pass (`open -n --env QUEL_SECRETS=memory --env QUEL_DATA_DIR=...`).
  `lgx test-release` covers the signing, cask, publishing and tap scripts
  with stand-ins for Apple's tools and GitHub.

## Upstream work

Quel depends on these changes outside this repo. Each is a reusable
package feature, not app glue.

| Where | Change | Needed by |
|---|---|---|
| `letgo-packages/sql` | Done in `sql-v0.3.0`: `NewCtx`/`QueryCtx`/`ExecCtx` (cancellable queries), `Conn` (sessions), a `Connectable` covering `*sql.Conn`, `ColumnTypeNames`; the shim ships in-tree | cancellation, per-tab sessions, column types |
| `letgo-packages/sql` | Done in `sql-v0.4.0`: `ConnCtx` (a session taken under a cancellable context); sqlite-v0.4.0, postgres-v0.5.0, duckdb-v0.4.0 and ragtime-v0.4.0 name it | cancelling a session dial |
| `letgo-packages/postgres` | Done in `postgres-v0.4.0`: `:postgres/cancel :request` (a cancel keeps the connection), a 10 s connect timeout unless one is set | sessions that survive a cancel |
| `letgo-packages/sql` | Not needed: let-go keeps a `[]byte` as a string with the same bytes; `quel.cells` hex-encodes it | the bytea / BLOB values |
| `letgo-packages/wails` | Done in `wails-v0.3.0`: the asset handler proxies `FRONTEND_DEVSERVER_URL` (dev builds only) | Vite HMR in the dev loop |
| `letgo-packages/wails` | Done in `wails-v0.6.0`: in-app updates over Wails' updater, with a signer check, a required checksum and helper mode in the shim's `init()` | in-app updates |
| `letgo-packages/wails` | Done in `wails-v0.11.0`: the `:services-menu`, `:hide`, `:hide-others` and `:show-all` menu roles | Quel's own app menu (About, Settings…) |
| `letgo-packages/keyring` | Done in `keyring-v0.1.0`: `put!`, `get`, `delete!` over `zalando/go-keyring` (macOS Keychain, Secret Service), and `use-memory!` for tests | saved passwords |
| new `letgo-packages/ssh` | SSH tunnels over `x/crypto/ssh` (shim-only: struct config and callbacks) | later |
| `lgx` | Done in lgx 0.5.2: `:target :native` embeds `:resource-paths`, lowers only project namespaces, and takes `:go/build-tags` under `:targets :bin` | the native build |

## Milestones

0. **Spike and project setup - SQLite.** The project skeleton, and a
   Vite + React page that calls let-go handlers through
   `@wailsio/runtime`: open a SQLite file, run a query on a session,
   cancel a runaway one. Land the `sql` context support. The spike ran
   against SQLite rather than Redshift to stay local. Done 2026-10-21:
   automated checks in server mode on 2026-10-19, the native macOS pass
   on 2026-10-21.
1. **Workhorse core - Redshift and SQLite.** First slice done 2026-10-22:
   Postgres and Redshift URLs open, run and cancel with the session
   surviving, tested against Postgres in Docker. The Redshift-specific
   checks (see [Unverified](#unverified)) wait for a cluster. Second
   slice done 2026-10-22: editor tabs with a session each; CodeMirror
   with highlighting and keyword completion; run statement, selection or
   script; a virtualized grid paging through open cursors, with cancel;
   result tabs with pinning; the messages log; HMR in the dev loop;
   checked in the native macOS window as well. Third slice done
   2026-10-23: connection profiles in the app database, their passwords
   in the Keychain, created, tested, edited and connected from the
   database panel. Structure tree done 2026-10-24: schemas, tables,
   views and columns in the sidebar, schema completion in the editor,
   one refresh button; Redshift through `pg_catalog`, unverified. Then
   history. Workspace restore done
   2026-10-23: each profile's editor tabs, their names, pins and text,
   and recently closed tabs, saved as they change and restored on
   launch with the selected profile. Row details done 2026-10-24: a
   selectable row in the grid and a read-only panel of its values, JSON
   formatted and highlighted, values and rows copied.
2. **Structure.** Indexes / dist and sort keys, constraints, functions,
   procedures, table info; DDL view and export; write confirmation and
   read-only profiles; `Cmd+K`. Indexes, keys, functions, types and
   sequences in the tree done 2026-11-02; dist and sort keys backlogged.
   Run policies (confirmation and read-only) done 2026-11-02.
3. **PostgreSQL and DuckDB.** DuckDB done 2026-11-12: profiles for a file
   or `:memory:`, sessions, cancel, the structure tree, completion, and
   nested values and intervals in the grid.
4. **Diagrams and export.** ER diagrams with export; results to CSV and
   JSON; copy-as formats. Results to CSV, JSON and Markdown (copy or save)
   done 2026-10-31.
5. **Later.** SSH tunnels, Redshift IAM authentication, inline editing,
   Redis, Linux.

## Unverified

Assumptions this design rests on that have not been checked yet. The spike
settles them; update this section when it does.

- pgx (through `database/sql`) connects to Redshift and runs queries
  without type or protocol errors. Fallback:
  `default_query_exec_mode=simple_protocol` in the DSN.
- Cancelling a context sends a cancel request that Redshift honours.
- The Redshift catalog sources in the introspection table behave as
  described, including `SHOW TABLE` and `svv_all_*` permissions for
  non-superusers.
- The structure tree on Redshift (first released build, against a real
  cluster, as a non-superuser): `list-schemas`, `describe-schema`,
  `describe-object` and `completion-schema` answer, including the
  functions query (`pg_proc` without `prokind`, `oidvectortypes`) and the
  keys query (`pg_constraint`, `any(conkey)`, `pg_get_constraintdef`); Redshift's internal
  schemas stay hidden (the filter drops `pg_*` and
  `information_schema` only); and how long `completion-schema` takes on
  a large cluster.
- The released app, installed from the cask and launched from Finder,
  saves and reads a profile's password in the Keychain under the hardened
  runtime (checked at the first release, with a scratch profile).

### Settled by milestone 0 (2026-10-19 and 2026-10-21)

- The bridge works from a Vite-built page served by the wails package,
  with `@wailsio/runtime` 3.0.0-beta.30 from npm (the version the package
  pins): handlers answer, events arrive, a thrown error rejects the
  promise with its message. Checked in server mode with headless Chromium.
  The Vite dev server is not used; see [Dev loop](#dev-loop).
- Column types: `sql.shim/ColumnTypeNames` returns them as strings.
  pgx reports a type it cannot name as its OID; `quel.cells/type-names`
  gives Redshift's `SUPER` (OID 4000) its name. Other unnamed types are
  in `docs/backlog/pg-unnamed-types-show-oid.md`.
- Cancelling a context stops a running SQLite query promptly (modernc
  calls `sqlite3_interrupt`; the error is `context canceled`), and a
  cancel can arrive before the first row. The session stays usable.
- `sql.core/returns-rows?` misroutes two SQLite cases: `PRAGMA` returns
  rows, and a `WITH` whose outer statement writes does not.
  `quel.exec/rows?` handles both.
- let-go 1.13.0's `(str (random-uuid))` is the tagged `#uuid "..."` form,
  unlike Clojure's; `quel.conn` extracts the bare UUID.
- The native macOS window (macOS 26.7.1, arm64; 2026-10-21): the wails
  package's v0.2.0 window, menus (app, File, Edit, Window), the open-file
  dialog and accelerators work; cancel ends the runaway query with the
  window responsive; `fe-watch` reloads the window and an nREPL
  redefinition takes effect on the next call; `lgx build && ./bin/quel`
  and `open bin/quel` show the embedded page; `Cmd+Q` exits cleanly.

## Open questions

- **Redshift authentication** beyond user and password: IAM
  (`GetClusterCredentials`, Serverless `GetCredentials`) or SSO - which
  ones, and when.
