/**
 * The shape of Prisma's `PrismaClientKnownRequestError`, the `cause` of every
 * typed error. Structural on purpose: this module imports nothing from
 * `@prisma/client`, whose root throws on import in a project that uses the
 * `prisma-client` generator (the client lives in the project, not in
 * `node_modules/.prisma`). An error thrown by any generated client matches.
 */
export type PrismaKnownRequestError = Error & {
  readonly code: string
  readonly meta?: Record<string, unknown> | undefined
  readonly clientVersion: string
}

/**
 * Whether `err` is a Prisma known request error, by shape instead of
 * `instanceof`: the class differs per generated client and per copy of the
 * runtime, its `name` does not. Prisma 5 throws a subclass named
 * `NotFoundError` (code P2025) from `findUniqueOrThrow` / `findFirstOrThrow`;
 * it counts too.
 */
export function isPrismaKnownRequestError(err: unknown): err is PrismaKnownRequestError {
  if (!(err instanceof Error)) return false
  const { code, clientVersion } = err as { code?: unknown; clientVersion?: unknown }
  if (typeof code !== "string") return false
  if (err.name === "PrismaClientKnownRequestError") return true
  return err.name === "NotFoundError" && code === "P2025" && typeof clientVersion === "string"
}

/**
 * Base of every typed error in this module: `e instanceof PrismaBridgeError`
 * matches any of them. `cause` is the original `PrismaClientKnownRequestError`.
 * Thrown by `handlePrismaError` and `findOrThrow`; anything else is not ours.
 *
 * @example
 * try {
 *   await prisma.user.create({ data }).catch(handlePrismaError)
 * } catch (e) {
 *   if (e instanceof PrismaBridgeError) return res.status(400).json({ code: e.code, error: e.message })
 *   throw e // not a known Prisma request error: let it bubble
 * }
 */
export abstract class PrismaBridgeError extends Error {
  abstract readonly code: string

  constructor(message: string, original: PrismaKnownRequestError) {
    super(message, { cause: original })
  }
}

/**
 * P2002: a write hit a unique constraint. `fields` lists the columns
 * (`["email"]`, or `["userId", "postId"]` for a composite). It is empty when
 * the Prisma version ships a `meta` shape this library cannot read; the raw
 * error is still at `cause`. `constraint` is the constraint's database name
 * on Prisma 7.10+ with a driver adapter.
 *
 * A `unique()` pre-check does not make this impossible: two concurrent requests
 * can both pass validation, and one then fails here. Always handle both.
 *
 * @example
 * const Signup = z.object({ email: unique(z.email(), prismaUnique(prisma.user, "email")) })
 * const data = await Signup.parseAsync(req.body) // parseAsync, never parse
 * try {
 *   await prisma.user.create({ data }).catch(handlePrismaError)
 * } catch (e) {
 *   if (e instanceof PrismaUniqueConstraintError) return res.status(409).json({ fields: e.fields })
 *   throw e
 * }
 */
export class PrismaUniqueConstraintError extends PrismaBridgeError {
  readonly code = "P2002"
  /** Columns of the violated constraint; `[]` if they could not be read from `cause.meta`. */
  readonly fields: string[]
  /**
   * Database name of the violated constraint (`"User_email_key"`), when the
   * error ships it: Prisma 7.10+ with a driver adapter. `undefined` on the
   * older shapes. It is the value the driver adapter reports, verified on
   * Postgres only (other adapters may put something else there). On Postgres
   * it is exact where `fields` is a guess: a column containing `_`
   * (`join_code`) arrives split in `fields`, and a constraint with a custom
   * name (`@@unique(map: "...")`) gives `fields: []`.
   */
  readonly constraint: string | undefined

  constructor(original: PrismaKnownRequestError) {
    const fields = extractUniqueFields(original.meta)
    const where =
      fields.length > 0 ? fields.join(", ") : "(fields not readable; inspect error.cause.meta)"
    super(
      `Unique constraint failed on: ${where}. Fix: use a value that is not already stored, or catch PrismaUniqueConstraintError and report a conflict (e.g. HTTP 409) using error.fields.`,
      original,
    )
    this.name = "PrismaUniqueConstraintError"
    this.fields = fields
    this.constraint = extractConstraintName(original.meta)
  }
}

type DriverAdapterCause = {
  readonly constraint?: { readonly fields?: unknown; readonly index?: unknown }
  readonly table?: unknown
}

// Prisma 7 with driver adapter (≤7.9): meta.driverAdapterError.cause.constraint.fields
// Prisma 7 with driver adapter (7.10+): meta.driverAdapterError.cause.constraint.index + cause.table
// Prisma ≤6 and Prisma 7 without adapter: meta.target (string | string[])
function extractUniqueFields(meta: Record<string, unknown> | undefined): string[] {
  const cause = (meta?.["driverAdapterError"] as { cause?: DriverAdapterCause } | undefined)?.cause
  const driverFields = cause?.constraint?.fields
  if (isStringArray(driverFields)) return driverFields.map(unquote)

  const fromIndex = fieldsFromIndexName(cause?.constraint?.index, cause?.table)
  if (fromIndex.length > 0) return fromIndex

  const target = meta?.["target"]
  if (isStringArray(target)) return target.map(unquote)
  if (typeof target === "string") return [unquote(target)]

  return []
}

// `meta` is untyped and changes between Prisma versions: a shape that is not
// the expected one is unreadable (the next fallback is tried), never a crash
// inside the error handler.
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
}

function extractConstraintName(meta: Record<string, unknown> | undefined): string | undefined {
  const cause = (meta?.["driverAdapterError"] as { cause?: DriverAdapterCause } | undefined)?.cause
  const index = cause?.constraint?.index
  return typeof index === "string" ? unquote(index) : undefined
}

// Prisma names unique indexes `<Table>_<field>[_<field>...]_key`. Best effort:
// a field name containing an underscore is split into several fields.
function fieldsFromIndexName(index: unknown, table: unknown): string[] {
  if (typeof index !== "string" || !index.endsWith("_key")) return []
  const prefix = typeof table === "string" ? `${unquote(table)}_` : ""
  if (!index.startsWith(prefix)) return []
  return index
    .slice(prefix.length, -"_key".length)
    .split("_")
    .filter((f) => f.length > 0)
}

// Postgres quotes camelCase identifiers: `"userId"` → `userId`
function unquote(s: string): string {
  return s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s
}

/**
 * P2025: the record an `update`, `delete` or `findUniqueOrThrow` needed does
 * not exist. Also thrown by `findOrThrow` when its query resolves to `null`.
 *
 * @example
 * try {
 *   await prisma.user.update({ where: { id }, data }).catch(handlePrismaError)
 * } catch (e) {
 *   if (e instanceof PrismaNotFoundError) return res.status(404).end()
 *   throw e
 * }
 */
export class PrismaNotFoundError extends PrismaBridgeError {
  readonly code = "P2025"

  constructor(original: PrismaKnownRequestError) {
    const cause = original.meta?.["cause"]
    const problem = (typeof cause === "string" ? cause : "Record not found").replace(/\.$/, "")
    super(
      `${problem}. Fix: check that the id / where clause matches an existing record, or catch PrismaNotFoundError and report not found (e.g. HTTP 404).`,
      original,
    )
    this.name = "PrismaNotFoundError"
  }
}

/**
 * P2003: a foreign key constraint failed. On create/update the referenced
 * record does not exist; on delete other records still reference this one.
 * `fieldName` is the foreign key column (`"authorId"`; the columns of a
 * multi-column key joined with `", "` on MySQL), or `""` when the error does
 * not name it: always on SQLite, or when the Prisma version ships a `meta`
 * shape this library cannot read.
 *
 * @example
 * try {
 *   await prisma.post.create({ data: { title, authorId } }).catch(handlePrismaError)
 * } catch (e) {
 *   if (e instanceof PrismaForeignKeyError) return res.status(400).json({ field: e.fieldName })
 *   throw e
 * }
 */
export class PrismaForeignKeyError extends PrismaBridgeError {
  readonly code = "P2003"
  /** Foreign key column; `""` if it could not be read from `cause.meta`. */
  readonly fieldName: string

  constructor(original: PrismaKnownRequestError) {
    const name = extractForeignKeyField(original.meta)
    const where = name === "" ? "(field not readable; inspect error.cause.meta)" : name
    super(
      `Foreign key constraint failed on: ${where}. Fix: on create/update, make sure the referenced record exists first; on delete, remove or reassign the records that still reference this one.`,
      original,
    )
    this.name = "PrismaForeignKeyError"
    this.fieldName = name
  }
}

// Prisma 7 with driver adapter, MySQL: meta.driverAdapterError.cause.constraint.fields
// (several for a multi-column foreign key: joined with ", ").
// Prisma 7 with driver adapter (7.10+), Postgres: meta.driverAdapterError.cause.constraint.index,
// named `<Table>_<field>_fkey` by Prisma. The table prefix is stripped using cause.table
// when it ships; otherwise up to the first underscore (wrong for a table containing `_`).
// Prisma ≤6 and Prisma 7 without adapter: meta.field_name
// SQLite ships `constraint: { foreignKey: {} }`: the database does not name the column.
function extractForeignKeyField(meta: Record<string, unknown> | undefined): string {
  const cause = (meta?.["driverAdapterError"] as { cause?: DriverAdapterCause } | undefined)?.cause
  const driverFields = cause?.constraint?.fields
  if (isStringArray(driverFields) && driverFields.length > 0) {
    return driverFields.map(unquote).join(", ")
  }

  const index = cause?.constraint?.index
  if (typeof index !== "string" || !index.endsWith("_fkey")) {
    const fieldName = meta?.["field_name"]
    return typeof fieldName === "string" ? fieldName : ""
  }
  const withoutSuffix = index.slice(0, -"_fkey".length)
  const table = typeof cause?.table === "string" ? unquote(cause.table) : undefined
  if (table !== undefined && withoutSuffix.startsWith(`${table}_`)) {
    return withoutSuffix.slice(table.length + 1)
  }
  const firstUnderscore = withoutSuffix.indexOf("_")
  return firstUnderscore === -1 ? withoutSuffix : withoutSuffix.slice(firstUnderscore + 1)
}

/**
 * P2014: the change would break a required relation between two models
 * (typically deleting or disconnecting a record that another one requires).
 * `relationName` is Prisma's relation name, or `""` if absent from `cause.meta`.
 *
 * @example
 * try {
 *   await prisma.user.delete({ where: { id } }).catch(handlePrismaError)
 * } catch (e) {
 *   if (e instanceof PrismaRelationViolationError) return res.status(409).json({ relation: e.relationName })
 *   throw e
 * }
 */
export class PrismaRelationViolationError extends PrismaBridgeError {
  readonly code = "P2014"
  /** Prisma relation name; `""` if absent from `cause.meta`. */
  readonly relationName: string

  constructor(original: PrismaKnownRequestError) {
    const rel = original.meta?.["relation_name"]
    const name = typeof rel === "string" ? rel : ""
    const which = name === "" ? "(relation not named; inspect error.cause.meta)" : name
    super(
      `Relation violation: ${which}. Fix: update or delete the related records first (or in the same transaction) so the required relation stays intact.`,
      original,
    )
    this.name = "PrismaRelationViolationError"
    this.relationName = name
  }
}
