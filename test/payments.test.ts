import { createHmac } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { cancelBooking } from "../src/modules/bookings/service.js";
import {
  MercadoPagoProvider,
  SimulatedProvider,
  type CheckoutRequest,
  type ProviderPayment,
} from "../src/modules/payments/provider.js";
import { processPayment } from "../src/modules/payments/service.js";
import {
  API_URL,
  WEB_URL,
  createTestContext,
  localTime,
  nextMonday,
  registerUser,
  resetDb,
  setupBusiness,
} from "./helpers.js";

const ctx = await createTestContext();
const { app, db } = ctx;
const provider = ctx.provider as SimulatedProvider;
const payments = { provider, holdMinutes: 15 };

beforeEach(async () => {
  await resetDb(db);
  provider.refunded.length = 0;
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const DEPOSIT = 300_000; // $3.000

/** Negocio cuyo servicio pide seña. */
async function setupWithDeposit() {
  const setup = await setupBusiness(app);
  const res = await app.inject({
    method: "PATCH",
    url: `/businesses/${setup.business.id}/services/${setup.service.id}`,
    headers: setup.owner.auth,
    payload: { depositCents: DEPOSIT },
  });
  expect(res.statusCode).toBe(200);
  return setup;
}

type Setup = Awaited<ReturnType<typeof setupWithDeposit>>;

async function book(setup: Setup, customer: { auth: Record<string, string> }, hhmm = "10:00") {
  return app.inject({
    method: "POST",
    url: "/bookings",
    headers: customer.auth,
    payload: { serviceId: setup.service.id, startsAt: localTime(nextMonday(), hhmm) },
  });
}

async function pendingBooking(hhmm = "10:00") {
  const setup = await setupWithDeposit();
  const customer = await registerUser(app);
  const res = await book(setup, customer, hhmm);
  expect(res.statusCode).toBe(201);
  return { ...setup, customer, booking: res.json<{ id: string }>() };
}

async function getBooking(id: string, auth: Record<string, string>) {
  const res = await app.inject({ url: `/bookings/${id}`, headers: auth });
  expect(res.statusCode).toBe(200);
  return res.json();
}

/** Lo que pasaría si Mercado Pago aprueba un pago y nos notifica. */
function payAndNotify(bookingId: string, amountCents = DEPOSIT) {
  return processPayment(db, provider, provider.pay(bookingId, amountCents));
}

describe("reservas con seña", () => {
  it("nacen pendientes de pago, retienen el horario y devuelven el checkout", async () => {
    const setup = await setupWithDeposit();
    const customer = await registerUser(app);
    const res = await book(setup, customer);

    expect(res.statusCode).toBe(201);
    const booking = res.json();
    expect(booking).toMatchObject({
      status: "PENDING_PAYMENT",
      deposit: {
        amountCents: DEPOSIT,
        status: "PENDING",
        checkoutUrl: `${API_URL}/pagos/simulado/${booking.id}`,
      },
    });
    const minutes = (new Date(booking.deposit.expiresAt).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15);

    // Nadie más puede tomar el horario mientras se paga.
    const other = await book(setup, await registerUser(app));
    expect(other.statusCode).toBe(409);
    const avail = await app.inject({
      url: `/services/${setup.service.id}/availability?date=${nextMonday()}`,
    });
    expect(avail.json().slots).not.toContain(new Date(localTime(nextMonday(), "10:00")).toISOString());
  });

  it("los servicios sin seña siguen confirmando al instante", async () => {
    const setup = await setupBusiness(app);
    const res = await book(setup, await registerUser(app));
    expect(res.json()).toMatchObject({ status: "CONFIRMED", deposit: null });
  });

  it("la seña no puede superar el precio", async () => {
    const setup = await setupBusiness(app);
    const res = await app.inject({
      method: "PATCH",
      url: `/businesses/${setup.business.id}/services/${setup.service.id}`,
      headers: setup.owner.auth,
      payload: { depositCents: 2_000_000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("DEPOSIT_EXCEEDS_PRICE");
  });

  it("al aprobarse el pago la reserva se confirma", async () => {
    const { booking, customer } = await pendingBooking();
    expect(await payAndNotify(booking.id)).toBe("confirmed");

    const after = await getBooking(booking.id, customer.auth);
    expect(after).toMatchObject({
      status: "CONFIRMED",
      deposit: { status: "PAID", checkoutUrl: null, expiresAt: null },
    });
  });

  it("procesar dos veces la misma notificación no hace nada nuevo", async () => {
    const { booking } = await pendingBooking();
    const paymentId = provider.pay(booking.id, DEPOSIT);

    expect(await processPayment(db, provider, paymentId)).toBe("confirmed");
    expect(await processPayment(db, provider, paymentId)).toBe("already_confirmed");
    expect(await db.payment.count()).toBe(1);
    expect(provider.refunded).not.toContain(paymentId);
  });

  it("si llegan dos notificaciones del mismo pago a la vez, se confirma una sola vez", async () => {
    const { booking } = await pendingBooking();
    const paymentId = provider.pay(booking.id, DEPOSIT);

    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => processPayment(db, provider, paymentId)),
    );
    expect(outcomes.filter((o) => o === "confirmed")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "already_confirmed")).toHaveLength(4);
  });

  it("un segundo pago aprobado de la misma reserva se devuelve", async () => {
    const { booking } = await pendingBooking();
    await payAndNotify(booking.id);

    const second = provider.pay(booking.id, DEPOSIT);
    expect(await processPayment(db, provider, second)).toBe("refunded_duplicate");
    expect(provider.refunded).toEqual([second]);
  });

  it("un pago menor a la seña no confirma la reserva", async () => {
    const { booking, customer } = await pendingBooking();
    expect(await payAndNotify(booking.id, DEPOSIT - 1)).toBe("amount_mismatch");
    expect((await getBooking(booking.id, customer.auth)).status).toBe("PENDING_PAYMENT");
  });

  it("un pago rechazado se registra y la reserva sigue esperando", async () => {
    const { booking, customer } = await pendingBooking();
    const id = provider.pay(booking.id, DEPOSIT, "REJECTED");
    expect(await processPayment(db, provider, id)).toBe("recorded");
    expect((await getBooking(booking.id, customer.auth)).deposit.status).toBe("PENDING");
  });

  it("ignora pagos que no corresponden a ninguna reserva", async () => {
    const id = provider.pay("00000000-0000-0000-0000-000000000000", DEPOSIT);
    expect(await processPayment(db, provider, id)).toBe("ignored");
  });
});

describe("vencimiento de la retención", () => {
  async function expire(bookingId: string) {
    await db.booking.update({ where: { id: bookingId }, data: { expiresAt: new Date(Date.now() - 1000) } });
  }

  it("una retención vencida libera el horario y se muestra como EXPIRED", async () => {
    const setup = await pendingBooking();
    await expire(setup.booking.id);

    expect((await getBooking(setup.booking.id, setup.customer.auth)).status).toBe("EXPIRED");
    const avail = await app.inject({
      url: `/services/${setup.service.id}/availability?date=${nextMonday()}`,
    });
    expect(avail.json().slots).toContain(new Date(localTime(nextMonday(), "10:00")).toISOString());

    const other = await book(setup, await registerUser(app));
    expect(other.statusCode).toBe(201);
  });

  it("si paga tarde y el horario ya es de otro, se le devuelve la seña", async () => {
    const setup = await pendingBooking();
    await expire(setup.booking.id);
    const other = await book(setup, await registerUser(app));
    expect(other.statusCode).toBe(201);

    const paymentId = provider.pay(setup.booking.id, DEPOSIT);
    expect(await processPayment(db, provider, paymentId)).toBe("refunded_slot_lost");
    expect(provider.refunded).toEqual([paymentId]);
    expect(await getBooking(setup.booking.id, setup.customer.auth)).toMatchObject({
      status: "EXPIRED",
      deposit: { status: "REFUNDED" },
    });
  });

  it("si paga tarde pero el horario sigue libre, se confirma igual", async () => {
    const setup = await pendingBooking();
    await expire(setup.booking.id);
    expect(await payAndNotify(setup.booking.id)).toBe("confirmed");
    expect((await getBooking(setup.booking.id, setup.customer.auth)).status).toBe("CONFIRMED");
  });

  it("no se puede cancelar una reserva vencida", async () => {
    const setup = await pendingBooking();
    await expire(setup.booking.id);
    await book(setup, await registerUser(app)); // fuerza la expiración en la base
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${setup.booking.id}/cancel`,
      headers: setup.customer.auth,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("BOOKING_EXPIRED");
  });
});

describe("cancelación y devolución de la seña", () => {
  it("el cliente que cancela con 24 h o más recupera la seña", async () => {
    const { booking, customer } = await pendingBooking();
    const paymentId = provider.pay(booking.id, DEPOSIT);
    await processPayment(db, provider, paymentId);

    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: customer.auth,
    });
    expect(res.json()).toMatchObject({ status: "CANCELLED", deposit: { status: "REFUNDED" } });
    expect(provider.refunded).toEqual([paymentId]);
  });

  it("el cliente que cancela con menos de 24 h pierde la seña", async () => {
    const { booking, customer } = await pendingBooking();
    await payAndNotify(booking.id);
    const row = await db.booking.findUniqueOrThrow({ where: { id: booking.id } });
    const twoHoursBefore = new Date(row.startsAt.getTime() - 2 * 3_600_000);

    await cancelBooking(db, booking.id, { sub: customer.id, role: "CUSTOMER" }, payments, twoHoursBefore);
    expect(provider.refunded).toEqual([]);
    expect((await getBooking(booking.id, customer.auth)).deposit.status).toBe("RETAINED");
  });

  it("si cancela el negocio, la seña se devuelve siempre", async () => {
    const { booking, owner } = await pendingBooking();
    const paymentId = provider.pay(booking.id, DEPOSIT);
    await processPayment(db, provider, paymentId);
    const row = await db.booking.findUniqueOrThrow({ where: { id: booking.id } });
    const oneHourBefore = new Date(row.startsAt.getTime() - 3_600_000);

    await cancelBooking(db, booking.id, { sub: owner.id, role: "OWNER" }, payments, oneHourBefore);
    expect(provider.refunded).toEqual([paymentId]);
  });

  it("la devolución funciona aunque el servidor haya reiniciado (pagos simulados en memoria)", async () => {
    const { booking, customer } = await pendingBooking();
    await payAndNotify(booking.id);
    provider.payments.clear(); // lo que pasa cuando Render duerme y despierta la API

    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: customer.auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().deposit.status).toBe("REFUNDED");
  });

  it("cancelar antes de pagar libera el horario, y un pago posterior se devuelve", async () => {
    const setup = await pendingBooking();
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${setup.booking.id}/cancel`,
      headers: setup.customer.auth,
    });
    expect(res.json()).toMatchObject({ status: "CANCELLED", deposit: { status: "UNPAID" } });
    expect((await book(setup, await registerUser(app))).statusCode).toBe(201);

    expect(await payAndNotify(setup.booking.id)).toBe("refunded_cancelled");
  });
});

describe("checkout simulado", () => {
  it("muestra la página de pago en modo demo", async () => {
    const { booking } = await pendingBooking();
    const res = await app.inject({ url: `/pagos/simulado/${booking.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("Modo demo");
    expect(res.body).toContain("3.000");
  });

  it("aprobar confirma la reserva y vuelve al frontend", async () => {
    const { booking, customer } = await pendingBooking();
    const res = await app.inject({
      method: "POST",
      url: `/pagos/simulado/${booking.id}`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "resultado=aprobado",
    });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe(`${WEB_URL}/mis-reservas?reserva=${booking.id}&pago=ok`);
    expect((await getBooking(booking.id, customer.auth)).status).toBe("CONFIRMED");
  });

  it("rechazar deja la reserva pendiente y vuelve con error", async () => {
    const { booking, customer } = await pendingBooking();
    const res = await app.inject({
      method: "POST",
      url: `/pagos/simulado/${booking.id}`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "resultado=rechazado",
    });
    expect(res.headers.location).toContain("pago=error");
    expect((await getBooking(booking.id, customer.auth)).status).toBe("PENDING_PAYMENT");
  });

  it("el webhook de Mercado Pago no existe con el proveedor simulado", async () => {
    const res = await app.inject({ method: "POST", url: "/webhooks/mercadopago?type=payment&data.id=1" });
    expect(res.statusCode).toBe(404);
  });
});

describe("GET /bookings/:id", () => {
  it("solo lo ven el cliente, el dueño del negocio y un admin", async () => {
    const { booking, owner } = await pendingBooking();
    const stranger = await registerUser(app);
    expect((await app.inject({ url: `/bookings/${booking.id}`, headers: stranger.auth })).statusCode).toBe(
      403,
    );
    expect((await app.inject({ url: `/bookings/${booking.id}`, headers: owner.auth })).statusCode).toBe(200);
  });
});

// --- Proveedores que fallan o reciben webhooks -------------------------------------------

class FailingProvider extends SimulatedProvider {
  override async createCheckout(): Promise<{ checkoutUrl: string }> {
    throw new Error("Mercado Pago no responde");
  }
}

describe("si el proveedor de pagos falla", () => {
  it("responde 502 y no deja el horario retenido", async () => {
    const failing = await createTestContext(new FailingProvider(API_URL));
    try {
      const setup = await setupWithDeposit();
      const res = await failing.app.inject({
        method: "POST",
        url: "/bookings",
        headers: (await registerUser(app)).auth,
        payload: { serviceId: setup.service.id, startsAt: localTime(nextMonday(), "10:00") },
      });
      expect(res.statusCode).toBe(502);
      expect(res.json().error.code).toBe("PAYMENT_PROVIDER_ERROR");
      expect((await book(setup, await registerUser(app))).statusCode).toBe(201);
    } finally {
      await failing.app.close();
      await failing.db.$disconnect();
    }
  });
});

const SECRET = "secreto-de-prueba";

/** Mercado Pago con la API reemplazada por pagos en memoria; la firma se valida de verdad. */
class FakeMercadoPago extends MercadoPagoProvider {
  readonly stored = new Map<string, ProviderPayment>();
  constructor() {
    super({ accessToken: "TEST-token", webhookSecret: SECRET, publicApiUrl: API_URL, webUrl: WEB_URL });
  }
  override async createCheckout(req: CheckoutRequest) {
    return { checkoutUrl: `https://mercadopago.test/checkout/${req.bookingId}` };
  }
  override async getPayment(id: string) {
    return this.stored.get(id)!;
  }
  override async refund() {}
}

function sign(dataId: string, requestId: string, ts = Math.floor(Date.now() / 1000), secret = SECRET) {
  const hash = createHmac("sha256", secret)
    .update(`id:${dataId};request-id:${requestId};ts:${ts};`)
    .digest("hex");
  return { "x-signature": `ts=${ts},v1=${hash}`, "x-request-id": requestId };
}

describe("webhook de Mercado Pago", () => {
  it("valida la firma y procesa solo notificaciones de pago auténticas", async () => {
    const mp = new FakeMercadoPago();
    const real = await createTestContext(mp);
    try {
      const setup = await setupWithDeposit();
      const customer = await registerUser(app);
      const created = await real.app.inject({
        method: "POST",
        url: "/bookings",
        headers: customer.auth,
        payload: { serviceId: setup.service.id, startsAt: localTime(nextMonday(), "10:00") },
      });
      const bookingId = created.json().id;
      mp.stored.set("123456", { id: "123456", status: "APPROVED", bookingId, amountCents: DEPOSIT });

      const url = "/webhooks/mercadopago?data.id=123456&type=payment";
      const body = { action: "payment.updated", type: "payment", data: { id: "123456" } };
      const post = (headers: Record<string, string>) =>
        real.app.inject({ method: "POST", url, headers, payload: body });

      // Sin firma, con firma de otro secreto, o firmada para otro pago: rechazada.
      expect((await post({})).statusCode).toBe(401);
      expect((await post(sign("123456", "req-1", undefined, "otro-secreto"))).statusCode).toBe(401);
      expect((await post(sign("999", "req-1"))).statusCode).toBe(401);
      // Una notificación auténtica pero capturada hace una hora (replay): rechazada.
      expect((await post(sign("123456", "req-1", Math.floor(Date.now() / 1000) - 3600))).statusCode).toBe(
        401,
      );
      expect((await getBooking(bookingId, customer.auth)).status).toBe("PENDING_PAYMENT");

      const ok = await post(sign("123456", "req-2"));
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ received: true, outcome: "confirmed" });
      expect((await getBooking(bookingId, customer.auth)).status).toBe("CONFIRMED");

      // Mercado Pago reintenta: la misma notificación otra vez no cambia nada.
      expect((await post(sign("123456", "req-3"))).json().outcome).toBe("already_confirmed");

      // Otros tipos de notificación se reconocen sin procesarlos.
      const other = await real.app.inject({
        method: "POST",
        url: "/webhooks/mercadopago?data.id=55&type=merchant_order",
        headers: sign("55", "req-4"),
        payload: { type: "merchant_order", data: { id: "55" } },
      });
      expect(other.json()).toEqual({ received: true });
    } finally {
      await real.app.close();
      await real.db.$disconnect();
    }
  });
});
