import { readFileSync } from "node:fs"
import { Prisma } from "@prisma/client"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import {
  findOrThrow,
  handlePrismaError,
  PrismaBridgeError,
  PrismaForeignKeyError,
  PrismaNotFoundError,
  PrismaRelationViolationError,
  PrismaUniqueConstraintError,
  prismaUnique,
  prismaUniqueComposite,
  toZodIssues,
} from "../src/adapters/prisma/index.js"
import { unique, uniqueComposite } from "../src/core/index.js"

function knownError(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError("mock", {
    code,
    clientVersion: "0.0.0",
    ...(meta === undefined ? {} : { meta }),
  })
}

describe("prisma adapter", () => {
  it("PrismaUniqueConstraintError instanceof check", () => {
    const err = new PrismaUniqueConstraintError(knownError("P2002", { target: ["email"] }))
    expect(err).toBeInstanceOf(PrismaUniqueConstraintError)
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe("P2002")
    expect(err.fields).toEqual(["email"])
  })

  it("every typed error is a PrismaBridgeError; other errors are not", () => {
    for (const code of ["P2002", "P2025", "P2003", "P2014"]) {
      expect(() => handlePrismaError(knownError(code))).toThrow(PrismaBridgeError)
    }
    expect(() => handlePrismaError(knownError("P1001"))).not.toThrow(PrismaBridgeError)
  })

  it("typed errors keep the original Prisma error as cause", () => {
    const original = knownError("P2002", { target: ["email"] })
    try {
      handlePrismaError(original)
    } catch (err) {
      expect(err).toBeInstanceOf(PrismaUniqueConstraintError)
      expect((err as Error).cause).toBe(original)
    }
    expect(new PrismaNotFoundError(knownError("P2025")).cause).toBeInstanceOf(Error)
    expect(new PrismaForeignKeyError(knownError("P2003")).cause).toBeInstanceOf(Error)
    expect(new PrismaRelationViolationError(knownError("P2014")).cause).toBeInstanceOf(Error)
  })

  it("PrismaUniqueConstraintError reads driver-adapter constraint.fields (Prisma 7 ≤7.9)", () => {
    const err = new PrismaUniqueConstraintError(
      knownError("P2002", {
        driverAdapterError: { cause: { constraint: { fields: ['"userId"', '"postId"'] } } },
      }),
    )
    expect(err.fields).toEqual(["userId", "postId"])
  })

  it("PrismaUniqueConstraintError derives fields from constraint.index (Prisma 7.10+)", () => {
    const single = new PrismaUniqueConstraintError(
      knownError("P2002", {
        driverAdapterError: { cause: { constraint: { index: "User_email_key" }, table: "User" } },
      }),
    )
    expect(single.fields).toEqual(["email"])

    const composite = new PrismaUniqueConstraintError(
      knownError("P2002", {
        driverAdapterError: {
          cause: { constraint: { index: "Like_userId_postId_key" }, table: "Like" },
        },
      }),
    )
    expect(composite.fields).toEqual(["userId", "postId"])
  })

  it("an unexpected meta shape never makes the handler throw something else", () => {
    const metas: Record<string, unknown>[] = [
      { target: [1, null] },
      { target: ["email", 2] },
      { target: 42 },
      { driverAdapterError: { cause: { constraint: { fields: [{ name: "email" }] } } } },
      { driverAdapterError: { cause: { constraint: { fields: ["email", undefined] } } } },
      { driverAdapterError: { cause: { constraint: { index: 7 }, table: 7 } } },
      { driverAdapterError: { cause: null } },
      { driverAdapterError: "boom" },
    ]
    for (const meta of metas) {
      const original = knownError("P2002", meta)
      let thrown: unknown
      try {
        handlePrismaError(original)
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(PrismaUniqueConstraintError)
      expect((thrown as PrismaUniqueConstraintError).fields).toEqual([])
      expect((thrown as PrismaUniqueConstraintError).cause).toBe(original)
      expect(toZodIssues(original)).toEqual([
        { code: "custom", message: "Value already taken", path: [] },
      ])
    }
    // an unreadable first shape falls through to the next one
    const mixed = new PrismaUniqueConstraintError(
      knownError("P2002", {
        driverAdapterError: { cause: { constraint: { fields: [1] } } },
        target: ["email"],
      }),
    )
    expect(mixed.fields).toEqual(["email"])
  })

  it("PrismaUniqueConstraintError.constraint is the index name when the error ships one", () => {
    const index = (name: string, table: string): PrismaUniqueConstraintError =>
      new PrismaUniqueConstraintError(
        knownError("P2002", {
          driverAdapterError: { cause: { constraint: { index: name }, table } },
        }),
      )
    // a snake_case @map column: fields are split wrongly, the name is exact
    const mapped = index("classes_join_code_key", "classes")
    expect(mapped.fields).toEqual(["join", "code"])
    expect(mapped.constraint).toBe("classes_join_code_key")
    // a custom database name: no fields, but the constraint can still be told apart
    const custom = index("one_like_per_user", "Like")
    expect(custom.fields).toEqual([])
    expect(custom.constraint).toBe("one_like_per_user")
    expect(index('"User_email_key"', "User").constraint).toBe("User_email_key")

    // shapes without an index name
    const withFields = new PrismaUniqueConstraintError(
      knownError("P2002", { driverAdapterError: { cause: { constraint: { fields: ["email"] } } } }),
    )
    expect(withFields.constraint).toBeUndefined()
    expect(
      new PrismaUniqueConstraintError(knownError("P2002", { target: ["email"] })).constraint,
    ).toBeUndefined()
    expect(new PrismaUniqueConstraintError(knownError("P2002")).constraint).toBeUndefined()
  })

  it("PrismaNotFoundError instanceof check", () => {
    const err = new PrismaNotFoundError(knownError("P2025", { cause: "No User found" }))
    expect(err).toBeInstanceOf(PrismaNotFoundError)
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe("P2025")
    expect(err.message).toMatch(/^No User found\. Fix: /)
  })

  it("every typed error message names the fix, even when meta is unreadable", () => {
    const errors = [
      new PrismaUniqueConstraintError(knownError("P2002", { target: ["email"] })),
      new PrismaUniqueConstraintError(knownError("P2002", {})),
      new PrismaNotFoundError(knownError("P2025", { cause: "Record to update not found." })),
      new PrismaNotFoundError(knownError("P2025", {})),
      new PrismaForeignKeyError(knownError("P2003", { field_name: "authorId" })),
      new PrismaForeignKeyError(knownError("P2003", {})),
      new PrismaRelationViolationError(knownError("P2014", { relation_name: "PostToUser" })),
      new PrismaRelationViolationError(knownError("P2014", {})),
    ]
    for (const err of errors) expect(err.message).toMatch(/\. Fix: \S/)
    expect(errors[0]?.message).toMatch(/^Unique constraint failed on: email\. Fix: /)
    expect(errors[1]?.message).toContain("inspect error.cause.meta")
    expect(errors[2]?.message).toMatch(/^Record to update not found\. Fix: /)
    expect(errors[5]?.message).toContain("inspect error.cause.meta")
  })

  it("PrismaForeignKeyError instanceof check", () => {
    const err = new PrismaForeignKeyError(knownError("P2003", { field_name: "authorId" }))
    expect(err).toBeInstanceOf(PrismaForeignKeyError)
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe("P2003")
    expect(err.fieldName).toBe("authorId")
  })

  it("PrismaForeignKeyError derives fieldName from constraint.index (Prisma 7.10+)", () => {
    const err = new PrismaForeignKeyError(
      knownError("P2003", {
        driverAdapterError: { cause: { constraint: { index: "Post_authorId_fkey" } } },
      }),
    )
    expect(err.fieldName).toBe("authorId")
  })

  it("PrismaForeignKeyError reads driver-adapter constraint.fields (MySQL, Prisma 7.10)", () => {
    // raw meta of Prisma 7.10.1 + @prisma/adapter-mariadb on MySQL 8.4
    const err = new PrismaForeignKeyError(
      knownError("P2003", {
        modelName: "Post",
        driverAdapterError: {
          name: "DriverAdapterError",
          cause: {
            originalCode: "1452",
            originalMessage:
              "Cannot add or update a child row: a foreign key constraint fails (`test`.`Post`, CONSTRAINT `Post_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `User` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE)",
            kind: "ForeignKeyConstraintViolation",
            constraint: { fields: ["authorId"] },
          },
        },
      }),
    )
    expect(err.fieldName).toBe("authorId")

    const fields = (value: unknown) =>
      new PrismaForeignKeyError(
        knownError("P2003", { driverAdapterError: { cause: { constraint: { fields: value } } } }),
      ).fieldName
    // a multi-column foreign key: every column, in one string
    expect(fields(["tenantId", '"userId"'])).toBe("tenantId, userId")
    // unreadable: empty, never a crash
    expect(fields([])).toBe("")
    expect(fields([1])).toBe("")
    // SQLite ships `constraint: { foreignKey: {} }`: it does not name the column
    expect(
      new PrismaForeignKeyError(
        knownError("P2003", { driverAdapterError: { cause: { constraint: { foreignKey: {} } } } }),
      ).fieldName,
    ).toBe("")
  })

  it("PrismaForeignKeyError strips the table prefix using cause.table", () => {
    const err = new PrismaForeignKeyError(
      knownError("P2003", {
        driverAdapterError: {
          cause: { table: "User_Profile", constraint: { index: "User_Profile_authorId_fkey" } },
        },
      }),
    )
    expect(err.fieldName).toBe("authorId")
  })

  it("PrismaRelationViolationError instanceof check", () => {
    const err = new PrismaRelationViolationError(knownError("P2014", { relation_name: "UserPost" }))
    expect(err).toBeInstanceOf(PrismaRelationViolationError)
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe("P2014")
    expect(err.relationName).toBe("UserPost")
  })

  it("handlePrismaError maps single-field unique violation", () => {
    const raw = knownError("P2002", { target: "email" })
    expect(() => handlePrismaError(raw)).toThrow(PrismaUniqueConstraintError)
    try {
      handlePrismaError(raw)
    } catch (e) {
      expect(e).toBeInstanceOf(PrismaUniqueConstraintError)
      expect((e as PrismaUniqueConstraintError).fields).toEqual(["email"])
    }
  })

  it("handlePrismaError maps composite unique violation", () => {
    const raw = knownError("P2002", { target: ["userId", "postId"] })
    try {
      handlePrismaError(raw)
    } catch (e) {
      expect(e).toBeInstanceOf(PrismaUniqueConstraintError)
      expect((e as PrismaUniqueConstraintError).fields).toEqual(["userId", "postId"])
    }
  })

  it("findOrThrow throws on null result", async () => {
    await expect(findOrThrow(() => Promise.resolve(null))).rejects.toThrow(PrismaNotFoundError)
  })

  it("findOrThrow: the cause has the shape of a Prisma P2025", async () => {
    const err = await findOrThrow(() => Promise.resolve(null)).catch((e: unknown) => e)
    expect((err as Error).cause).toMatchObject({
      name: "PrismaClientKnownRequestError",
      code: "P2025",
      message: "Record not found",
    })
    expect((err as Error).cause).toBeInstanceOf(Error)
  })
})

// The `prisma-client` generator writes the client into the project and leaves
// `@prisma/client` without a generated default client: importing its root
// throws there, and the error class is another object than ours would be.
describe("no runtime dependency on the @prisma/client root", () => {
  // what a client generated elsewhere throws: same name and fields, another class object
  class PrismaClientKnownRequestError extends Error {
    override name = "PrismaClientKnownRequestError"
    clientVersion = "0.0.0"
    constructor(
      readonly code: string,
      readonly meta?: Record<string, unknown>,
    ) {
      super("from another copy of the runtime")
    }
  }

  it("handlePrismaError types an error from another copy of the class", () => {
    const original = new PrismaClientKnownRequestError("P2002", { target: ["email"] })
    const err = (() => {
      try {
        handlePrismaError(original)
      } catch (e) {
        return e
      }
    })()
    expect(err).toBeInstanceOf(PrismaUniqueConstraintError)
    expect((err as PrismaUniqueConstraintError).fields).toEqual(["email"])
    expect((err as Error).cause).toBe(original)
  })

  it("toZodIssues converts it too", () => {
    const original = new PrismaClientKnownRequestError("P2002", { target: ["email"] })
    expect(toZodIssues(original)).toEqual([
      { code: "custom", message: "Value already taken", path: ["email"] },
    ])
  })

  it("an error that only carries a P2002 code is not a Prisma error", () => {
    const other = Object.assign(new Error("not prisma"), { code: "P2002" })
    expect(() => handlePrismaError(other)).toThrow(other)
    expect(toZodIssues(other)).toBeUndefined()
    const lookalike = { name: "PrismaClientKnownRequestError", code: "P2002" }
    expect(toZodIssues(lookalike)).toBeUndefined()
  })

  it("Prisma 5's NotFoundError (findUniqueOrThrow) is still typed as PrismaNotFoundError", () => {
    // Prisma 5: `class NotFoundError extends PrismaClientKnownRequestError`, code P2025, own name
    class NotFoundError extends PrismaClientKnownRequestError {
      override name = "NotFoundError"
    }
    const original = new NotFoundError("P2025")
    expect(() => handlePrismaError(original)).toThrow(PrismaNotFoundError)
    // the name alone is not enough: another library's NotFoundError passes through
    const foreign = Object.assign(new Error("no such file"), {
      name: "NotFoundError",
      code: "ENOENT",
    })
    expect(() => handlePrismaError(foreign)).toThrow(foreign)
  })

  it("the adapter and the root entry never import @prisma/client", () => {
    const sources = [
      "src/index.ts",
      "src/core/index.ts",
      "src/adapters/prisma/index.ts",
      "src/adapters/prisma/errors.ts",
      "src/adapters/prisma/helpers.ts",
      "src/adapters/prisma/schema.ts",
    ]
    for (const file of sources) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/from "@prisma\/client/)
    }
  })
})

function mockModel(existing: unknown = null) {
  return { findFirst: vi.fn(async (_args?: { where?: Record<string, unknown> }) => existing) }
}

describe("prismaUnique", () => {
  it("scalar mode: queries the field, reports at the root", async () => {
    const user = mockModel()
    const check = prismaUnique(user, "email")
    await expect(check("a@b.c")).resolves.toBe(true)
    expect(user.findFirst).toHaveBeenCalledWith({ where: { email: "a@b.c" } })
    expect(check.path).toEqual(["email"])
  })

  it("scalar mode: returns false when a row exists", async () => {
    const check = prismaUnique(mockModel({ id: 1 }), "email")
    await expect(check("a@b.c")).resolves.toBe(false)
  })

  it("scalar mode: a Date or array is the field value, not an object holding it", async () => {
    const event = mockModel()
    const at = new Date(2030, 0, 1)
    await prismaUnique(event, "startsAt")(at)
    expect(event.findFirst).toHaveBeenCalledWith({ where: { startsAt: at } })

    const post = mockModel()
    await prismaUnique(post, "tags")(["a", "b"])
    expect(post.findFirst).toHaveBeenCalledWith({ where: { tags: ["a", "b"] } })
  })

  it("object mode without primary key: plain check", async () => {
    const user = mockModel()
    await prismaUnique(user, "email")({ email: "a@b.c" })
    expect(user.findFirst).toHaveBeenCalledWith({ where: { email: "a@b.c" } })
  })

  it("object mode with id: excludes that record", async () => {
    const user = mockModel()
    await prismaUnique(user, "email")({ id: 7, email: "a@b.c" })
    expect(user.findFirst).toHaveBeenCalledWith({
      where: { email: "a@b.c", NOT: { id: 7 } },
    })
  })

  it("object mode: custom primaryKey", async () => {
    const user = mockModel()
    await prismaUnique(user, "email", { primaryKey: "uuid" })({ uuid: "x", id: 1, email: "a@b.c" })
    expect(user.findFirst).toHaveBeenCalledWith({
      where: { email: "a@b.c", NOT: { uuid: "x" } },
    })
  })

  it("object mode: composite primaryKey needs every field", async () => {
    const user = mockModel()
    const check = prismaUnique(user, "email", { primaryKey: ["tenantId", "slug"] })

    await check({ tenantId: 1, slug: "s", email: "a@b.c" })
    expect(user.findFirst).toHaveBeenLastCalledWith({
      where: { email: "a@b.c", NOT: { tenantId: 1, slug: "s" } },
    })

    await check({ tenantId: 1, email: "a@b.c" })
    expect(user.findFirst).toHaveBeenLastCalledWith({ where: { email: "a@b.c" } })
  })

  it("object mode: explicit excludeWhere wins over the implicit one", async () => {
    const user = mockModel()
    await prismaUnique(user, "email")({ id: 7, email: "a@b.c" }, { excludeWhere: { id: 9 } })
    expect(user.findFirst).toHaveBeenCalledWith({
      where: { email: "a@b.c", NOT: { id: 9 } },
    })
  })

  it("object mode: skips the query when the field is absent", async () => {
    const user = mockModel({ id: 1 })
    await expect(prismaUnique(user, "email")({ id: 7 })).resolves.toBe(true)
    expect(user.findFirst).not.toHaveBeenCalled()
  })

  it("skips null and filter-shaped values instead of querying with them", async () => {
    const user = mockModel({ id: 1 })
    const check = prismaUnique(user, "email")

    await expect(check({ email: null })).resolves.toBe(true)
    await expect(check({ email: { startsWith: "a" } })).resolves.toBe(true)
    expect(user.findFirst).not.toHaveBeenCalled()

    // non-plain objects are real values
    const at = new Date(0)
    await check({ email: at })
    expect(user.findFirst).toHaveBeenCalledWith({ where: { email: at } })
  })
})

describe("prismaUniqueComposite", () => {
  it("queries all fields, excludes by primary key when present", async () => {
    const like = mockModel()
    const check = prismaUniqueComposite(like, ["userId", "postId"])

    await check({ userId: 1, postId: 2 })
    expect(like.findFirst).toHaveBeenLastCalledWith({ where: { userId: 1, postId: 2 } })

    await check({ id: 5, userId: 1, postId: 2 })
    expect(like.findFirst).toHaveBeenLastCalledWith({
      where: { userId: 1, postId: 2, NOT: { id: 5 } },
    })
    expect(check.path).toBeUndefined()
  })

  it("skips the query when a field is absent, null or filter-shaped", async () => {
    const like = mockModel({ id: 9 })
    const check = prismaUniqueComposite(like, ["userId", "postId"])

    await expect(check({ userId: 1 })).resolves.toBe(true)
    await expect(check({ userId: 1, postId: null })).resolves.toBe(true)
    await expect(check({ userId: 1, postId: { gt: 0 } })).resolves.toBe(true)
    expect(like.findFirst).not.toHaveBeenCalled()
  })
})

describe("toZodIssues", () => {
  const p2002 = (meta: Record<string, unknown>) =>
    new PrismaUniqueConstraintError(knownError("P2002", meta))

  it("single field: same issue as unique() + prismaUnique, object and field form", async () => {
    const check = prismaUnique(mockModel({ id: 1 }), "email")
    const objectForm = unique(z.object({ email: z.email() }), check, "Email taken")
    const fieldForm = z.object({ email: unique(z.email(), check, "Email taken") })
    const fromDb = toZodIssues(p2002({ target: ["email"] }), "Email taken")

    expect(fromDb).toEqual([{ code: "custom", message: "Email taken", path: ["email"] }])
    expect((await objectForm.safeParseAsync({ email: "a@b.co" })).error?.issues).toEqual(fromDb)
    expect((await fieldForm.safeParseAsync({ email: "a@b.co" })).error?.issues).toEqual(fromDb)
  })

  it("default message matches unique()'s default", async () => {
    const schema = unique(z.object({ email: z.email() }), prismaUnique(mockModel({}), "email"))
    const refine = (await schema.safeParseAsync({ email: "a@b.co" })).error?.issues
    expect(toZodIssues(p2002({ target: "email" }))).toEqual(refine)
    expect(refine?.[0]?.message).toBe("Value already taken")
  })

  it("composite: reports at the root like uniqueComposite(), path overrides", async () => {
    const shape = z.object({ userId: z.number(), postId: z.number() })
    const check = prismaUniqueComposite(mockModel({}), ["userId", "postId"])
    const err = p2002({ target: ["userId", "postId"] })
    const input = { userId: 1, postId: 2 }

    const atRoot = await uniqueComposite(shape, check, "Already liked").safeParseAsync(input)
    expect(toZodIssues(err, "Already liked")).toEqual(atRoot.error?.issues)
    expect(toZodIssues(err, "Already liked")?.[0]?.path).toEqual([])

    const options = { message: "Already liked", path: ["postId"] }
    const atField = await uniqueComposite(shape, check, options).safeParseAsync(input)
    expect(toZodIssues(err, options)).toEqual(atField.error?.issues)
    expect(toZodIssues(err, options)?.[0]?.path).toEqual(["postId"])
  })

  it("unreadable fields: one issue at the root", () => {
    expect(toZodIssues(p2002({}))).toEqual([
      { code: "custom", message: "Value already taken", path: [] },
    ])
  })

  it("does not alias the caller's path array", () => {
    const path = ["user", "email"]
    const issues = toZodIssues(p2002({ target: ["email"] }), { path })
    expect(issues?.[0]?.path).toEqual(path)
    expect(issues?.[0]?.path).not.toBe(path)
  })

  it("ZodError: returns a copy of its issues", async () => {
    const result = await z.object({ email: z.email() }).safeParseAsync({ email: "bad" })
    const issues = toZodIssues(result.error, "ignored")
    expect(issues).toEqual(result.error?.issues)
    expect(issues).not.toBe(result.error?.issues)
  })

  it("raw P2002 (write skipped handlePrismaError): converted like the typed error", () => {
    const raw = knownError("P2002", { target: ["email"] })
    expect(toZodIssues(raw, "Email taken")).toEqual(
      toZodIssues(new PrismaUniqueConstraintError(raw), "Email taken"),
    )
    expect(toZodIssues(knownError("P2025"))).toBeUndefined()
  })

  it("fields guard: converts only the named constraint, in any order", () => {
    const email = p2002({ target: ["email"] })
    const like = p2002({ target: ["userId", "postId"] })

    expect(toZodIssues(email, { fields: ["email"], message: "Email taken" })).toEqual([
      { code: "custom", message: "Email taken", path: ["email"] },
    ])
    expect(toZodIssues(email, { fields: ["username"] })).toBeUndefined()
    expect(toZodIssues(email, { fields: ["email", "tenantId"] })).toBeUndefined()
    expect(toZodIssues(like, { fields: ["postId", "userId"] })).toHaveLength(1)
    expect(toZodIssues(like, { fields: ["postId"] })).toBeUndefined()
    // Unreadable meta cannot be matched: not converted, the caller rethrows.
    expect(toZodIssues(p2002({}), { fields: ["email"] })).toBeUndefined()
  })

  it("fields guard: chained calls give each constraint its own message", () => {
    const convert = (e: unknown) =>
      toZodIssues(e, { fields: ["email"], message: "Email taken" }) ??
      toZodIssues(e, { fields: ["username"], message: "Username taken" })

    expect(convert(p2002({ target: ["username"] }))).toEqual([
      { code: "custom", message: "Username taken", path: ["username"] },
    ])
    expect(convert(p2002({ target: ["slug"] }))).toBeUndefined()
  })

  it("fields guard: matches a column whose name was split on _ (Prisma 7.10+)", () => {
    const err = p2002({
      driverAdapterError: { cause: { constraint: { index: "User_user_name_key" }, table: "User" } },
    })
    expect(err.fields).toEqual(["user", "name"])
    // Unguarded, the split name looks composite: root path. The guard knows the real name.
    expect(toZodIssues(err, "Taken")?.[0]?.path).toEqual([])
    expect(toZodIssues(err, { fields: ["user_name"], message: "Taken" })).toEqual([
      { code: "custom", message: "Taken", path: ["user_name"] },
    ])
    expect(toZodIssues(err, { fields: ["user"] })).toBeUndefined()
  })

  it("fields guard: default path comes from the caller's fields, path still overrides", () => {
    const like = p2002({ target: ["userId", "postId"] })
    expect(toZodIssues(like, { fields: ["postId", "userId"] })?.[0]?.path).toEqual([])
    expect(
      toZodIssues(like, { fields: ["postId", "userId"], path: ["postId"] })?.[0]?.path,
    ).toEqual(["postId"])
    // @map: match on the column name, report at the Zod key
    const mapped = p2002({ target: ["email_address"] })
    expect(toZodIssues(mapped, { fields: ["email_address"], path: ["email"] })?.[0]?.path).toEqual([
      "email",
    ])
  })

  it("fields guard: an empty list matches nothing", () => {
    expect(toZodIssues(p2002({ target: ["email"] }), { fields: [] })).toBeUndefined()
  })

  it("constraint guard: matches the database name of the constraint", () => {
    // a custom name (`map: "..."`): no fields can be derived from it
    const err = p2002({
      driverAdapterError: {
        cause: { constraint: { index: "one_room_per_teacher" }, table: "classes" },
      },
    })
    expect(err.fields).toEqual([])
    expect(
      toZodIssues(err, { constraint: "one_room_per_teacher", message: "Taken", path: ["room"] }),
    ).toEqual([{ code: "custom", message: "Taken", path: ["room"] }])
    expect(toZodIssues(err, { constraint: "one_room_per_teacher" })?.[0]?.path).toEqual([])
    expect(toZodIssues(err, { constraint: "another_name" })).toBeUndefined()

    // with `fields` too: the name decides when the error ships one, the fields when it does not;
    // the caller's fields set the default path
    const both = { constraint: "one_room_per_teacher", fields: ["teacher", "room"] }
    expect(toZodIssues(err, both)?.[0]?.path).toEqual([])
    expect(toZodIssues(p2002({ target: ["room", "teacher"] }), both)?.[0]?.path).toEqual([])
    expect(toZodIssues(p2002({ target: ["email"] }), both)).toBeUndefined()
    // a custom name that reads like a default one: the guessed fields do not win over the name
    const lookalike = p2002({
      driverAdapterError: { cause: { constraint: { index: "T_a_key" }, table: "T" } },
    })
    expect(lookalike.fields).toEqual(["a"])
    expect(toZodIssues(lookalike, { fields: ["a"], constraint: "a_only" })).toBeUndefined()
    expect(toZodIssues(lookalike, { fields: ["a"] })?.[0]?.path).toEqual(["a"])

    // an error that ships no constraint name never matches by name
    expect(
      toZodIssues(p2002({ target: ["email"] }), { constraint: "User_email_key" }),
    ).toBeUndefined()
  })

  it("handlePrismaError and toZodIssues agree on what a raw error is", () => {
    for (const code of ["P2002", "P2025", "P2003", "P2014", "P1001"]) {
      const raw = knownError(code, { target: ["email"] })
      let typed: unknown
      try {
        handlePrismaError(raw)
      } catch (e) {
        typed = e
      }
      expect(toZodIssues(raw)).toEqual(toZodIssues(typed))
    }
  })

  it("fields guard does not filter a ZodError", async () => {
    const result = await z.object({ name: z.string() }).safeParseAsync({})
    expect(toZodIssues(result.error, { fields: ["email"] })).toEqual(result.error?.issues)
  })

  it("anything else: undefined, so the caller rethrows", () => {
    expect(toZodIssues(new PrismaNotFoundError(knownError("P2025")))).toBeUndefined()
    expect(toZodIssues(new PrismaForeignKeyError(knownError("P2003")))).toBeUndefined()
    expect(toZodIssues(new PrismaRelationViolationError(knownError("P2014")))).toBeUndefined()
    expect(toZodIssues(new Error("boom"))).toBeUndefined()
    expect(toZodIssues(undefined)).toBeUndefined()
  })
})
