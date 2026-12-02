import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestContext, localTime, nextMonday, registerUser, resetDb, setupBusiness } from "./helpers.js";

const { app, db } = await createTestContext();

beforeEach(() => resetDb(db));
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe("reservas", () => {
  it("reserva un turno libre y deja de ofrecerlo en la disponibilidad", async () => {
    const { service } = await setupBusiness(app);
    const customer = await registerUser(app);
    const date = nextMonday();
    const startsAt = localTime(date, "10:00");

    const res = await app.inject({
      method: "POST",
      url: "/bookings",
      headers: customer.auth,
      payload: { serviceId: service.id, startsAt },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: "CONFIRMED", startsAt: new Date(startsAt).toISOString() });

    const avail = await app.inject({ url: `/services/${service.id}/availability?date=${date}` });
    const slots = avail.json<{ slots: string[] }>().slots;
    expect(slots).not.toContain(new Date(startsAt).toISOString());
    expect(slots).toContain(new Date(localTime(date, "10:30")).toISOString());
  });

  it("con 20 requests simultáneos al mismo horario, exactamente uno gana", async () => {
    const { service } = await setupBusiness(app);
    const customers = await Promise.all(Array.from({ length: 20 }, () => registerUser(app)));
    const startsAt = localTime(nextMonday(), "11:00");

    const results = await Promise.all(
      customers.map((c) =>
        app.inject({
          method: "POST",
          url: "/bookings",
          headers: c.auth,
          payload: { serviceId: service.id, startsAt },
        }),
      ),
    );

    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(19);
    expect(results.find((r) => r.statusCode === 409)!.json().error.code).toBe("SLOT_TAKEN");
    expect(await db.booking.count({ where: { status: "CONFIRMED" } })).toBe(1);
  });

  it("rechaza turnos que se superponen parcialmente", async () => {
    const { service } = await setupBusiness(app);
    const [a, b] = [await registerUser(app), await registerUser(app)];
    const date = nextMonday();

    await app.inject({
      method: "POST",
      url: "/bookings",
      headers: a.auth,
      payload: { serviceId: service.id, startsAt: localTime(date, "09:00") },
    });
    const overlap = await app.inject({
      method: "POST",
      url: "/bookings",
      headers: b.auth,
      payload: { serviceId: service.id, startsAt: localTime(date, "09:15") },
    });
    expect(overlap.statusCode).toBe(409);
  });

  it("rechaza horarios fuera de la agenda o mal alineados", async () => {
    const { service } = await setupBusiness(app);
    const customer = await registerUser(app);
    const date = nextMonday();

    for (const hhmm of ["08:00", "12:45", "10:07"]) {
      const res = await app.inject({
        method: "POST",
        url: "/bookings",
        headers: customer.auth,
        payload: { serviceId: service.id, startsAt: localTime(date, hhmm) },
      });
      expect(res.statusCode, hhmm).toBe(400);
      expect(res.json().error.code).toBe("OUTSIDE_BUSINESS_HOURS");
    }
  });

  it("Idempotency-Key: reintentar devuelve la misma reserva sin duplicar", async () => {
    const { service } = await setupBusiness(app);
    const customer = await registerUser(app);
    const startsAt = localTime(nextMonday(), "12:00");
    const headers = { ...customer.auth, "idempotency-key": "4f1c3a7e-retry-test" };
    const payload = { serviceId: service.id, startsAt };

    const [first, second] = await Promise.all([
      app.inject({ method: "POST", url: "/bookings", headers, payload }),
      app.inject({ method: "POST", url: "/bookings", headers, payload }),
    ]);

    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 201]);
    expect(first.json().id).toBe(second.json().id);
    expect(await db.booking.count()).toBe(1);

    const reused = await app.inject({
      method: "POST",
      url: "/bookings",
      headers,
      payload: { serviceId: service.id, startsAt: localTime(nextMonday(), "12:30") },
    });
    expect(reused.statusCode).toBe(422);
  });

  it("cancelar libera el horario para otra persona", async () => {
    const { service } = await setupBusiness(app);
    const [a, b] = [await registerUser(app), await registerUser(app)];
    const startsAt = localTime(nextMonday(), "09:30");

    const booking = (
      await app.inject({
        method: "POST",
        url: "/bookings",
        headers: a.auth,
        payload: { serviceId: service.id, startsAt },
      })
    ).json<{ id: string }>();

    const forbidden = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: b.auth,
    });
    expect(forbidden.statusCode).toBe(403);

    const cancel = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: a.auth,
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe("CANCELLED");

    const again = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: a.auth,
    });
    expect(again.statusCode).toBe(409);

    const rebook = await app.inject({
      method: "POST",
      url: "/bookings",
      headers: b.auth,
      payload: { serviceId: service.id, startsAt },
    });
    expect(rebook.statusCode).toBe(201);
  });

  it("el dueño ve la agenda de su negocio pero no la de otros", async () => {
    const { owner, business, service } = await setupBusiness(app);
    const other = await setupBusiness(app);
    const customer = await registerUser(app);
    await app.inject({
      method: "POST",
      url: "/bookings",
      headers: customer.auth,
      payload: { serviceId: service.id, startsAt: localTime(nextMonday(), "10:00") },
    });

    const mine = await app.inject({ url: `/businesses/${business.id}/bookings`, headers: owner.auth });
    expect(mine.statusCode).toBe(200);
    expect(mine.json().bookings).toHaveLength(1);

    const theirs = await app.inject({
      url: `/businesses/${other.business.id}/bookings`,
      headers: owner.auth,
    });
    expect(theirs.statusCode).toBe(403);
  });
});
