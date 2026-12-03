import { DateTime } from "luxon";
import { buildApp } from "../src/app.js";
import { createPrisma, type Db } from "../src/db.js";
import { SimulatedProvider, type PaymentProvider } from "../src/modules/payments/provider.js";

export const TZ = "America/Argentina/Buenos_Aires";

export const API_URL = "http://api.test";
export const WEB_URL = "http://web.test";

export async function createTestContext(provider: PaymentProvider = new SimulatedProvider(API_URL)) {
  const db = createPrisma(process.env["DATABASE_URL"]);
  const app = await buildApp({
    db,
    jwtSecret: process.env["JWT_SECRET"]!,
    rateLimit: false,
    payments: { provider, holdMinutes: 15 },
    webUrl: WEB_URL,
  });
  await app.ready();
  return { app, db, provider };
}

export async function resetDb(db: Db) {
  await db.$executeRawUnsafe(
    'TRUNCATE "Payment", "Booking", "AvailabilityRule", "Service", "Business", "User" RESTART IDENTITY CASCADE',
  );
}

type App = Awaited<ReturnType<typeof createTestContext>>["app"];

let counter = 0;
export async function registerUser(app: App, role: "OWNER" | "CUSTOMER" = "CUSTOMER") {
  const email = `user${++counter}-${Date.now()}@test.com`;
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email, password: "password123", name: "Test", role },
  });
  if (res.statusCode !== 201) throw new Error(`register falló: ${res.body}`);
  const body = res.json<{ user: { id: string }; token: string }>();
  return { id: body.user.id, token: body.token, email, auth: { authorization: `Bearer ${body.token}` } };
}

/** Negocio con un servicio de 30 min, abierto lunes a viernes de 9 a 13. */
export async function setupBusiness(app: App) {
  const owner = await registerUser(app, "OWNER");
  const business = (
    await app.inject({
      method: "POST",
      url: "/businesses",
      headers: owner.auth,
      payload: { name: "Barbería Test", slug: `barberia-${Date.now()}-${counter}`, timezone: TZ },
    })
  ).json<{ id: string; slug: string }>();

  const service = (
    await app.inject({
      method: "POST",
      url: `/businesses/${business.id}/services`,
      headers: owner.auth,
      payload: { name: "Corte", durationMin: 30, priceCents: 1_000_000 },
    })
  ).json<{ id: string }>();

  await app.inject({
    method: "PUT",
    url: `/businesses/${business.id}/availability`,
    headers: owner.auth,
    payload: {
      rules: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 780 })),
    },
  });

  return { owner, business, service };
}

/** Próximo lunes (al menos dentro de 2 días) en la zona del negocio, YYYY-MM-DD. */
export function nextMonday(): string {
  let d = DateTime.now().setZone(TZ).plus({ days: 2 }).startOf("day");
  while (d.weekday !== 1) d = d.plus({ days: 1 });
  return d.toISODate()!;
}

/** Instante ISO (UTC) para una fecha y hora local del negocio. */
export function localTime(date: string, hhmm: string): string {
  return DateTime.fromISO(`${date}T${hhmm}`, { zone: TZ }).toUTC().toISO()!;
}
