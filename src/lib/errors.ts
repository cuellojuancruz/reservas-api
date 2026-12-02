export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const notFound = (what: string) => new AppError(404, "NOT_FOUND", `${what} no encontrado`);
export const forbidden = (msg = "No tenés permiso para esta acción") => new AppError(403, "FORBIDDEN", msg);
export const conflict = (code: string, msg: string) => new AppError(409, code, msg);
export const badRequest = (code: string, msg: string) => new AppError(400, code, msg);

/**
 * Busca un código SQLSTATE de Postgres en un error de Prisma.
 *
 * Con driver adapters, Prisma envuelve el error del driver `pg` en un
 * PrismaClientKnownRequestError genérico (ej. P2039) y deja el original en
 * `meta.driverAdapterError.cause`: { originalCode: "23P01", ... }.
 * Ojo: los códigos de Prisma (P2039) también tienen 5 caracteres, así que
 * se excluyen explícitamente.
 */
export function findPgCode(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== "object" || depth > 5) return undefined;
  const e = err as Record<string, unknown>;
  for (const key of ["originalCode", "code"]) {
    const v = e[key];
    if (typeof v === "string" && /^[0-9A-Z]{5}$/.test(v) && !/^P\d{4}$/.test(v)) return v;
  }
  const meta = e["meta"] as Record<string, unknown> | undefined;
  const fromMeta = findPgCode(meta?.["driverAdapterError"], depth + 1);
  if (fromMeta) return fromMeta;
  return findPgCode(e["cause"], depth + 1);
}

/** Código de error de Prisma (P2002, etc.) si lo hay. */
export function prismaCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === "string" && code.startsWith("P")) return code;
  }
  return undefined;
}

export const PG_EXCLUSION_VIOLATION = "23P01";
export const PG_UNIQUE_VIOLATION = "23505";
