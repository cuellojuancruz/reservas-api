import { execSync } from "node:child_process";
import type { TestProject } from "vitest/node";

/** Aplica las migraciones a la base de tests antes de correr la suite. */
export default function setup(project: TestProject) {
  const databaseUrl = project.config.env["DATABASE_URL"];
  execSync("pnpm exec prisma migrate deploy", {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: String(databaseUrl) },
  });
}
