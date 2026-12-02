import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestContext, localTime, nextMonday, registerUser, resetDb, setupBusiness } from "./helpers.js";

const { app, db } = await createTestContext();

beforeEach(() => resetDb(db));
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe("negocios", () => {
  it("lista negocios públicamente y el dueño ve solo los suyos", async () => {
    const a = await setupBusiness(app);
    await setupBusiness(app);

    const list = await app.inject({ url: "/businesses" });
    expect(list.json().businesses).toHaveLength(2);

    const mine = await app.inject({ url: "/me/businesses", headers: a.owner.auth });
    expect(mine.statusCode).toBe(200);
    const businesses = mine.json().businesses;
    expect(businesses).toHaveLength(1);
    expect(businesses[0]).toMatchObject({ id: a.business.id });
    expect(businesses[0].services).toHaveLength(1);
    expect(businesses[0].rules).toHaveLength(5);
  });

  it("desactivar un servicio lo saca de la vista pública y bloquea nuevas reservas", async () => {
    const { owner, business, service } = await setupBusiness(app);
    const customer = await registerUser(app);

    const patch = await app.inject({
      method: "PATCH",
      url: `/businesses/${business.id}/services/${service.id}`,
      headers: owner.auth,
      payload: { active: false, priceCents: 1_500_000 },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json()).toMatchObject({ active: false, priceCents: 1_500_000 });

    const pub = await app.inject({ url: `/businesses/${business.slug}` });
    expect(pub.json().services).toHaveLength(0);

    const mine = await app.inject({ url: "/me/businesses", headers: owner.auth });
    expect(mine.json().businesses[0].services[0].active).toBe(false);

    const book = await app.inject({
      method: "POST",
      url: "/bookings",
      headers: customer.auth,
      payload: { serviceId: service.id, startsAt: localTime(nextMonday(), "10:00") },
    });
    expect(book.statusCode).toBe(404);
  });

  it("no permite editar servicios de otro negocio", async () => {
    const a = await setupBusiness(app);
    const b = await setupBusiness(app);
    const res = await app.inject({
      method: "PATCH",
      url: `/businesses/${a.business.id}/services/${b.service.id}`,
      headers: a.owner.auth,
      payload: { active: false },
    });
    expect(res.statusCode).toBe(404);
  });

  it("los listados de reservas incluyen servicio, negocio y cliente", async () => {
    const { owner, business, service } = await setupBusiness(app);
    const customer = await registerUser(app);
    await app.inject({
      method: "POST",
      url: "/bookings",
      headers: customer.auth,
      payload: { serviceId: service.id, startsAt: localTime(nextMonday(), "10:00") },
    });

    const mine = await app.inject({ url: "/me/bookings", headers: customer.auth });
    expect(mine.json().bookings[0]).toMatchObject({
      service: { name: "Corte", durationMin: 30 },
      business: { name: "Barbería Test" },
    });
    expect(mine.json().bookings[0]).not.toHaveProperty("customer");

    const agenda = await app.inject({ url: `/businesses/${business.id}/bookings`, headers: owner.auth });
    expect(agenda.json().bookings[0]).toMatchObject({
      service: { name: "Corte" },
      customer: { email: customer.email },
    });
  });
});
