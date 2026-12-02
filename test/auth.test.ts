import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestContext, registerUser, resetDb } from "./helpers.js";

const { app, db } = await createTestContext();

beforeEach(() => resetDb(db));
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe("auth", () => {
  it("registra, inicia sesión y devuelve el perfil", async () => {
    const user = await registerUser(app);
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: user.email, password: "password123" },
    });
    expect(login.statusCode).toBe(200);

    const me = await app.inject({
      url: "/auth/me",
      headers: { authorization: `Bearer ${login.json().token}` },
    });
    expect(me.json()).toMatchObject({ email: user.email, role: "CUSTOMER" });
    expect(me.json()).not.toHaveProperty("passwordHash");
  });

  it("no permite registrarse como ADMIN", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { email: "x@test.com", password: "password123", name: "X", role: "ADMIN" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("rechaza email duplicado y contraseña incorrecta", async () => {
    const user = await registerUser(app);
    const dup = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { email: user.email, password: "password123", name: "Y" },
    });
    expect(dup.statusCode).toBe(409);

    const bad = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: user.email, password: "incorrecta" },
    });
    expect(bad.statusCode).toBe(401);
  });

  it("un cliente no puede crear negocios", async () => {
    const customer = await registerUser(app);
    const res = await app.inject({
      method: "POST",
      url: "/businesses",
      headers: customer.auth,
      payload: { name: "X", slug: "x" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("rechaza requests sin token", async () => {
    const res = await app.inject({ url: "/me/bookings" });
    expect(res.statusCode).toBe(401);
  });
});
