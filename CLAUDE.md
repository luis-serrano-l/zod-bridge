# CLAUDE.md

Guidance for Claude Code when working in this repository. Keep it accurate: when you change
scripts, CI, exports, or a design decision, update the matching section here.

## What this is

**zod-bridge** — the async validation layer Zod lacks. Four things:

1. Typed Prisma error classes (`P2002` → `PrismaUniqueConstraintError`, etc.) plus `handlePrismaError`
   and `findOrThrow`.
2. DB-aware async uniqueness validators for Zod v4 (`unique()`, single-field or composite), with Prisma
   check functions (`prismaUnique`, `prismaUniqueComposite`).
3. A schema bridge: a Prisma generator writes model descriptors, `createSchema` turns one into a
   Zod schema with both layers wired, and `schema.safeWrite` runs parse + write in one call.
4. `zod-bridge doctor`: a read-only CLI that lists hand-rolled Prisma error handling in a project.

Long-form docs live elsewhere; do not duplicate them here:

- `README.md` — user-facing API and examples
- `llms.txt` — the same API condensed for AI agents (under 150 lines, shipped in the package);
  update it with the README when the public API changes
- `DECISIONS.md` — design decisions with rationale
- `ROADMAP.md` — phases, milestone table, how to add adapters and DB providers

## Commands

```bash
npm run build            # tsup → dist/ (ESM only, .d.ts bundled)
npm run lint             # biome check: format + lint for *.ts and *.json (config: biome.json)
npm run format           # same, applying safe fixes
npm run typecheck        # tsc --noEmit -p tsconfig.test.json: src + tests, strict
npm test                 # vitest run — unit + Postgres + MySQL + SQLite (Postgres and MySQL need Docker)
npm run test:unit        # tests/*.test.ts — no DB, no Docker, fast
npm run test:integration # tests/integration/postgres.test.ts — real Postgres via testcontainers
npm run test:mysql       # tests/integration/mysql.test.ts — real MySQL 8.4 via testcontainers
npm run test:sqlite      # tests/integration/sqlite.test.ts — a SQLite file, no Docker
npm run test:watch
npx vitest run tests/prisma.test.ts   # single file
npm run generate:clients # regenerate the three clients (Postgres, SQLite, MySQL) after editing a prisma/schema*.prisma
npm run generate:models  # build, then rewrite tests/generated/zod-bridge.ts through a real `prisma generate`
npm run build && node dist/cli.js doctor [dir] [--json]   # the doctor command from source
cd examples/demo && docker compose up --build --abort-on-container-exit && docker compose down -v
```

Requirements: Node ≥ 22.12 (`engines`), Docker for integration tests and the demo.

Before committing: `npm run lint && npm run typecheck && npm run test:unit`. Run `npm test` if you touched
`src/adapters/prisma/errors.ts`, a `prisma/schema*.prisma`, or anything under `tests/integration/`.
The three schema files hold the same models (MySQL and SQLite leave out `Event`; SQLite has no
`@db.` types): change them together. Run `npm run generate:models` and commit the result if you touched `prisma/schema.prisma` or
`src/adapters/prisma/generator/` (CI fails on a stale `tests/generated/`).

## Layout

```
src/
  index.ts                    # root entry: re-exports core only (must stay DB-free)
  core/index.ts               # unique(), uniqueComposite (deprecated alias), UniqueOptions — no DB imports
  adapters/prisma/
    index.ts                  # zod-bridge/prisma entry
    errors.ts                 # error classes + meta-shape parsing (the fragile part)
    helpers.ts                # handlePrismaError, findOrThrow, toZodIssues, prismaUnique, prismaUniqueComposite
    schema.ts                 # createSchema, defineModel, ModelDescriptor
    generator/                # Prisma generator: emit.ts (DMMF → source), rpc.ts (protocol), run.ts (stdin loop)
  cli.ts                      # the `zod-bridge` binary: `doctor` → doctor/run.ts, no command → the generator
  doctor/                     # scan.ts (pure: source text → findings), run.ts (walk, args, text / JSON report)
  internal/error-adapter.ts   # single place to swap in Prisma-native typed errors if they ever ship
  internal/plain-object.ts    # isPlainObject, shared by core and adapters — must stay DB-free
  internal/messages.ts        # uniqueMessage(), shared by unique() and toZodIssues — must stay DB-free
tests/
  core.test.ts, prisma.test.ts        # unit (mocked PrismaClientKnownRequestError)
  schema.test.ts, generator.test.ts   # unit: createSchema (mock delegate), emitter + generator protocol
  doctor.test.ts                      # unit: scanner on fixture strings, runDoctor on a temp directory
  types.test.ts                       # compile-time checks via @ts-expect-error (enforced by typecheck)
  generated/zod-bridge.ts             # generator output for prisma/schema.prisma, committed (generate:models)
  integration/postgres.test.ts        # real Postgres
  integration/setup.ts                # vitest globalSetup of the Postgres project: starts container, runs db push
  integration/mysql.test.ts           # real MySQL 8.4: starts its own container in beforeAll
  integration/sqlite.test.ts          # a SQLite file in a temp directory (better-sqlite3), no Docker
prisma/schema.prisma, prisma.config.ts  # test schema: User (unique email), Post (FK), Like (composite unique), Event (DateTime),
                                      #   Classroom (@@map, @map snake_case column, @db.VarChar(12), @@unique with map: "...")
prisma/schema.mysql.prisma, schema.sqlite.prisma  # the same models per provider, clients in node_modules/.prisma/client-{mysql,sqlite}
vitest.config.ts                      # projects: unit, integration (Postgres), mysql, sqlite
scripts/generate-test-models.mjs      # runs the built generator on prisma/schema.prisma + a temp generator block
examples/demo/                # dockerized consumer app; installs the lib from a packed tarball
.github/workflows/            # test.yml, compat.yml, publish.yml
.claude/skills/               # release-check (pre-publish gates), prisma-error-shape (new meta shape workflow)
.claude/agents/               # prisma-compat-checker (test against a Prisma version in a temp copy)
```

Package exports (tsup entries must match `package.json` `exports`):

| Import | Source | Rule |
|---|---|---|
| `zod-bridge` | `src/index.ts` | Never import `@prisma/client` here. Core must work with any future adapter. |
| `zod-bridge/prisma` | `src/adapters/prisma/index.ts` | Only place that touches Prisma. Imports nothing from `@prisma/client`, not even types (see the rule below). |
| `bin: zod-bridge` | `src/cli.ts` | `zod-bridge doctor` when `argv[2] === "doctor"`, otherwise the Prisma generator (`provider = "zod-bridge"`; Prisma spawns it without arguments). Must import neither `zod` nor `@prisma/client`: it only reads and writes text. |

Adding an adapter (Drizzle, Kysely): new folder `src/adapters/<name>/`, new tsup entry, new
`exports` key. Core and the Prisma adapter stay untouched. See ROADMAP.md.

## Public API (current)

```ts
// zod-bridge
unique(schema, check, options?: string | { message?, excludeWhere?, path? })   // returns schema.superRefine(async ...)
uniqueComposite === unique   // @deprecated alias, still exported; docs and examples use unique() only
type UniqueOptions<TExclude = unknown>   // TExclude = type of excludeWhere, inferred from the check fn

// zod-bridge/prisma
type PrismaKnownRequestError = Error & { code; meta?; clientVersion }   // structural: the `cause` of every typed error
isPrismaKnownRequestError(err): err is PrismaKnownRequestError   // Error + name "PrismaClientKnownRequestError" + string code (or Prisma 5's "NotFoundError" with P2025)
abstract class PrismaBridgeError   { code: string }   // base of the four classes below
class PrismaUniqueConstraintError   { code: "P2002"; fields: string[]; constraint: string | undefined }   // constraint: DB index name, only on the 7.10+ shape
class PrismaNotFoundError           { code: "P2025" }
class PrismaForeignKeyError         { code: "P2003"; fieldName: string }   // "" on SQLite (the driver names no column); several columns joined with ", " on MySQL
class PrismaRelationViolationError  { code: "P2014"; relationName: string }
handlePrismaError(err): never       // rethrows typed, or rethrows the original untouched
findOrThrow(() => Promise<T | null>): Promise<T>
toZodIssues(err: unknown, options?: string | { message?, path?, fields?, constraint? }): z.core.$ZodIssue[] | undefined
// ZodError → a copy of its issues; PrismaUniqueConstraintError or raw P2002 → [{ code: "custom", message, path }],
// equal (toEqual) to the issue unique() adds when given the same message/path; anything else
// (other Prisma codes, the other typed errors) → undefined. Default message is unique()'s
// (uniqueMessage, src/internal/messages.ts); default path is [field] for one field, [] for composite/unreadable.
// The default path is read from the DB error: equal to unique()'s only for a top-level z.object on
// an unmapped column; nested / bare-scalar / @map callers pass `path`. `fields` (DB column names,
// any order, also matched when equal once joined with `_`) restricts conversion to that constraint
// and sets the default path; no match, unreadable fields or an empty list → undefined.
// `constraint` (the database name, for `map: "..."` constraints) is the same guard by name: when
// the error ships a name and the guard has one, the name alone decides; `fields` is the guard
// only when one side has no name (SQLite, Prisma ≤ 7.9).
// handlePrismaError and toZodIssues share one code→class mapping (toTyped in helpers.ts).
prismaUnique(model, field, { primaryKey? })            // check fn for unique(); scalar or object value
prismaUniqueComposite(model, fields, { primaryKey? })   // check fn for unique() on a composite constraint
// Object value + primaryKey fields present (default "id") → that record is excluded (NOT) automatically.
// prismaUnique reports at path [field] in object form. excludeWhere (typed as WhereInput) overrides.
// Every typed error keeps the original PrismaClientKnownRequestError as `cause` (findOrThrow
// builds a look-alike Error with name / code "P2025": it has no Prisma class to construct).
// unique() skips the check fn when the value already has an issue at/under the check's path or
// its path hint (any issue when there is neither). options.path overrides where the issue is
// reported, not which field's issues cause the skip.
// The check fn's path hint applies only when the parsed value is a plain object (isPlainObject in
// src/internal/plain-object.ts, shared by core and prismaUnique): field-level use inside z.object
// reports at the field root (Zod adds the parent key), never at [field, field].
// Prisma checks return true (no query) when a checked field is absent, null (SQL NULLs never
// conflict) or a plain object (Prisma would read it as a filter: an oracle if the schema allows it).

// zod-bridge/prisma — schema bridge
defineModel({ name, shape, primaryKey, unique, columns?, constraints? })   // called by the generated file only
// constraints: { <custom database name>: [fields] }, one entry per unique index declared with map: "..."
createSchema(model, descriptor, { pick | omit (one required), fields?, mode?: "create" | "update", unique?: { fields, message?, path? }[] })
// → z.object(...) of the selected fields with one object-level unique() per @unique/@@unique whose
// fields the schema holds (primaryKey from the descriptor, never the "id" convention), plus
// schema.toZodIssues(err): toZodIssues with a `fields` guard per constraint (@map column names),
// undefined for a constraint the schema does not validate (a constraint with a custom database
// name gets one conversion per name, tried first), and
// schema.safeWrite(input, write): Promise<{ success: true, data: T } | { success: false, issues }>:
// safeParseAsync → write(parsed) → a unique conflict the schema validates becomes its issue;
// everything else is rethrown through handlePrismaError; a ZodError thrown by `write` is rethrown
// as is (server data, not the request). mode "update": primary key required
// (unwrapped from .optional()), everything else optional. Throws at build time on a delegate /
// descriptor mismatch ($name), on a `unique` rule that matches no constraint of the schema, and
// when neither pick nor omit is given (also a type error; `omit: []` means every column).

// Prisma generator (schema.prisma): generator zodBridge { provider = "zod-bridge" }
// options: output (a .ts file, default ./generated/zod-bridge.ts next to the schema), importPath
// (default "zod-bridge/prisma"). Emits `export const <Model>Model = defineModel({...})` per model:
// create-input shape (defaults → .optional(), nullable → .nullish(), lists → z.array().optional(),
// relations and Unsupported skipped), primaryKey ([] if none), unique groups, columns for @map,
// constraints for unique indexes with a custom name (DMMF datamodel.indexes[].dbName).
// String + @db.VarChar(n) / @db.Char(n) → a file-level `maxChars(n)` (emitted only when used, and
// only when the datasource provider is postgresql / mysql / cockroachdb, read from the generate
// request's datasources[0].activeProvider): a superRefine that counts code points, as those
// databases do, and adds Zod's `too_big`. Do not replace it with z.string().max(n): that counts
// UTF-16 units and refuses strings the column stores.
// DateTime → a file-level `dateTime` const (emitted only when used): Date or ISO 8601 string with
// Z / offset in, Date out. That is exactly what Prisma accepts; do not loosen it to z.coerce.date().

// CLI: npx zod-bridge doctor [dir | file] [--json]
// Textual scan of .ts/.tsx/.js/.jsx/.mts/.cts/.mjs/.cjs (not .d.ts; node_modules, dist, coverage,
// dot-directories, symlinks and whole-line comments skipped; build / out skipped only next to a
// package.json; an explicit file is scanned whatever its extension) for the quoted codes
// "P2002" / "P2003" / "P2025" / "P2014" (also as an unquoted object key) and reads of meta.target / meta.field_name (also
// meta?. / meta!. / (meta as T). / ["target"]). Prints `file:line:column  rule  source` and the
// replacement; --json prints
// { root, filesScanned, findings: [{ file, line, column, rule, source, replacement }], errors }
// and nothing else on stdout (usage mistakes and unreadable paths go into `errors`; --help → { usage }).
// `source` is cut to 200 characters around the match; arguments after `--` are paths.
// Read-only, exit code 0 always (also on a missing directory or an unknown flag): no --strict.
// The binary itself: no argument → generator; `doctor` → doctor; `help` / `--help` → usage;
// any other command → usage on stderr, exit 1 (a typo must not start the generator).
```

No typed class for other Prisma codes (P2034, P2000, P2011): owner decision with the criterion in
DECISIONS.md ("Which Prisma codes get a class"). `safeWrite` exists only on the `createSchema`
result; a standalone one for hand-written `unique()` schemas was deferred (DECISIONS.md).

`handlePrismaError` takes **no options object**. A per-constraint message map was considered and
dropped (see DECISIONS.md); Phase 4's `createSchema` is where that translation belongs.

## Rules that are easy to get wrong

- **No import from `@prisma/client` in `src/`, runtime or type.** With the `prisma-client`
  generator the client is generated into the project and `node_modules/.prisma/client` does not
  exist, so `import "@prisma/client"` throws (`Cannot find module '.prisma/client/default'`) and
  the error class is another object than the generated client's. Prisma errors are recognised by
  shape (`isPrismaKnownRequestError` in `errors.ts`), never with `instanceof`. Found by the
  real-app trial (2026-12-29); a unit test in `tests/prisma.test.ts` greps the sources for it,
  and the demo runs on the `prisma-client` generator, where such an import throws (CI job `demo`).
  Tests may import `@prisma/client`: this repo's schema uses `prisma-client-js`.
- **`unique()` requires `parseAsync`.** It uses an async `superRefine`; `.parse()` throws at
  runtime. Every example and test must use `parseAsync` / `safeParseAsync`.
- **The Zod check is best-effort; `handlePrismaError` is the safety net.** Two concurrent requests
  can both pass the refine and one fails at insert. Always show them together in examples. This is
  a documented feature, not a gap to "fix".
- **`toZodIssues` must stay equal to what `unique()` emits.** Same keys (`code`, `message`, `path`),
  same default message, same default paths. If `unique()`'s issue changes, change both; the
  equality tests in `tests/prisma.test.ts` and the integration suite pin it. It converts only the
  unique-constraint error (see DECISIONS.md for why foreign key is excluded).
- **Update exclusion is implicit and comes from the parsed value.** Validate the object
  (`unique(z.object({ id, email }), prismaUnique(prisma.user, "email"))`) and merge the route id
  in before parsing. A `unique()` on the field inside `z.object` cannot see `id`: Zod refinements
  only see their own value, and Zod v4 has no parse-time context. `excludeWhere` (a Prisma `where`
  fragment merged as `NOT`) is the explicit override, never an `excludeId`.
- **Prisma exposes no primary-key info at runtime.** `Prisma.dmmf.datamodel` fields carry only
  `name`/`kind`/`type` in Prisma 7; the `.d.ts` declares `isId`/`primaryKey` but they are
  `undefined`. That is why `primaryKey` is a convention (`"id"`) with an option, not derived.
- **`createSchema` has no "every column" default.** `pick` or `omit` is required (types + a
  build-time throw). Examples lead with `pick`; never show a call without one of them.
- **`createSchema` cannot be reshaped afterwards.** Zod throws on `.pick()` / `.omit()` of an
  object with refinements, and `toZodIssues` lives only on the returned instance. Selection goes
  through the `pick` / `omit` options; do not document `UserSchema.omit(...)`.
- **The generated descriptor is Biome-formatted source.** `emit.ts` writes 2-space, no-semicolon,
  double-quoted code so `tests/generated/` passes `npm run lint`; keep that when changing it.
- **The generator protocol is hand-written** (`rpc.ts`): one JSON-RPC request per stdin line,
  one response per **stderr** line, methods `getManifest` and `generate`. No
  `@prisma/generator-helper` dependency. Anything printed to stderr that is not JSON shows up as a
  generator error in Prisma.
- **`doctor` always exits 0.** It is a report for people and agents, not a CI gate (owner
  decision, DECISIONS.md). Do not add `--strict` or a non-zero exit. Its replacement texts
  (`REPLACEMENTS` in `src/doctor/scan.ts`) name public exports: update them when the API changes.
- **Composite fields are arrays** (`["userId", "postId"]`), never comma-joined strings.
- **Error field extraction is version-dependent** (`errors.ts`). Order of fallbacks, keep it:
  1. `meta.driverAdapterError.cause.constraint.fields` — Prisma 7 + driver adapter, ≤ 7.9; on
     7.10 still what SQLite ships for P2002 and MySQL for P2003
  2. `meta.driverAdapterError.cause.constraint.index` + `cause.table` — Prisma 7.10+ on Postgres
     and MySQL (P2002; Postgres also P2003), only the index name ships (`User_email_key`, `Post_authorId_fkey`); fields are derived by splitting on `_`
     (best effort: a field containing `_` will split wrongly; the index name itself is exposed
     as `PrismaUniqueConstraintError.constraint`, the exact value for those cases)
  3. `meta.target` (`string | string[]`) / `meta.field_name` — Prisma ≤ 6 and Prisma 7 without adapter
  Postgres quotes camelCase identifiers; always pass through `unquote`.
  Every read of `meta` is guarded (`isStringArray`, `typeof`): an unexpected shape gives
  `fields: []` / `fieldName: ""`, never a `TypeError` thrown from the error handler.
  SQLite's P2003 ships `constraint: { foreignKey: {} }`: no column, so `fieldName` is `""` there.
  When adding a new shape, add a unit test in `tests/prisma.test.ts` with the raw `meta` literal.
- **Zod v4 only.** No v3 compatibility code. `instanceof`, the issue API, and internals differ.
- **`zod` and `@prisma/client` are peerDependencies** (Prisma optional). Never move them to
  `dependencies` — a second Zod copy breaks `instanceof`.
- **`src/index.ts` stays DB-free.** Typecheck won't catch a stray Prisma import; review for it.

## Pinned versions and why

| Package | Pin | Reason |
|---|---|---|
| `typescript` | 6.x | tsup's `.d.ts` bundler crashes on TS 7.0 (compiler API returns in 7.1). `ignoreDeprecations: "6.0"` in tsconfig silences the `baseUrl` deprecation tsup's dts step triggers. |
| `testcontainers` / `@testcontainers/postgresql` | 11.x | v12 needs Node ≥ 22.22. |
| `prisma` (CLI) | 7.x | `prisma@8` is a different product: no `prisma generate` or `db push` (`CLI.V7_COMMAND`), `prisma/config` exports `definePrismaConfig`, and there is no `@prisma/client@8` or `@prisma/adapter-pg@8` (both `latest` = 7.10.1, checked 2026-12-30). Supporting the Prisma 8 ORM would be a new adapter (ROADMAP.md), not a peer-range change. |
| `@types/node` | 22.x | Matches the `engines` floor (Node ≥ 22.12): newer types would let code use APIs Node 22 lacks. |
| `@prisma/client` peer | `^5 \|\| ^6 \|\| ^7` | Tested against 7.10+; older shapes handled by the fallbacks above. |

Do not bump these without checking the reason still holds.

## Testing

- **Unit** (`tests/*.test.ts`): construct `Prisma.PrismaClientKnownRequestError` with a literal
  `meta` and assert the typed class. No DB. Add one here for every error-shape change.
- **Integration** (`tests/integration/postgres.test.ts`): `postgres:16-alpine` via testcontainers.
  `setup.ts` sets `DATABASE_URL` and runs `prisma db push`. Pins real `meta` shapes, the race
  window (`unique()` + `handlePrismaError`), composite unique, FK, and not-found. 60s timeout.
- **MySQL** (`tests/integration/mysql.test.ts`, `mysql:8.4`) and **SQLite**
  (`tests/integration/sqlite.test.ts`, `better-sqlite3`): the same behaviour on the other two
  providers, each with its own schema file and generated client, and each pinning its raw `meta`.
  `npm test` runs all four projects; SQLite needs no Docker and runs in the CI `unit` job.
- **Demo** (`examples/demo`): builds and `npm pack`s the library, installs the tarball in a plain
  consumer app on the `prisma-client` generator (client in `prisma/generated/client`, no
  `node_modules/.prisma/client`), runs `prisma generate` with the `zod-bridge` generator, runs every feature against Postgres and
  `npx zod-bridge doctor` on `legacy/users.ts`. Use it to verify the published artifact
  (exports map, `.d.ts`, ESM resolution), not just the source.

Prisma 7 specifics used here:
- No `url` in `schema.prisma`; connection comes from `prisma.config.ts` reading `DATABASE_URL`.
- `new PrismaClient({ adapter: new PrismaPg(connectionString) })` — driver adapter is required.
- Prisma 7 cannot switch `provider` via env; another DB means another schema file (ROADMAP.md),
  as `prisma/schema.mysql.prisma` and `prisma/schema.sqlite.prisma` are.
- MySQL goes through `@prisma/adapter-mariadb` (needs `allowPublicKeyRetrieval: true` against
  MySQL 8.4), SQLite through `@prisma/adapter-better-sqlite3`.

## CI and release

- `test.yml` — on push to `main` and every PR. `unit` job: lint + typecheck + unit tests + the SQLite suite + `npm run build` +
  generated-descriptor
  freshness check (`scripts/generate-test-models.mjs` + `git diff --exit-code tests/generated`) +
  `npm pack --dry-run` on Node 22 and 24.
  `integration` job: Node 22, Docker available on the runner; the Postgres suite, then the MySQL suite.
  `demo` job: `docker compose up --build --abort-on-container-exit --exit-code-from demo` in
  `examples/demo`: the packed tarball in a consumer app on the `prisma-client` generator.
- `compat.yml` — weekly (Monday 06:00 UTC) and manual: installs `@prisma/client@latest` with
  `prisma` and the three driver adapters (`adapter-pg`, `adapter-mariadb`, `adapter-better-sqlite3`) pinned to that same version (the `prisma` package's own `latest`
  tag once pointed at an 8.0 RC, a CLI/client mismatch), plus `zod@latest`, over the lockfile and runs typecheck + full tests,
  then builds and runs the generator through that `prisma generate` (the hand-written protocol).
  A red run usually means a new error `meta` shape (see the `prisma-error-shape` skill).
- `dependabot.yml` — weekly npm (dev deps grouped; majors of the pinned packages ignored) and
  GitHub Actions updates. Actions are pinned to commit SHAs; `test.yml`/`compat.yml` run with
  `contents: read` only.
- `publish.yml` — on `v*` tag push: typecheck, full tests, build, `npm publish --provenance`.
  Uses npm trusted publishing (OIDC): no token or secret. Needs `id-token: write` (present),
  npm ≥ 11.5.1 (the job installs npm 11), and the Trusted Publisher entry on npmjs.com pointing at
  `luis-serrano-l/zod-bridge` + `publish.yml` (renaming the workflow file breaks publishing).
- **Every job runs `npm run generate:clients` right after `npm ci`** (`prisma generate` for each
  of the three schema files). Prisma 7 dropped the postinstall
  auto-generate, so a fresh runner has no `node_modules/.prisma/client`: without it typecheck fails
  with `Module '"@prisma/client"' has no exported member 'Prisma'` (a missing client, not a real
  type error) and the integration suite fails to import. It passes locally only because your
  `node_modules` already holds a generated client. Any new job needs the same step.
- **Before any publish**: test the package in a real project first (`npm link` or install the
  tarball from `npm pack`), or at minimum run the demo. Never tag a release without this.

## Conventions

- ESM only, `verbatimModuleSyntax`: use `import type` for types and `.js` extensions on relative imports.
- `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` are on; index with `?.["key"]` and
  don't assign `undefined` to optional props.
- No semicolons, double quotes, 2-space indent (enforced by Biome, `npm run lint`; Markdown and YAML are not formatted by it).
- Commit messages: conventional prefixes (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).

## Status

Phase 0 ✅ · 0.5 ✅ · 1 (typed errors) ✅ · 3 (Zod extension) ✅ · 4 (schema bridge) ✅ · `doctor` CLI ✅.
`0.2.0` is published on npm with provenance (2026-11-25, tag `v0.2.0`): `toZodIssues`,
`createSchema`, the generator and `doctor`. It was the first release through npm trusted
publishing (OIDC, no token); the Trusted Publisher entry on npmjs.com must keep an empty
environment name, or `npm publish` fails with E404. Run the `release-check` skill before any
release.

`0.3.0` is published (2026-12-29, tag `v0.3.0`): docs and positioning (README first screen,
"For AI agents", `llms.txt`), `uniqueComposite` deprecated.
`0.3.1` is published (2026-12-29, tag `v0.3.1`): the adapter no longer imports `@prisma/client`,
so it loads in projects on the `prisma-client` generator (0.3.0 and earlier do not).

`0.4.0` (2026-12-30, tag `v0.4.0`): `PrismaUniqueConstraintError.constraint`, the raw index name, for
the cases where `fields` is a guess (snake_case `@map` columns split on every `_`, custom
constraint names); the demo runs on the `prisma-client` generator and in CI.

`0.5.0` is prepared, not published (version and CHANGELOG dated 2027-01-01; the owner tags):
`schema.safeWrite`, MySQL and SQLite suites, custom constraint names in `createSchema`,
`toZodIssues({ constraint })`, `@db.VarChar(n)` length limits, guarded `meta` parsing.

Next: adapters (Drizzle / Kysely) when users ask (ROADMAP.md).
