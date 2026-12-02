import { defineConfig } from "vitest/config";

const TEST_DATABASE_URL =
  process.env["TEST_DATABASE_URL"] ??
  "postgresql://reservas:reservas@localhost:5432/reservas_test?schema=public";

export default defineConfig({
  test: {
    env: {
      NODE_ENV: "test",
      DATABASE_URL: TEST_DATABASE_URL,
      JWT_SECRET: "test-secret-de-al-menos-treinta-y-dos-caracteres",
      LOG_LEVEL: "silent",
    },
    globalSetup: ["./test/global-setup.ts"],
    // Los tests de integración comparten una base real: corren en serie.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
