import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/*.test.ts"],
        },
      },
      {
        test: {
          name: "integration",
          include: ["tests/integration/postgres.test.ts"],
          globalSetup: ["tests/integration/setup.ts"],
          testTimeout: 60_000,
        },
      },
      {
        test: {
          name: "mysql",
          include: ["tests/integration/mysql.test.ts"],
          testTimeout: 60_000,
          // starts its own MySQL container (image pull on a fresh machine)
          hookTimeout: 300_000,
        },
      },
      {
        test: {
          name: "sqlite",
          include: ["tests/integration/sqlite.test.ts"],
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
})
