import { Prisma } from "@prisma/client"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import {
  createSchema,
  defineModel,
  handlePrismaError,
  PrismaForeignKeyError,
  PrismaNotFoundError,
  PrismaUniqueConstraintError,
  prismaUnique,
} from "../src/adapters/prisma/index.js"
import { unique } from "../src/core/index.js"
import { LikeModel, UserModel } from "./generated/zod-bridge.js"

function p2002(target: string[]) {
  return new Prisma.PrismaClientKnownRequestError("mock", {
    code: "P2002",
    clientVersion: "0.0.0",
    meta: { target },
  })
}

type Row = Record<string, unknown>

/** A delegate whose `findFirst` answers from `rows` (equality on every `where` key, `NOT` excluded). */
function delegate(name: string, rows: Row[] = []) {
  const findFirst = vi.fn(async (args?: { where?: Row }) => {
    const { NOT, ...where } = args?.where ?? {}
    const matches = (row: Row, filter: Row) =>
      Object.entries(filter).every(([k, v]) => row[k] === v)
    return rows.find((row) => matches(row, where) && !(NOT && matches(row, NOT as Row))) ?? null
  })
  return { $name: name, findFirst }
}

const AccountModel = defineModel({
  name: "Account",
  shape: {
    uuid: z.string(),
    email: z.string(),
    handle: z.string(),
    role: z.string().optional(),
    tenantId: z.int(),
    slug: z.string(),
  },
  primaryKey: ["uuid"],
  unique: [["email"], ["handle"], ["tenantId", "slug"]],
  columns: { email: "email_address" },
})

describe("createSchema", () => {
  it("parses the generated create shape and strips unknown keys", async () => {
    const User = createSchema(delegate("User"), UserModel, { omit: [] })
    await expect(User.parseAsync({ email: "a@b.com", admin: true })).resolves.toEqual({
      email: "a@b.com",
    })
    await expect(User.parseAsync({ id: "1", email: "a@b.com" })).rejects.toMatchObject({
      issues: [{ path: ["id"] }],
    })
  })

  it("requires parseAsync", () => {
    const User = createSchema(delegate("User"), UserModel, { omit: [] })
    expect(() => User.parse({ email: "a@b.com" })).toThrow()
  })

  it("fields override and add to the generated shape", async () => {
    const User = createSchema(delegate("User"), UserModel, {
      omit: [],
      fields: { email: z.email(), password: z.string().min(8) },
    })
    const result = await User.safeParseAsync({ email: "nope", password: "short" })
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([["email"], ["password"]])
  })

  it("pick and omit select columns", async () => {
    const model = delegate("Account")
    const Picked = createSchema(model, AccountModel, { pick: ["email", "handle"] })
    expect(Object.keys(Picked.shape)).toEqual(["email", "handle"])
    const Omitted = createSchema(model, AccountModel, { omit: ["role", "tenantId", "slug"] })
    expect(Object.keys(Omitted.shape)).toEqual(["uuid", "email", "handle"])
  })

  it("wires a uniqueness check for every unique constraint, with defaults equal to unique()", async () => {
    const model = delegate("User", [{ id: 1, email: "taken@b.com" }])
    const User = createSchema(model, UserModel, { omit: [] })
    const byHand = unique(z.object({ email: z.string() }), prismaUnique(model, "email"))

    const result = await User.safeParseAsync({ email: "taken@b.com" })
    expect(result.error?.issues).toEqual([
      { code: "custom", message: "Value already taken", path: ["email"] },
    ])
    expect(result.error?.issues).toEqual(
      (await byHand.safeParseAsync({ email: "taken@b.com" })).error?.issues,
    )
    await expect(User.parseAsync({ email: "free@b.com" })).resolves.toEqual({ email: "free@b.com" })
  })

  it("does not query for a value that already failed validation", async () => {
    const model = delegate("User")
    const User = createSchema(model, UserModel, {
      omit: [],
      fields: { email: z.email() },
    })
    await User.safeParseAsync({ email: "not-an-email" })
    expect(model.findFirst).not.toHaveBeenCalled()
  })

  it("unique rules set message and path per constraint, single and composite", async () => {
    const model = delegate("Account", [
      { uuid: "u1", email: "a@b.com", handle: "ada", tenantId: 1, slug: "home" },
    ])
    const Account = createSchema(model, AccountModel, {
      omit: [],
      unique: [
        { fields: ["email"], message: "Email taken" },
        { fields: ["slug", "tenantId"], message: "Slug taken", path: ["slug"] },
      ],
    })
    const result = await Account.safeParseAsync({
      uuid: "u2",
      email: "a@b.com",
      handle: "ada",
      tenantId: 1,
      slug: "home",
    })
    expect(result.error?.issues).toEqual([
      { code: "custom", message: "Email taken", path: ["email"] },
      { code: "custom", message: "Value already taken", path: ["handle"] },
      { code: "custom", message: "Slug taken", path: ["slug"] },
    ])
  })

  it("excludes the record being edited through the model's real primary key", async () => {
    const model = delegate("Account", [
      { uuid: "u1", email: "a@b.com", handle: "ada", tenantId: 1, slug: "home" },
    ])
    const Account = createSchema(model, AccountModel, { omit: [] })
    const own = { uuid: "u1", email: "a@b.com", handle: "ada", tenantId: 1, slug: "home" }
    await expect(Account.parseAsync(own)).resolves.toEqual(own)
    expect(model.findFirst).toHaveBeenCalledWith({
      where: { email: "a@b.com", NOT: { uuid: "u1" } },
    })
    await expect(Account.parseAsync({ ...own, uuid: "u2" })).rejects.toMatchObject({
      issues: [{ path: ["email"] }, { path: ["handle"] }, { path: [] }],
    })
  })

  it('mode "update": primary key required, the rest optional, absent fields not checked', async () => {
    const model = delegate("User", [
      { id: 1, email: "one@b.com" },
      { id: 2, email: "two@b.com" },
    ])
    const Patch = createSchema(model, UserModel, { mode: "update", omit: [] })

    await expect(Patch.parseAsync({ id: 1 })).resolves.toEqual({ id: 1 })
    expect(model.findFirst).not.toHaveBeenCalled()
    await expect(Patch.parseAsync({ id: 1, email: "one@b.com" })).resolves.toEqual({
      id: 1,
      email: "one@b.com",
    })
    await expect(Patch.parseAsync({ id: 1, email: "two@b.com" })).rejects.toMatchObject({
      issues: [{ message: "Value already taken", path: ["email"] }],
    })
    await expect(Patch.parseAsync({ email: "new@b.com" })).rejects.toMatchObject({
      issues: [{ path: ["id"] }],
    })
  })

  it("leaves out the check of a constraint whose fields the schema does not hold", async () => {
    const model = delegate("Account", [{ uuid: "u1", email: "a@b.com", handle: "ada" }])
    const Account = createSchema(model, AccountModel, { pick: ["email"] })
    await expect(Account.parseAsync({ email: "new@b.com" })).resolves.toEqual({
      email: "new@b.com",
    })
    expect(model.findFirst).toHaveBeenCalledTimes(1)
  })

  it("a constraint on a field named like an Object.prototype member needs the field itself", () => {
    const Odd = defineModel({
      name: "Odd",
      shape: { id: z.int(), toString: z.string() },
      primaryKey: ["id"],
      unique: [["toString"]],
    })
    const model = delegate("Odd")
    const WithoutIt = createSchema(model, Odd, { pick: ["id"] })
    expect(WithoutIt.toZodIssues(p2002(["toString"]))).toBeUndefined()
    expect(() =>
      createSchema(model, Odd, { pick: ["id"], unique: [{ fields: ["toString"] }] }),
    ).toThrow(/no unique constraint/)
  })

  it("throws without pick or omit (JavaScript callers), naming the fix", () => {
    const untyped = createSchema as (...args: unknown[]) => unknown
    expect(() => untyped(delegate("User"), UserModel)).toThrow(/neither pick nor omit.*Fix:/)
    expect(() => untyped(delegate("User"), UserModel, { mode: "update" })).toThrow(
      /neither pick nor omit/,
    )
  })

  it("throws at build time on a delegate / descriptor mismatch, naming the fix", () => {
    expect(() => createSchema(delegate("Post"), UserModel, { omit: [] })).toThrow(
      /"Post" delegate with the "User" descriptor\. Fix:/,
    )
  })

  it("throws at build time on a unique rule that matches no constraint of the schema", () => {
    const model = delegate("Account")
    expect(() =>
      createSchema(model, AccountModel, {
        omit: [],
        unique: [{ fields: ["emial"], message: "x" }],
      }),
    ).toThrow(/no unique constraint on \[emial\].*Fix:/)
    expect(() =>
      createSchema(model, AccountModel, { omit: ["email"], unique: [{ fields: ["email"] }] }),
    ).toThrow(/no unique constraint on \[email\]/)
  })
})

describe("createSchema().toZodIssues — the race window reports what the pre-check reports", () => {
  const taken = { uuid: "u1", email: "a@b.com", handle: "ada", tenantId: 1, slug: "home" }
  const options = {
    omit: [],
    unique: [
      { fields: ["email"], message: "Email taken" },
      { fields: ["tenantId", "slug"], message: "Slug taken", path: ["slug"] },
    ],
  } as const

  it("returns the issues of a ZodError", async () => {
    const Account = createSchema(delegate("Account", [taken]), AccountModel, options)
    const error = await Account.parseAsync({ ...taken, uuid: "u2" }).catch((e: unknown) => e)
    expect(Account.toZodIssues(error)).toEqual((error as z.ZodError).issues)
  })

  it("converts a typed or raw unique conflict to the pre-check issue of that constraint", async () => {
    const Account = createSchema(delegate("Account", [taken]), AccountModel, options)
    const refine = await Account.safeParseAsync({ ...taken, uuid: "u2" })
    const [email, handle, slug] = refine.error?.issues ?? []

    // `email` is @map("email_address"): the database names the column, the issue names the field
    const raw = p2002(["email_address"])
    expect(Account.toZodIssues(raw)).toEqual([email])
    let typed: unknown
    try {
      handlePrismaError(raw)
    } catch (e) {
      typed = e
    }
    expect(Account.toZodIssues(typed)).toEqual([email])
    expect(Account.toZodIssues(p2002(["handle"]))).toEqual([handle])
    expect(Account.toZodIssues(p2002(["slug", "tenantId"]))).toEqual([slug])
  })

  it("returns undefined for a constraint the schema does not validate, and for other errors", () => {
    const Account = createSchema(delegate("Account"), AccountModel, { omit: ["handle"] })
    expect(Account.toZodIssues(p2002(["handle"]))).toBeUndefined()
    expect(Account.toZodIssues(p2002([]))).toBeUndefined()
    expect(Account.toZodIssues(new Error("boom"))).toBeUndefined()
    expect(
      Account.toZodIssues(
        new Prisma.PrismaClientKnownRequestError("mock", { code: "P2025", clientVersion: "0" }),
      ),
    ).toBeUndefined()
  })

  it("matches a constraint with a custom database name by that name", async () => {
    const RoomModel = defineModel({
      name: "Room",
      shape: { id: z.int().optional(), teacher: z.string(), room: z.string() },
      primaryKey: ["id"],
      unique: [["teacher", "room"]],
      constraints: { one_room_per_teacher: ["teacher", "room"] },
    })
    const named = (index: string) =>
      new Prisma.PrismaClientKnownRequestError("mock", {
        code: "P2002",
        clientVersion: "0.0.0",
        // Prisma 7.10+ ships only the index name: nothing to derive fields from
        meta: { driverAdapterError: { cause: { constraint: { index }, table: "Room" } } },
      })
    const taken = { teacher: "ada", room: "1" }
    const Room = createSchema(delegate("Room", [taken]), RoomModel, {
      omit: ["id"],
      unique: [{ fields: ["room", "teacher"], message: "Room taken", path: ["room"] }],
    })
    const refine = await Room.safeParseAsync(taken)
    expect(refine.error?.issues).toEqual([
      { code: "custom", message: "Room taken", path: ["room"] },
    ])
    expect(Room.toZodIssues(named("one_room_per_teacher"))).toEqual(refine.error?.issues)
    expect(Room.toZodIssues(named("another_name"))).toBeUndefined()

    // a schema that does not hold the constraint leaves its error alone
    const NoRoom = createSchema(delegate("Room"), RoomModel, { pick: ["teacher"] })
    expect(NoRoom.toZodIssues(named("one_room_per_teacher"))).toBeUndefined()

    // an error without a constraint name (older Prisma) still matches by fields
    expect(Room.toZodIssues(p2002(["teacher", "room"]))).toEqual(refine.error?.issues)
  })

  it("custom names: every name of a field group matches, and a name wins over guessed fields", () => {
    const TModel = defineModel({
      name: "T",
      shape: { a: z.string(), b: z.string() },
      primaryKey: [],
      unique: [["a"], ["a", "b"]],
      // two column orders of one group, and a name that reads like the default name of [a]
      constraints: { a_only: ["a"], T_a_key: ["a", "b"], b_then_a: ["b", "a"] },
    })
    const named = (index: string) =>
      new Prisma.PrismaClientKnownRequestError("mock", {
        code: "P2002",
        clientVersion: "0.0.0",
        meta: { driverAdapterError: { cause: { constraint: { index }, table: "T" } } },
      })
    const T = createSchema(delegate("T"), TModel, {
      omit: [],
      unique: [
        { fields: ["a"], message: "a taken" },
        { fields: ["a", "b"], message: "pair taken" },
      ],
    })
    const pair = [{ code: "custom", message: "pair taken", path: [] }]
    expect(T.toZodIssues(named("T_a_key"))).toEqual(pair)
    expect(T.toZodIssues(named("b_then_a"))).toEqual(pair)
    expect(T.toZodIssues(named("a_only"))).toEqual([
      { code: "custom", message: "a taken", path: ["a"] },
    ])
  })

  it("a schema without unique constraints still passes a ZodError through", async () => {
    const NoUnique = createSchema(delegate("Account"), AccountModel, { pick: ["role"] })
    const error = await NoUnique.parseAsync({ role: 1 }).catch((e: unknown) => e)
    expect(NoUnique.toZodIssues(error)).toEqual((error as z.ZodError).issues)
    expect(NoUnique.toZodIssues(p2002(["email_address"]))).toBeUndefined()
  })

  it("composite constraint of a model without primary key reports at the root", async () => {
    const model = delegate("Like", [{ userId: 1, postId: 2 }])
    const Like = createSchema(model, LikeModel, { omit: [] })
    const refine = await Like.safeParseAsync({ userId: 1, postId: 2 })
    expect(refine.error?.issues).toEqual([
      { code: "custom", message: "Value already taken", path: [] },
    ])
    expect(Like.toZodIssues(p2002(["userId", "postId"]))).toEqual(refine.error?.issues)
  })
})

describe("createSchema().safeWrite — parse, write and the race window in one call", () => {
  const taken = { uuid: "u1", email: "a@b.com", handle: "ada", tenantId: 1, slug: "home" }
  const fresh = { uuid: "u2", email: "new@b.com", handle: "grace", tenantId: 1, slug: "about" }
  const options = {
    omit: [],
    unique: [{ fields: ["email"], message: "Email taken" }],
  } as const

  it("invalid input: the issues of safeParseAsync, and the write is not called", async () => {
    const Account = createSchema(delegate("Account", [taken]), AccountModel, options)
    const write = vi.fn(async () => "never")
    // a type error, then a unique pre-check that fails
    for (const input of [
      { ...fresh, tenantId: "1" },
      { ...fresh, email: taken.email },
    ]) {
      const refine = await Account.safeParseAsync(input)
      expect(refine.error?.issues).toHaveLength(1)
      expect(await Account.safeWrite(input, write)).toEqual({
        success: false,
        issues: refine.error?.issues,
      })
    }
    expect(write).not.toHaveBeenCalled()
  })

  it("valid input: the write gets the parsed value, the result carries what it returned", async () => {
    const Account = createSchema(delegate("Account"), AccountModel, options)
    const write = vi.fn(async (data: { uuid: string }) => ({ ...data, createdAt: 1 }))

    const result = await Account.safeWrite({ ...fresh, admin: true }, write)
    // parsed: the unknown key is stripped before the write sees it
    expect(write).toHaveBeenCalledWith(fresh)
    expect(result).toEqual({ success: true, data: { ...fresh, createdAt: 1 } })
  })

  it("lost race: the unique conflict of the write is the issue of the pre-check", async () => {
    // the pre-check of this request saw no row (empty delegate); another request then inserted one
    const Account = createSchema(delegate("Account"), AccountModel, options)
    const refine = await createSchema(
      delegate("Account", [taken]),
      AccountModel,
      options,
    ).safeParseAsync({ ...fresh, email: taken.email })

    const result = await Account.safeWrite({ ...fresh, email: taken.email }, async () => {
      throw p2002(["email_address"])
    })
    expect(result).toEqual({ success: false, issues: refine.error?.issues })
    expect(result).toEqual({
      success: false,
      issues: [{ code: "custom", message: "Email taken", path: ["email"] }],
    })
  })

  it("rethrows other Prisma errors as their typed class", async () => {
    const Account = createSchema(delegate("Account"), AccountModel, { omit: ["handle"] })
    const input = { ...fresh, handle: undefined }
    const known = (code: string, meta?: Record<string, unknown>) =>
      new Prisma.PrismaClientKnownRequestError("mock", {
        code,
        clientVersion: "0",
        ...(meta ? { meta } : {}),
      })
    const failing = (error: unknown) =>
      Account.safeWrite(input, async () => {
        throw error
      })

    await expect(failing(known("P2025"))).rejects.toBeInstanceOf(PrismaNotFoundError)
    await expect(failing(known("P2003", { field_name: "tenantId" }))).rejects.toBeInstanceOf(
      PrismaForeignKeyError,
    )
    // a unique constraint this schema does not validate: typed, never a validation result
    await expect(failing(p2002(["handle"]))).rejects.toBeInstanceOf(PrismaUniqueConstraintError)
    // not a Prisma error: untouched
    const boom = new Error("boom")
    await expect(failing(boom)).rejects.toBe(boom)
    const untyped = known("P2000")
    await expect(failing(untyped)).rejects.toBe(untyped)
  })

  it("a ZodError thrown inside the write is rethrown: it is not about the request", async () => {
    const Account = createSchema(delegate("Account"), AccountModel, options)
    const serverData = await z
      .object({ total: z.number() })
      .parseAsync({ total: "x" })
      .catch((e: unknown) => e)
    expect(serverData).toBeInstanceOf(z.ZodError)
    // the manual pattern would send these issues to the client
    expect(Account.toZodIssues(serverData)).toBeDefined()

    await expect(
      Account.safeWrite(fresh, async () => {
        throw serverData
      }),
    ).rejects.toBe(serverData)
  })

  it('mode "update": the caller merges the route id in, the record excludes itself', async () => {
    const Patch = createSchema(delegate("Account", [taken]), AccountModel, {
      ...options,
      mode: "update",
    })
    const write = vi.fn(async ({ uuid, ...data }: { uuid: string }) => ({ uuid, data }))

    const own = await Patch.safeWrite({ email: taken.email, uuid: "u1" }, write)
    expect(own).toEqual({ success: true, data: { uuid: "u1", data: { email: taken.email } } })
    const other = await Patch.safeWrite({ email: taken.email, uuid: "u2" }, write)
    expect(other).toMatchObject({ success: false, issues: [{ message: "Email taken" }] })
    const noId = await Patch.safeWrite({ email: "x@b.com" }, write)
    expect(noId).toMatchObject({ success: false, issues: [{ path: ["uuid"] }] })
    expect(write).toHaveBeenCalledTimes(1)
  })
})
