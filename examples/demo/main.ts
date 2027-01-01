import { execFileSync } from "node:child_process"
import { PrismaPg } from "@prisma/adapter-pg"
import { z } from "zod"
import { unique } from "zod-bridge"
import {
  createSchema,
  findOrThrow,
  handlePrismaError,
  PrismaForeignKeyError,
  PrismaNotFoundError,
  PrismaUniqueConstraintError,
  prismaUnique,
  prismaUniqueComposite,
} from "zod-bridge/prisma"
// written by `prisma generate` (generator zodBridge in prisma/schema.prisma)
import { PrismaClient } from "./prisma/generated/client/client.js"
import { PostModel, UserModel } from "./prisma/generated/zod-bridge.js"

// --- tiny ANSI helpers (no deps) ---------------------------------------------
const bold = (s: string): string => `\x1b[1m${s}\x1b[0m`
const dim = (s: string): string => `\x1b[2m${s}\x1b[0m`
const green = (s: string): string => `\x1b[32m${s}\x1b[0m`
const red = (s: string): string => `\x1b[31m${s}\x1b[0m`
const cyan = (s: string): string => `\x1b[36m${s}\x1b[0m`
const yellow = (s: string): string => `\x1b[33m${s}\x1b[0m`

let step = 0
function section(title: string): void {
  step += 1
  console.log(`\n${bold(cyan(`${step}. ${title}`))}`)
}
function ok(msg: string): void {
  console.log(`   ${green("✔")} ${msg}`)
}
function caught(msg: string): void {
  console.log(`   ${red("✖")} ${msg}`)
}
function code(msg: string): void {
  console.log(`   ${dim(msg)}`)
}

// The demo is also a CI gate: a scenario that does not end as shown fails the run.
function expect(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(`demo: expected ${what}`)
}
/** Runs a query that must fail and returns what handlePrismaError rethrows. */
async function typedError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (e) {
    try {
      handlePrismaError(e)
    } catch (typed) {
      return typed
    }
  }
  throw new Error("demo: expected the query to fail")
}

// --- setup ---------------------------------------------------------------------
const prisma = new PrismaClient({ adapter: new PrismaPg(process.env["DATABASE_URL"]!) })

async function main(): Promise<void> {
  await prisma.$executeRawUnsafe(`TRUNCATE "User", "Post", "Like" RESTART IDENTITY CASCADE`)

  console.log(bold("\nzod-bridge demo") + dim("  — typed Prisma errors + DB-aware Zod validators"))

  // 1 ---------------------------------------------------------------------------
  section("handlePrismaError: P2002 becomes a typed error")
  const alice = await prisma.user.create({ data: { email: "alice@example.com" } })
  ok(`created user #${alice.id} alice@example.com`)
  code(`await prisma.user.create({ data: { email: "alice@example.com" } })`)
  const duplicate = await typedError(() =>
    prisma.user.create({ data: { email: "alice@example.com" } }),
  )
  expect(duplicate instanceof PrismaUniqueConstraintError, "a PrismaUniqueConstraintError")
  expect(duplicate.fields.join() === "email", `fields ["email"]`)
  caught(`PrismaUniqueConstraintError  fields=${JSON.stringify(duplicate.fields)}`)

  // 2 ---------------------------------------------------------------------------
  section("unique(): Zod checks the database before you insert")
  const EmailSchema = unique(z.email(), prismaUnique(prisma.user, "email"), "Email already taken")
  code(`unique(z.email(), prismaUnique(prisma.user, "email"), "Email already taken")`)

  const taken = await EmailSchema.safeParseAsync("alice@example.com")
  expect(taken.error?.issues[0]?.message === "Email already taken", "a taken email to be rejected")
  caught(`"alice@example.com" → ${yellow(taken.error?.issues[0]?.message ?? "")}`)

  const free = await EmailSchema.safeParseAsync("bob@example.com")
  expect(free.success, "a free email to be valid")
  ok(`"bob@example.com" → ${free.success ? "valid" : "invalid"}`)

  // 3 ---------------------------------------------------------------------------
  section("Update: editing your own record is not a conflict")
  const UserSchema = unique(
    z.object({ id: z.number(), email: z.email() }),
    prismaUnique(prisma.user, "email"),
    "Email already taken",
  )
  code(`unique(z.object({ id, email }), prismaUnique(prisma.user, "email"))`)
  const own = await UserSchema.safeParseAsync({ id: alice.id, email: "alice@example.com" })
  expect(own.success, "the own row to be valid")
  ok(
    `{ id: ${alice.id}, email: "alice@example.com" } → ${own.success ? "valid (own row excluded)" : "invalid"}`,
  )
  const other = await UserSchema.safeParseAsync({ id: alice.id + 1, email: "alice@example.com" })
  expect(other.error?.issues[0]?.path.join() === "email", "another row to be rejected at email")
  caught(
    `{ id: ${alice.id + 1}, email: "alice@example.com" } → ${yellow(other.error?.issues[0]?.message ?? "")} at ${JSON.stringify(other.error?.issues[0]?.path)}`,
  )

  // 4 ---------------------------------------------------------------------------
  section("unique() + prismaUniqueComposite(): multi-column unique constraints")
  const post = await prisma.post.create({ data: { authorId: alice.id } })
  await prisma.like.create({ data: { userId: alice.id, postId: post.id } })
  ok(`alice liked post #${post.id}`)

  const LikeSchema = unique(
    z.object({ userId: z.number(), postId: z.number() }),
    prismaUniqueComposite(prisma.like, ["userId", "postId"]),
    "Already liked this post",
  )
  code(
    `unique(z.object({ userId, postId }), prismaUniqueComposite(prisma.like, ["userId", "postId"]))`,
  )
  const again = await LikeSchema.safeParseAsync({ userId: alice.id, postId: post.id })
  expect(again.error?.issues[0]?.message === "Already liked this post", "a second like rejected")
  caught(
    `{ userId: ${alice.id}, postId: ${post.id} } → ${yellow(again.error?.issues[0]?.message ?? "")}`,
  )

  // 5 ---------------------------------------------------------------------------
  section("PrismaForeignKeyError: P2003")
  code(`await prisma.post.create({ data: { authorId: 9999 } })`)
  const orphan = await typedError(() => prisma.post.create({ data: { authorId: 9999 } }))
  expect(orphan instanceof PrismaForeignKeyError, "a PrismaForeignKeyError")
  expect(orphan.fieldName === "authorId", `fieldName "authorId"`)
  caught(`PrismaForeignKeyError  fieldName=${JSON.stringify(orphan.fieldName)}`)

  // 6 ---------------------------------------------------------------------------
  section("findOrThrow: no more null checks")
  code(`await findOrThrow(() => prisma.user.findUnique({ where: { id: 9999 } }))`)
  const missing = await findOrThrow(() => prisma.user.findUnique({ where: { id: 9999 } })).catch(
    (e: unknown) => e,
  )
  expect(missing instanceof PrismaNotFoundError, "a PrismaNotFoundError")
  caught(`PrismaNotFoundError  "${missing.message}"`)

  // 7 ---------------------------------------------------------------------------
  section("Race condition: Zod check is UX, handlePrismaError is the safety net")
  const RaceSchema = unique(z.email(), prismaUnique(prisma.user, "email"), "Email already taken")
  code(
    `// two requests validate the same email at the same instant — both pass, nothing inserted yet`,
  )
  const [a, b] = await Promise.all([
    RaceSchema.safeParseAsync("race@example.com"),
    RaceSchema.safeParseAsync("race@example.com"),
  ])
  expect(a.success && b.success, "both requests to pass the pre-check")
  ok(`request A passed Zod: ${a.success}   request B passed Zod: ${b.success}`)

  code(`// both insert — Postgres lets exactly one through, handlePrismaError types the other`)
  const insert = async (label: string): Promise<string> => {
    try {
      await prisma.user.create({ data: { email: "race@example.com" } })
      return `${green("✔")} ${label}: inserted`
    } catch (e) {
      try {
        handlePrismaError(e)
      } catch (typed) {
        if (typed instanceof PrismaUniqueConstraintError) {
          return `${red("✖")} ${label}: PrismaUniqueConstraintError  fields=${JSON.stringify(typed.fields)}`
        }
      }
      throw e
    }
  }
  const results = await Promise.all([insert("request A"), insert("request B")])
  expect(results.filter((r) => r.includes("inserted")).length === 1, "exactly one insert to win")
  for (const r of results) console.log(`   ${r}`)

  // 8 ---------------------------------------------------------------------------
  section("createSchema() + safeWrite(): both layers from the Prisma schema, no try / catch")
  const SignupSchema = createSchema(prisma.user, UserModel, {
    fields: { email: z.email() },
    omit: ["id"],
    unique: [{ fields: ["email"], message: "Email already taken" }],
  })
  code(
    `createSchema(prisma.user, UserModel, { fields: { email: z.email() }, omit: ["id"], unique: [...] })`,
  )
  code(`await SignupSchema.safeWrite(input, (data) => prisma.user.create({ data }))`)
  const signup = async (label: string, input: unknown): Promise<string> => {
    // parse, write, and the lost race converted to the pre-check's issue
    const result = await SignupSchema.safeWrite(input, (data) => prisma.user.create({ data }))
    return result.success
      ? `${green("✔")} ${label}: inserted #${result.data.id}`
      : `${red("✖")} ${label}: ${yellow(JSON.stringify(result.issues))}`
  }
  code(`// two concurrent signups, then a third: the loser of the race and the pre-check agree`)
  const signups = await Promise.all([
    signup("request A", { email: "carol@example.com" }),
    signup("request B", { email: "carol@example.com" }),
  ])
  signups.push(await signup("request C", { email: "carol@example.com" }))
  expect(signups.filter((r) => r.includes("inserted")).length === 1, "exactly one signup to win")
  // either A or B wins the race: compare the two rejected results, whichever they are
  const rejected = signups.filter((r) => !r.includes("inserted")).map((r) => r.slice(-40))
  expect(
    rejected.length === 2 && rejected[0] === rejected[1],
    "the lost race and the pre-check to give the same issues",
  )
  for (const r of signups) console.log(`   ${r}`)

  code(`// anything that is not about the input is thrown, typed: no .catch(handlePrismaError)`)
  const PostSchema = createSchema(prisma.post, PostModel, { omit: ["id"] })
  const orphanPost = await PostSchema.safeWrite({ authorId: 9999 }, (data) =>
    prisma.post.create({ data }),
  ).catch((e: unknown) => e)
  expect(orphanPost instanceof PrismaForeignKeyError, "safeWrite to throw a PrismaForeignKeyError")
  caught(`PrismaForeignKeyError  fieldName=${JSON.stringify(orphanPost.fieldName)}`)

  const PatchSchema = createSchema(prisma.user, UserModel, { mode: "update", omit: [] })
  code(
    `createSchema(prisma.user, UserModel, { mode: "update", omit: [] })  // id required, rest optional`,
  )
  const ownPatch = await PatchSchema.safeParseAsync({ id: alice.id, email: "alice@example.com" })
  expect(ownPatch.success, "the own row to be valid in update mode")
  ok(
    `{ id: ${alice.id}, email: "alice@example.com" } → ${ownPatch.success ? "valid (own row excluded by primary key)" : "invalid"}`,
  )

  // 9 ---------------------------------------------------------------------------
  section("zod-bridge doctor: find hand-rolled Prisma error handling")
  code(`npx zod-bridge doctor legacy --json  // read-only, always exits 0`)
  const report = JSON.parse(
    execFileSync("npx", ["zod-bridge", "doctor", "legacy", "--json"], { encoding: "utf8" }),
  ) as { findings: { file: string; line: number; rule: string; replacement: string }[] }
  for (const f of report.findings) {
    caught(`${f.file}:${f.line}  ${yellow(f.rule)}  ${dim(`→ ${f.replacement.split(";")[0]}`)}`)
  }
  const found = report.findings.map((f) => f.rule).join(", ")
  if (found !== "P2002, meta.target, P2025") {
    throw new Error(`doctor: expected P2002, meta.target, P2025 in legacy/users.ts, got ${found}`)
  }
  ok(`${report.findings.length} findings in legacy/users.ts, each with its zod-bridge replacement`)

  console.log(
    `\n${green(bold("Done."))} ${dim("All errors above were typed — no magic string codes.")}\n`,
  )
}

main()
  .catch((e: unknown) => {
    console.error(red("Demo failed:"), e)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
