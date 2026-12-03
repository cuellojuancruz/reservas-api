import bcrypt from "bcryptjs";
import { createPrisma } from "../db.js";

const db = createPrisma();

const passwordHash = await bcrypt.hash("password123", 10);

const owner = await db.user.upsert({
  where: { email: "duenio@demo.com" },
  update: {},
  create: { email: "duenio@demo.com", name: "Dueña Demo", role: "OWNER", passwordHash },
});

await db.user.upsert({
  where: { email: "cliente@demo.com" },
  update: {},
  create: { email: "cliente@demo.com", name: "Cliente Demo", role: "CUSTOMER", passwordHash },
});

const business = await db.business.upsert({
  where: { slug: "barberia-centro" },
  update: {},
  create: { name: "Barbería Centro", slug: "barberia-centro", ownerId: owner.id },
});

if ((await db.service.count({ where: { businessId: business.id } })) === 0) {
  await db.service.createMany({
    data: [
      { businessId: business.id, name: "Corte", durationMin: 30, priceCents: 1_200_000 },
      { businessId: business.id, name: "Corte + barba", durationMin: 45, priceCents: 1_800_000 },
    ],
  });
}

// "Corte + barba" pide seña, para que la demo muestre el flujo de pago.
await db.service.updateMany({
  where: { businessId: business.id, name: "Corte + barba", depositCents: null },
  data: { depositCents: 500_000 },
});

// Lunes a viernes 9-13 y 15-19, sábados 9-13.
await db.availabilityRule.deleteMany({ where: { businessId: business.id } });
const weekdays = [1, 2, 3, 4, 5];
await db.availabilityRule.createMany({
  data: [
    ...weekdays.flatMap((weekday) => [
      { businessId: business.id, weekday, startMinute: 9 * 60, endMinute: 13 * 60 },
      { businessId: business.id, weekday, startMinute: 15 * 60, endMinute: 19 * 60 },
    ]),
    { businessId: business.id, weekday: 6, startMinute: 9 * 60, endMinute: 13 * 60 },
  ],
});

console.log("Seed listo: duenio@demo.com / cliente@demo.com (password123), negocio barberia-centro");
await db.$disconnect();
