import { buildApp } from "./app.js";
import { config } from "./config.js";
import { createPrisma } from "./db.js";

const db = createPrisma();

const app = await buildApp({
  db,
  jwtSecret: config.JWT_SECRET,
  trustProxy: config.TRUST_PROXY,
  logger:
    config.NODE_ENV === "development"
      ? { level: config.LOG_LEVEL, transport: { target: "pino-pretty" } }
      : { level: config.LOG_LEVEL, redact: ["req.headers.authorization"] },
});

// Apagado ordenado: deja terminar los requests en curso y cierra el pool de la base.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    app.log.info({ signal }, "Apagando");
    await app.close();
    await db.$disconnect();
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: "0.0.0.0" });
