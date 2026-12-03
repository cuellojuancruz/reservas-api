import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(32, "JWT_SECRET debe tener al menos 32 caracteres"),
  /** "true" cuando la API corre detrás de un proxy o load balancer (Render, Fly, etc.). */
  TRUST_PROXY: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /**
   * "simulated" (por defecto): checkout de demo servido por esta misma API, sin credenciales.
   * "mercadopago": Checkout Pro real; requiere MP_ACCESS_TOKEN y MP_WEBHOOK_SECRET.
   */
  PAYMENTS_PROVIDER: z.enum(["simulated", "mercadopago"]).default("simulated"),
  MP_ACCESS_TOKEN: z.string().optional(),
  MP_WEBHOOK_SECRET: z.string().optional(),
  /** URL pública de esta API: destino de los webhooks y del checkout simulado. */
  PUBLIC_API_URL: z.string().url().default("http://localhost:3000"),
  /** URL del frontend, a la que vuelve el cliente después de pagar. */
  WEB_URL: z.string().url().default("http://localhost:5173"),
  /** Minutos que se retiene un horario mientras se paga la seña. */
  PAYMENT_HOLD_MINUTES: z.coerce.number().int().min(1).max(120).default(15),
});

const parsed = envSchema
  .refine((e) => e.PAYMENTS_PROVIDER !== "mercadopago" || (e.MP_ACCESS_TOKEN && e.MP_WEBHOOK_SECRET), {
    message: "PAYMENTS_PROVIDER=mercadopago requiere MP_ACCESS_TOKEN y MP_WEBHOOK_SECRET",
  })
  .safeParse(process.env);

if (!parsed.success) {
  console.error("Variables de entorno inválidas:", z.treeifyError(parsed.error));
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;
