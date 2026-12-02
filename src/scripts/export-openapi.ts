/**
 * Exporta la especificación OpenAPI a openapi.json sin levantar el servidor
 * ni conectarse a la base. El frontend genera sus tipos a partir de este archivo.
 */
import { writeFileSync } from "node:fs";
import { buildApp } from "../app.js";
import { createPrisma } from "../db.js";

const app = await buildApp({
  db: createPrisma(),
  jwtSecret: "x".repeat(32),
});
await app.ready();

const out = process.argv[2] ?? "openapi.json";
writeFileSync(out, JSON.stringify(app.swagger(), null, 2) + "\n");
console.log(`OpenAPI exportado a ${out}`);
await app.close();
