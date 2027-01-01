# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.0] - 2027-01-01

Rerun `prisma generate` after upgrading: the length limits and the custom constraint names come
from the regenerated descriptors.

### Added

- `schema.safeWrite(input, write)` on the schema `createSchema` returns: parses the input, runs
  the write and resolves to `{ success: true, data }` or `{ success: false, issues }`, with no
  `try` in the route. A lost race on a unique constraint of the schema becomes the issue the
  pre-check adds; any other error is thrown, Prisma errors as their typed class; a `ZodError`
  thrown inside the write is rethrown, never reported as a validation error of the request.
- MySQL and SQLite are tested: the suite runs against real MySQL 8.4 (`@prisma/adapter-mariadb`)
  and SQLite (`@prisma/adapter-better-sqlite3`) next to Postgres. The README has a "Supported
  databases" table of what each typed error carries per database.
- `PrismaForeignKeyError.fieldName` on MySQL with Prisma 7.10 (it was `""`): the driver ships the
  column names, several joined with `", "`.
- A unique constraint with a custom database name (`@@unique([a, b], map: "my_name")`) is matched
  by `createSchema`: the generator writes the name into the descriptor (`constraints`), so a lost
  race on Prisma 7.10+ gives the pre-check's issue instead of being rethrown.
- `toZodIssues(e, { constraint })`: restricts the conversion to the constraint with that database
  name. With `fields` next to it, the name decides when the error carries one and `fields` when
  it does not (SQLite, older Prisma).
- The generator turns `@db.VarChar(n)` / `@db.Char(n)` into a length limit on Postgres, MySQL and
  CockroachDB, so an over-long string fails validation with Zod's `too_big` at the field instead
  of failing the write with `P2000`. It counts characters as the database does (12 emoji fit a
  `VarChar(12)`), which `z.string().max(n)` does not.

### Fixed

- An unexpected `meta` shape (a non-string entry in `constraint.fields` or `meta.target`) made
  `handlePrismaError` throw a `TypeError` in place of the Prisma error. It now gives
  `fields: []`.

## [0.4.0] - 2026-12-30

### Added

- `PrismaUniqueConstraintError.constraint`: the database name of the violated constraint
  (`"User_email_key"`) on Prisma 7.10+ with a driver adapter, `undefined` on the older shapes.
  Verified on Postgres only. There it is exact where `fields` is derived from that name and can be wrong: a column containing `_`
  (`join_code` gives `fields: ["join", "code"]`) or a custom constraint name (`fields: []`).

### Changed

- The demo uses Prisma's `prisma-client` generator and runs in CI (`demo` job), so a regression
  of the 0.3.1 fix fails the build.

## [0.3.1] - 2026-12-29

### Fixed

- `zod-bridge/prisma` could not be imported in a project that uses Prisma's `prisma-client`
  generator (client generated into the project): it imported `@prisma/client`, which throws
  `Cannot find module '.prisma/client/default'` there, and `instanceof` would not have matched
  the generated client's error class anyway. The adapter now imports nothing from
  `@prisma/client` and recognises a Prisma known request error by its shape. Prisma 5's
  `NotFoundError` (from `findUniqueOrThrow`) is recognised as before.

### Added

- `isPrismaKnownRequestError(err)` and the `PrismaKnownRequestError` type, the shape check the
  adapter uses.

### Changed

- The `cause` of a typed error is typed as `PrismaKnownRequestError` (`Error` with `code`,
  `meta`, `clientVersion`) instead of Prisma's class. The `cause` of the `PrismaNotFoundError`
  thrown by `findOrThrow` is an `Error` with that shape, no longer an instance of Prisma's class.

- README: create and update use two schemas (no `id` on create, a required `id` on update)
  instead of one schema with an optional `id`, which let a client-supplied `id` on create skip the
  uniqueness check for that row.

## [0.3.0] - 2026-12-29

### Added

- `llms.txt` at the package root: the API, the three rules and copy-paste examples in under 150
  lines, for AI agents deciding whether and how to use the library.
- README: a "For AI agents" section with when to use the library, the three rules (`parseAsync`,
  validate the object for updates, pair `unique()` with `handlePrismaError`) and a snippet for a
  project's `CLAUDE.md` / `AGENTS.md`.

### Changed

- README opens with the Prisma versions and where each one puts the fields of a `P2002`, then the
  before / after comparison and `createSchema`.
- README and `llms.txt` say the generator needs the Prisma 7 CLI: `prisma@8` has no
  `prisma generate`.
- `package.json` description and keywords name the error codes, the generator and the schema
  bridge.

### Fixed

- README samples: the update examples read `id` while declaring it
  (`const { id } = await parseAsync({ ...input, id })`, a `ReferenceError`); they now take it from
  the route. The Quick start create schema no longer accepts an `id` from the client.

### Deprecated

- `uniqueComposite()`: use `unique()`, which it has always been an alias of. The export keeps
  working; the docs show only `unique()` with `prismaUniqueComposite` for multi-column
  constraints.

## [0.2.0] - 2026-11-25

### Changed

- Typed error messages now name the fix after the problem (`<problem>. Fix: <what to do>.`), and
  say to inspect `error.cause.meta` when the fields could not be read. The problem prefix is
  unchanged (`Unique constraint failed on: email`); code comparing `message` for equality must
  switch to `instanceof` / `code`.

### Added

- `npx zod-bridge doctor [dir] [--json]`: lists hand-rolled Prisma error handling in a project
  (the quoted codes `"P2002"`, `"P2003"`, `"P2025"`, `"P2014"`, and reads of `meta.target` /
  `meta.field_name`) as `file:line:column` with the zod-bridge replacement for each. Read-only,
  always exits 0; `--json` for scripts and AI agents.
- `createSchema(model, descriptor, options)` in `zod-bridge/prisma`: the Zod schema of a Prisma
  model with a uniqueness check for every `@unique` / `@@unique`, update exclusion through the
  model's real primary key, and `schema.toZodIssues(err)` to report a lost race as the issue the
  pre-check produces. `pick` or `omit` is required: the columns the client may send are always
  stated. Other options: `fields` (overrides), `mode: "update"` (primary key required, the rest
  optional) and `unique` (message / path per constraint). `DateTime` columns accept a `Date` or
  an ISO 8601 string with `Z` or an offset, and parse to a `Date`.
- A Prisma generator (`provider = "zod-bridge"`, shipped as the package binary) that writes the
  model descriptors `createSchema` reads, and `defineModel` to type them.
- JSDoc with `@example` on every public export, shipped in the `.d.ts`.
- `toZodIssues(err, options?)` in `zod-bridge/prisma`: one error shape for both layers. Returns the
  issues of a `ZodError`, or for a `PrismaUniqueConstraintError` the same issue `unique()` produces
  (`{ code: "custom", message, path }`), and `undefined` for anything else, so a route needs a
  single error branch. `fields` restricts the conversion to one constraint; `path` overrides the
  path read from the database error.

### Fixed

- `unique()` with `options.path` on an object-level check (`unique(z.object(...),
  prismaUnique(prisma.user, "email"), { path: ["form"] })`) queried the database for an email that
  had already failed validation: only issues under `path` were considered. Issues on the field the
  check reads now skip the lookup too.

- `unique()` used inside `z.object` with a check fn that carries a path hint
  (`z.object({ email: unique(z.email(), prismaUnique(prisma.user, "email")) })`) reported the issue
  at `["email", "email"]` and queried the database even when the field had already failed
  validation. The hint now applies only when the parsed value is a plain object; a field-level
  check of any type (string, number, Date, array, Decimal) reports at `["email"]`.
- `prismaUnique` treated a bare `Date`, `Buffer` or `Decimal` value as the object form and
  skipped the check. Only plain objects are read as "an object holding the field" now.

## [0.1.0] - 2026-11-12

First release.

### Added

- `unique()` and `uniqueComposite()`: async uniqueness validators for Zod v4. The check function
  is skipped when the value already has an issue. `options.path` sets where the issue is reported.
- `prismaUnique` and `prismaUniqueComposite`: Prisma check functions for the validators above.
  On update, the record is excluded from the check automatically through `primaryKey` (default
  `"id"`). An `excludeWhere` option overrides this. Absent, `null` and filter-shaped (plain object)
  values are never sent to the database.
- Typed Prisma errors, each extending `PrismaBridgeError` and keeping the original error as `cause`:
  - `PrismaUniqueConstraintError` (P2002) with `fields`
  - `PrismaNotFoundError` (P2025)
  - `PrismaForeignKeyError` (P2003) with `fieldName`
  - `PrismaRelationViolationError` (P2014) with `relationName`
- `handlePrismaError` and `findOrThrow`.
- Support for Prisma 5 to 7 error shapes, including the Prisma 7.10+ driver-adapter shape that
  reports only the index name.
