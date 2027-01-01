import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "@prisma/client"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { ZodError, z } from "zod"
import {
  createSchema,
  findOrThrow,
  handlePrismaError,
  PrismaForeignKeyError,
  PrismaNotFoundError,
  PrismaUniqueConstraintError,
  prismaUnique,
  prismaUniqueComposite,
  toZodIssues,
} from "../../src/adapters/prisma/index.js"
import { unique, uniqueComposite } from "../../src/core/index.js"
import {
  ClassroomModel,
  EventModel,
  LikeModel,
  PostModel,
  UserModel,
} from "../generated/zod-bridge.js"

let prisma: PrismaClient

/** The typed error `handlePrismaError` throws for `err`. */
function toTypedError(err: unknown): unknown {
  try {
    handlePrismaError(err)
  } catch (typed) {
    return typed
  }
}

beforeAll(async () => {
  const url = process.env["DATABASE_URL"]!
  prisma = new PrismaClient({ adapter: new PrismaPg(url) })
  await prisma.$connect()
})

afterAll(async () => {
  await prisma.$disconnect()
})

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    `TRUNCATE "User", "Post", "Like", "classes" RESTART IDENTITY CASCADE`,
  )
})

describe("P2002 — single field unique (real Postgres meta shape)", () => {
  it('fields is ["email"] on Postgres', async () => {
    await prisma.user.create({ data: { email: "a@b.com" } })

    let caught: unknown
    try {
      await prisma.user.create({ data: { email: "a@b.com" } })
    } catch (e) {
      caught = e
    }

    expect(() => handlePrismaError(caught)).toThrow(PrismaUniqueConstraintError)

    try {
      handlePrismaError(caught)
    } catch (e) {
      expect(e).toBeInstanceOf(PrismaUniqueConstraintError)
      expect((e as PrismaUniqueConstraintError).fields).toEqual(["email"])
      // Prisma 7.10+ with a driver adapter ships the index name
      expect((e as PrismaUniqueConstraintError).constraint).toBe("User_email_key")
    }
  })
})

describe("race condition — unique() + handlePrismaError safety net", () => {
  it("both pass pre-check, one fails at insert, handlePrismaError catches it", async () => {
    const email = "race@test.com"

    async function parseAndCreate(e: string) {
      const schema = unique(
        z.string().email(),
        async (val) => {
          const existing = await prisma.user.findFirst({ where: { email: val } })
          return existing === null
        },
        "Email already taken",
      )
      const validated = await schema.parseAsync(e)
      try {
        return await prisma.user.create({ data: { email: validated } })
      } catch (err) {
        handlePrismaError(err)
      }
    }

    const results = await Promise.allSettled([parseAndCreate(email), parseAndCreate(email)])

    const fulfilled = results.filter((r) => r.status === "fulfilled")
    const rejected = results.filter((r) => r.status === "rejected")

    // At least one must succeed
    expect(fulfilled.length).toBeGreaterThanOrEqual(1)

    // Rejections are either ZodError (unique() caught it early — best-effort UX)
    // or PrismaUniqueConstraintError (slip-through caught by handlePrismaError)
    for (const r of rejected) {
      const reason = (r as PromiseRejectedResult).reason
      const isExpected = reason instanceof ZodError || reason instanceof PrismaUniqueConstraintError
      expect(isExpected).toBe(true)
    }

    // Exactly one user row in the DB regardless of which path "won"
    const count = await prisma.user.count({ where: { email } })
    expect(count).toBe(1)
  })
})

describe("toZodIssues — one error shape for the refine and the race window", () => {
  it("single field: lost race and pre-check produce equal issues", async () => {
    const Signup = z.object({
      email: unique(z.email(), prismaUnique(prisma.user, "email"), "Email taken"),
    })

    async function signup(input: unknown, raceWinner?: () => Promise<unknown>) {
      try {
        const data = await Signup.parseAsync(input)
        await raceWinner?.() // a concurrent request commits between the check and the write
        await prisma.user.create({ data }).catch(handlePrismaError)
        return undefined
      } catch (e) {
        const issues = toZodIssues(e, "Email taken") // the one error branch
        if (issues) return { issues, layer: e instanceof ZodError ? "zod" : "prisma" }
        throw e
      }
    }

    const input = { email: "race@test.com" }
    const lostRace = await signup(input, () => prisma.user.create({ data: input }))
    const preCheck = await signup(input)

    expect(lostRace?.layer).toBe("prisma")
    expect(preCheck?.layer).toBe("zod")
    expect(lostRace?.issues).toEqual(preCheck?.issues)
    expect(preCheck?.issues).toEqual([{ code: "custom", message: "Email taken", path: ["email"] }])
    expect(await prisma.user.count()).toBe(1)
  })

  it("composite: equal issues at the root and at an explicit path", async () => {
    const data = { userId: 1, postId: 2 }
    await prisma.like.create({ data })

    const shape = z.object({ userId: z.number(), postId: z.number() })
    const check = prismaUniqueComposite(prisma.like, ["userId", "postId"])
    let caught: unknown
    await prisma.like
      .create({ data })
      .catch(handlePrismaError)
      .catch((e: unknown) => {
        caught = e
      })
    expect(caught).toBeInstanceOf(PrismaUniqueConstraintError)

    for (const options of ["Already liked", { message: "Already liked", path: ["postId"] }]) {
      const refine = await uniqueComposite(shape, check, options).safeParseAsync(data)
      expect(refine.success).toBe(false)
      expect(toZodIssues(caught, options)).toEqual(refine.error?.issues)
    }
  })
})

describe("prismaUnique — implicit self-exclusion on update", () => {
  it("own record passes, another user's email fails, no id fails", async () => {
    const alice = await prisma.user.create({ data: { email: "alice@test.com" } })
    const bob = await prisma.user.create({ data: { email: "bob@test.com" } })

    const UserSchema = unique(
      z.object({ id: z.number().optional(), email: z.email() }),
      prismaUnique(prisma.user, "email"),
      "Email already taken",
    )

    await expect(UserSchema.parseAsync({ id: alice.id, email: alice.email })).resolves.toEqual({
      id: alice.id,
      email: alice.email,
    })
    await expect(UserSchema.parseAsync({ email: alice.email })).rejects.toMatchObject({
      issues: [{ message: "Email already taken", path: ["email"] }],
    })
    await expect(UserSchema.parseAsync({ id: bob.id, email: alice.email })).rejects.toMatchObject({
      issues: [{ path: ["email"] }],
    })
  })
})

describe("prismaUnique — field-level use inside z.object", () => {
  it("reports at [field] and skips the query for an invalid value", async () => {
    await prisma.user.create({ data: { email: "a@b.com" } })
    const schema = z.object({
      email: unique(z.email(), prismaUnique(prisma.user, "email"), "Email taken"),
    })

    const taken = await schema.safeParseAsync({ email: "a@b.com" })
    expect(taken.error?.issues).toEqual([
      { code: "custom", message: "Email taken", path: ["email"] },
    ])

    const invalid = await schema.safeParseAsync({ email: "not-an-email" })
    expect(invalid.error?.issues.map((i) => i.code)).toEqual(["invalid_format"])

    await expect(schema.parseAsync({ email: "free@b.com" })).resolves.toEqual({
      email: "free@b.com",
    })
  })
})

describe("P2002 — composite unique (uniqueComposite)", () => {
  it("fields holds both columns", async () => {
    await prisma.like.create({ data: { userId: 1, postId: 2 } })

    let caught: unknown
    try {
      await prisma.like.create({ data: { userId: 1, postId: 2 } })
    } catch (e) {
      caught = e
    }

    expect(() => handlePrismaError(caught)).toThrow(PrismaUniqueConstraintError)

    try {
      handlePrismaError(caught)
    } catch (e) {
      expect(e).toBeInstanceOf(PrismaUniqueConstraintError)
      expect((e as PrismaUniqueConstraintError).fields).toEqual(["userId", "postId"])
      expect((e as PrismaUniqueConstraintError).constraint).toBe("Like_userId_postId_key")
    }
  })

  it("uniqueComposite() pre-check works end-to-end", async () => {
    await prisma.like.create({ data: { userId: 1, postId: 2 } })

    const schema = uniqueComposite(
      z.object({ userId: z.number(), postId: z.number() }),
      async (val) => {
        const existing = await prisma.like.findFirst({
          where: { userId: val.userId, postId: val.postId },
        })
        return existing === null
      },
      "Already liked this post",
    )

    await expect(schema.parseAsync({ userId: 1, postId: 3 })).resolves.toEqual({
      userId: 1,
      postId: 3,
    })
    await expect(schema.parseAsync({ userId: 1, postId: 2 })).rejects.toMatchObject({
      issues: [{ message: "Already liked this post" }],
    })
  })
})

describe("P2003 — foreign key", () => {
  it("handlePrismaError → PrismaForeignKeyError", async () => {
    let caught: unknown
    try {
      await prisma.post.create({ data: { authorId: 9999 } })
    } catch (e) {
      caught = e
    }

    expect(() => handlePrismaError(caught)).toThrow(PrismaForeignKeyError)

    try {
      handlePrismaError(caught)
    } catch (e) {
      expect(e).toBeInstanceOf(PrismaForeignKeyError)
      expect(e).toBeInstanceOf(Error)
    }
  })
})

describe("P2025 — not found", () => {
  it("handlePrismaError → PrismaNotFoundError on update", async () => {
    let caught: unknown
    try {
      await prisma.user.update({ where: { id: 9999 }, data: { email: "x@x.com" } })
    } catch (e) {
      caught = e
    }

    expect(() => handlePrismaError(caught)).toThrow(PrismaNotFoundError)
  })

  it("findOrThrow → PrismaNotFoundError on missing record", async () => {
    await expect(
      findOrThrow(() => prisma.user.findUnique({ where: { id: 9999 } })),
    ).rejects.toBeInstanceOf(PrismaNotFoundError)
  })
})

describe("createSchema — generated descriptors against real Postgres", () => {
  it("pre-check and lost race report the same issue through schema.toZodIssues", async () => {
    const UserSchema = createSchema(prisma.user, UserModel, {
      fields: { email: z.email() },
      omit: ["id"], // server-assigned
      unique: [{ fields: ["email"], message: "Email taken" }],
    })
    const signup = async (input: unknown) => {
      try {
        const data = await UserSchema.parseAsync(input)
        await prisma.user.create({ data }).catch(handlePrismaError)
        return undefined
      } catch (e) {
        const issues = UserSchema.toZodIssues(e) // the one error branch
        if (issues === undefined) throw e
        return issues
      }
    }

    // both pass the pre-check, Postgres lets one through
    const results = await Promise.all([
      signup({ email: "race@b.com" }),
      signup({ email: "race@b.com" }),
    ])
    const lostRace = results.find((issues) => issues !== undefined)
    expect(results.filter((issues) => issues === undefined)).toHaveLength(1)

    // a later request is stopped by the pre-check, with the same issue
    const preCheck = await signup({ email: "race@b.com" })
    expect(preCheck).toEqual([{ code: "custom", message: "Email taken", path: ["email"] }])
    expect(lostRace).toEqual(preCheck)
  })

  it("safeWrite: a real race gives one success and one issue, equal to the pre-check's", async () => {
    const UserSchema = createSchema(prisma.user, UserModel, {
      fields: { email: z.email() },
      omit: ["id"],
      unique: [{ fields: ["email"], message: "Email taken" }],
    })
    const signup = (input: unknown) =>
      UserSchema.safeWrite(input, (data) => prisma.user.create({ data }))

    // both pass the pre-check, Postgres lets one through
    const results = await Promise.all([
      signup({ email: "race@b.com" }),
      signup({ email: "race@b.com" }),
    ])
    const won = results.filter((result) => result.success)
    const lost = results.filter((result) => !result.success)
    expect(won).toMatchObject([{ success: true, data: { email: "race@b.com" } }])
    expect(lost).toHaveLength(1)

    const preCheck = await signup({ email: "race@b.com" })
    expect(preCheck).toEqual({
      success: false,
      issues: [{ code: "custom", message: "Email taken", path: ["email"] }],
    })
    expect(lost[0]).toEqual(preCheck)
    expect(await signup({ email: "nope" })).toMatchObject({
      success: false,
      issues: [{ path: ["email"] }],
    })
  })

  it("safeWrite: errors that are not about the input are thrown, typed", async () => {
    const PostSchema = createSchema(prisma.post, PostModel, { omit: ["id"] })
    await expect(
      PostSchema.safeWrite({ authorId: 999_999 }, (data) => prisma.post.create({ data })),
    ).rejects.toBeInstanceOf(PrismaForeignKeyError)

    const UserPatch = createSchema(prisma.user, UserModel, { mode: "update", omit: [] })
    await expect(
      UserPatch.safeWrite({ id: 999_999, email: "ghost@b.com" }, ({ id, email }) =>
        // this repo compiles with exactOptionalPropertyTypes: an optional key is spread in
        prisma.user.update({ where: { id }, data: { ...(email !== undefined && { email }) } }),
      ),
    ).rejects.toBeInstanceOf(PrismaNotFoundError)
  })

  it('mode "update": the record excludes itself through the generated primary key', async () => {
    const one = await prisma.user.create({ data: { email: "one@b.com" } })
    await prisma.user.create({ data: { email: "two@b.com" } })
    const UserPatch = createSchema(prisma.user, UserModel, { mode: "update", omit: [] })

    await expect(UserPatch.parseAsync({ id: one.id, email: "one@b.com" })).resolves.toEqual({
      id: one.id,
      email: "one@b.com",
    })
    await expect(UserPatch.parseAsync({ id: one.id, email: "two@b.com" })).rejects.toMatchObject({
      issues: [{ code: "custom", path: ["email"] }],
    })
  })

  it("composite constraint: pre-check and database error agree", async () => {
    const LikeSchema = createSchema(prisma.like, LikeModel, {
      pick: ["userId", "postId"],
      unique: [{ fields: ["userId", "postId"], message: "Already liked", path: ["postId"] }],
    })
    await prisma.like.create({ data: await LikeSchema.parseAsync({ userId: 1, postId: 2 }) })

    const refine = await LikeSchema.safeParseAsync({ userId: 1, postId: 2 })
    expect(refine.error?.issues).toEqual([
      { code: "custom", message: "Already liked", path: ["postId"] },
    ])

    let caught: unknown
    try {
      await prisma.like.create({ data: { userId: 1, postId: 2 } })
    } catch (e) {
      caught = e
    }
    expect(LikeSchema.toZodIssues(caught)).toEqual(refine.error?.issues)
  })

  it("a conflict on a constraint the schema leaves out is not converted", async () => {
    const NoEmail = createSchema(prisma.user, UserModel, { omit: ["email"] })
    await prisma.user.create({ data: { email: "a@b.com" } })
    let caught: unknown
    try {
      await prisma.user.create({ data: { email: "a@b.com" } })
    } catch (e) {
      caught = e
    }
    expect(NoEmail.toZodIssues(caught)).toBeUndefined()
  })

  it("@map column on a @@map table: the database names differ, the issue is the same", async () => {
    const ClassroomSchema = createSchema(prisma.classroom, ClassroomModel, {
      omit: ["id"],
      unique: [{ fields: ["joinCode"], message: "Code taken" }],
    })
    const input = { joinCode: "abc123", teacher: "ada", room: "1" }
    await prisma.classroom.create({ data: await ClassroomSchema.parseAsync(input) })

    const refine = await ClassroomSchema.safeParseAsync({ ...input, room: "2" })
    expect(refine.error?.issues).toEqual([
      { code: "custom", message: "Code taken", path: ["joinCode"] },
    ])

    let caught: unknown
    try {
      await prisma.classroom.create({ data: { ...input, room: "2" } })
    } catch (e) {
      caught = e
    }
    const cause = (caught as { meta: { driverAdapterError: { cause: unknown } } }).meta
      .driverAdapterError.cause
    expect(cause).toMatchObject({
      constraint: { index: "classes_join_code_key" },
      originalCode: "23505",
    })
    const typed = toTypedError(caught) as PrismaUniqueConstraintError
    // the index name is all Postgres ships: the column arrives split on `_`
    expect(typed.fields).toEqual(["join", "code"])
    expect(typed.constraint).toBe("classes_join_code_key")
    expect(ClassroomSchema.toZodIssues(caught)).toEqual(refine.error?.issues)
  })

  it("@db.VarChar(12): the schema refuses what the database refuses, and nothing more", async () => {
    const ClassroomSchema = createSchema(prisma.classroom, ClassroomModel, { omit: ["id"] })
    const input = { teacher: "ada", room: "1" }

    // 12 characters (24 UTF-16 units) fit the column; the schema counts as the database does
    const emoji = await ClassroomSchema.parseAsync({ ...input, joinCode: "🎓".repeat(12) })
    await expect(prisma.classroom.create({ data: emoji })).resolves.toMatchObject(emoji)

    const tooLong = { ...input, joinCode: "a".repeat(13) }
    const refine = await ClassroomSchema.safeParseAsync(tooLong)
    expect(refine.error?.issues).toMatchObject([
      { code: "too_big", maximum: 12, path: ["joinCode"] },
    ])
    // without the schema the write fails with an untyped P2000
    await expect(prisma.classroom.create({ data: tooLong })).rejects.toMatchObject({
      code: "P2000",
    })
  })

  it('a constraint with a custom database name (map: "...") is matched by that name', async () => {
    const ClassroomSchema = createSchema(prisma.classroom, ClassroomModel, {
      omit: ["id"],
      unique: [{ fields: ["teacher", "room"], message: "Room taken", path: ["room"] }],
    })
    const input = { joinCode: "abc123", teacher: "ada", room: "1" }
    await prisma.classroom.create({ data: await ClassroomSchema.parseAsync(input) })

    const refine = await ClassroomSchema.safeParseAsync({ ...input, joinCode: "other" })
    expect(refine.error?.issues).toEqual([
      { code: "custom", message: "Room taken", path: ["room"] },
    ])

    let caught: unknown
    try {
      await prisma.classroom.create({ data: { ...input, joinCode: "other" } })
    } catch (e) {
      caught = e
    }
    const typed = toTypedError(caught) as PrismaUniqueConstraintError
    expect(typed.fields).toEqual([])
    expect(typed.constraint).toBe("one_room_per_teacher")
    expect(ClassroomSchema.toZodIssues(caught)).toEqual(refine.error?.issues)
  })

  it("DateTime: accepts what Prisma accepts (Date, ISO string with Z or offset) and outputs a Date", async () => {
    const EventSchema = createSchema(prisma.event, EventModel, { pick: ["startsAt"] })
    const instant = new Date("2026-11-18T10:00:00.000Z")

    for (const startsAt of [instant, "2026-11-18T10:00:00Z", "2026-11-18T12:00:00+02:00"]) {
      const data = await EventSchema.parseAsync({ startsAt })
      expect(data.startsAt).toEqual(instant)
      // the raw input is accepted by Prisma too: the schema is not stricter than the database layer
      const stored = await prisma.event.create({ data: { startsAt } })
      expect(stored.startsAt).toEqual(instant)
    }

    for (const startsAt of ["2026-11-18T10:00:00", "2026-11-18", 1795000000000, null]) {
      expect((await EventSchema.safeParseAsync({ startsAt })).success).toBe(false)
      // ...and not looser: Prisma refuses each of these
      await expect(prisma.event.create({ data: { startsAt: startsAt as never } })).rejects.toThrow()
    }
  })
})
