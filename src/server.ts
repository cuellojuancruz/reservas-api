import { buildApp } from "./app.js";
import { config } from "./config.js";
import { createPrisma } from "./db.js";
import { MercadoPagoProvider, SimulatedProvider, type PaymentProvider } from "./modules/payments/provider.js";
import { expirePendingBookings } from "./modules/payments/service.js";

const db = createPrisma();

const provider: PaymentProvider =
  config.PAYMENTS_PROVIDER === "mercadopago"
    ? new MercadoPagoProvider({
        accessToken: config.MP_ACCESS_TOKEN!,
        webhookSecret: config.MP_WEBHOOK_SECRET!,
        publicApiUrl: config.PUBLIC_API_URL,
        webUrl: config.WEB_URL,
      })
    : new SimulatedProvider(config.PUBLIC_API_URL);

const app = await buildApp({
  db,
  jwtSecret: config.JWT_SECRET,
  trustProxy: config.TRUST_PROXY,
  payments: { provider, holdMinutes: config.PAYMENT_HOLD_MINUTES },
  webUrl: config.WEB_URL,
  logger:
    config.NODE_ENV === "development"
      ? { level: config.LOG_LEVEL, transport: { target: "pino-pretty" } }
      : { level: config.LOG_LEVEL, redact: ["req.headers.authorization"] },
});
app.log.info({ provider: provider.name }, "Proveedor de pagos");

// Libera cada minuto los horarios retenidos cuya seña no se pagó a tiempo. La disponibilidad
// y la creación de reservas ya ignoran las retenciones vencidas: esto solo deja el estado al día.
const sweeper = setInterval(async () => {
  try {
    const expired = await expirePendingBookings(db);
    if (expired > 0) app.log.info({ expired }, "Reservas vencidas sin pagar la seña");
  } catch (err) {
    app.log.error({ err }, "Falló la expiración de reservas pendientes");
  }
}, 60_000);
sweeper.unref();

// Apagado ordenado: deja terminar los requests en curso y cierra el pool de la base.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    app.log.info({ signal }, "Apagando");
    clearInterval(sweeper);
    await app.close();
    await db.$disconnect();
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: "0.0.0.0" });
