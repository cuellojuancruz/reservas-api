import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { Db } from "../../db.js";
import type { AuthUser } from "../../plugins/auth.js";
import { badRequest, conflict, forbidden, notFound, prismaCode } from "../../lib/errors.js";
import { bookingDto, customerSelect, paymentsSelect, serviceSelect, toBookingDto } from "../bookings/dto.js";

const isValidTimezone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const serviceDto = z.object({
  id: z.string(),
  name: z.string(),
  durationMin: z.number(),
  priceCents: z.number(),
  /** Seña a pagar al reservar; null = se reserva sin pagar. */
  depositCents: z.number().nullable(),
  active: z.boolean(),
});

const depositSchema = z.number().int().min(1).nullable();

function assertDepositWithinPrice(depositCents: number | null | undefined, priceCents: number) {
  if (depositCents != null && depositCents > priceCents) {
    throw badRequest("DEPOSIT_EXCEEDS_PRICE", "La seña no puede ser mayor que el precio del servicio");
  }
}

const ruleSchema = z
  .object({
    weekday: z.number().int().min(0).max(6),
    startMinute: z.number().int().min(0).max(1440),
    endMinute: z.number().int().min(0).max(1440),
  })
  .refine((r) => r.startMinute < r.endMinute, "startMinute debe ser menor que endMinute");

const businessDto = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  timezone: z.string(),
});

const ruleDto = z.object({ weekday: z.number(), startMinute: z.number(), endMinute: z.number() });

const idParams = z.object({ id: z.uuid() });

export async function assertOwner(db: Db, businessId: string, user: AuthUser) {
  const business = await db.business.findUnique({ where: { id: businessId }, select: { ownerId: true } });
  if (!business) throw notFound("Negocio");
  if (user.role !== "ADMIN" && business.ownerId !== user.sub) throw forbidden();
}

export const businessRoutes: FastifyPluginAsyncZod = async (app) => {
  const ownerOnly = app.requireRole("OWNER", "ADMIN");

  app.post(
    "/businesses",
    {
      onRequest: [ownerOnly],
      schema: {
        tags: ["businesses"],
        summary: "Crear un negocio",
        security: [{ bearerAuth: [] }],
        body: z.object({
          name: z.string().min(1).max(100),
          slug: z
            .string()
            .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Solo minúsculas, números y guiones")
            .max(60),
          timezone: z.string().refine(isValidTimezone, "Zona horaria IANA inválida").optional(),
        }),
        response: { 201: businessDto },
      },
    },
    async (req, reply) => {
      try {
        const business = await app.db.business.create({ data: { ...req.body, ownerId: req.user.sub } });
        return reply.code(201).send(business);
      } catch (err) {
        if (prismaCode(err) === "P2002") throw conflict("SLUG_TAKEN", "Ese slug ya está en uso");
        throw err;
      }
    },
  );

  app.get(
    "/businesses",
    {
      schema: {
        tags: ["businesses"],
        summary: "Listar negocios (público)",
        response: { 200: z.object({ businesses: z.array(businessDto) }) },
      },
    },
    async () => ({
      businesses: await app.db.business.findMany({ orderBy: { name: "asc" }, take: 100 }),
    }),
  );

  app.get(
    "/me/businesses",
    {
      onRequest: [ownerOnly],
      schema: {
        tags: ["businesses"],
        summary: "Mis negocios, con todos sus servicios (incluidos los inactivos) y horarios",
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            businesses: z.array(
              businessDto.extend({ services: z.array(serviceDto), rules: z.array(ruleDto) }),
            ),
          }),
        },
      },
    },
    async (req) => ({
      businesses: await app.db.business.findMany({
        where: { ownerId: req.user.sub },
        include: {
          services: { orderBy: { name: "asc" } },
          rules: { orderBy: [{ weekday: "asc" }, { startMinute: "asc" }] },
        },
        orderBy: { createdAt: "asc" },
      }),
    }),
  );

  app.get(
    "/businesses/:slug",
    {
      schema: {
        tags: ["businesses"],
        summary: "Ver un negocio con sus servicios y horarios (público)",
        params: z.object({ slug: z.string() }),
        response: {
          200: businessDto.extend({
            services: z.array(serviceDto),
            rules: z.array(ruleDto),
          }),
        },
      },
    },
    async (req) => {
      const business = await app.db.business.findUnique({
        where: { slug: req.params.slug },
        include: {
          services: { where: { active: true }, orderBy: { name: "asc" } },
          rules: { orderBy: [{ weekday: "asc" }, { startMinute: "asc" }] },
        },
      });
      if (!business) throw notFound("Negocio");
      return business;
    },
  );

  app.post(
    "/businesses/:id/services",
    {
      onRequest: [ownerOnly],
      schema: {
        tags: ["businesses"],
        summary: "Agregar un servicio al negocio",
        security: [{ bearerAuth: [] }],
        params: idParams,
        body: z.object({
          name: z.string().min(1).max(100),
          durationMin: z.number().int().min(5).max(480),
          priceCents: z.number().int().min(0),
          depositCents: depositSchema.optional(),
        }),
        response: { 201: serviceDto },
      },
    },
    async (req, reply) => {
      await assertOwner(app.db, req.params.id, req.user);
      assertDepositWithinPrice(req.body.depositCents, req.body.priceCents);
      const service = await app.db.service.create({ data: { ...req.body, businessId: req.params.id } });
      return reply.code(201).send(service);
    },
  );

  app.patch(
    "/businesses/:id/services/:serviceId",
    {
      onRequest: [ownerOnly],
      schema: {
        tags: ["businesses"],
        summary: "Editar o desactivar un servicio",
        description: "Desactivar (`active: false`) lo oculta para nuevas reservas sin borrar el historial.",
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.uuid(), serviceId: z.uuid() }),
        body: z
          .object({
            name: z.string().min(1).max(100),
            durationMin: z.number().int().min(5).max(480),
            priceCents: z.number().int().min(0),
            depositCents: depositSchema,
            active: z.boolean(),
          })
          .partial(),
        response: { 200: serviceDto },
      },
    },
    async (req) => {
      await assertOwner(app.db, req.params.id, req.user);
      const current = await app.db.service.findFirst({
        where: { id: req.params.serviceId, businessId: req.params.id },
      });
      if (!current) throw notFound("Servicio");
      assertDepositWithinPrice(
        req.body.depositCents === undefined ? current.depositCents : req.body.depositCents,
        req.body.priceCents ?? current.priceCents,
      );
      // Cambiar la seña afecta solo a las reservas nuevas: cada reserva guarda la suya.
      await app.db.service.update({ where: { id: current.id }, data: req.body });
      return app.db.service.findUniqueOrThrow({ where: { id: req.params.serviceId } });
    },
  );

  app.put(
    "/businesses/:id/availability",
    {
      onRequest: [ownerOnly],
      schema: {
        tags: ["businesses"],
        summary: "Reemplazar los horarios de atención",
        description:
          "weekday: 0 = domingo … 6 = sábado. Minutos desde la medianoche, en hora local del negocio.",
        security: [{ bearerAuth: [] }],
        params: idParams,
        body: z.object({ rules: z.array(ruleSchema).max(50) }),
        response: { 200: z.object({ count: z.number() }) },
      },
    },
    async (req) => {
      await assertOwner(app.db, req.params.id, req.user);
      const { rules } = req.body;

      const byDay = Object.groupBy(rules, (r) => r.weekday);
      for (const dayRules of Object.values(byDay)) {
        const sorted = [...(dayRules ?? [])].sort((a, b) => a.startMinute - b.startMinute);
        for (let i = 1; i < sorted.length; i++) {
          if (sorted[i]!.startMinute < sorted[i - 1]!.endMinute) {
            throw badRequest("OVERLAPPING_RULES", "Hay franjas superpuestas en el mismo día");
          }
        }
      }

      const [, created] = await app.db.$transaction([
        app.db.availabilityRule.deleteMany({ where: { businessId: req.params.id } }),
        app.db.availabilityRule.createMany({
          data: rules.map((r) => ({ ...r, businessId: req.params.id })),
        }),
      ]);
      return { count: created.count };
    },
  );

  app.get(
    "/businesses/:id/bookings",
    {
      onRequest: [ownerOnly],
      schema: {
        tags: ["businesses"],
        summary: "Agenda del negocio",
        security: [{ bearerAuth: [] }],
        params: idParams,
        querystring: z.object({
          from: z.iso.datetime({ offset: true }).optional(),
          to: z.iso.datetime({ offset: true }).optional(),
          status: z.enum(["PENDING_PAYMENT", "CONFIRMED", "CANCELLED", "EXPIRED"]).optional(),
        }),
        response: { 200: z.object({ bookings: z.array(bookingDto) }) },
      },
    },
    async (req) => {
      await assertOwner(app.db, req.params.id, req.user);
      const { from, to, status } = req.query;
      const bookings = await app.db.booking.findMany({
        where: {
          businessId: req.params.id,
          status,
          startsAt: { gte: from ? new Date(from) : undefined, lt: to ? new Date(to) : undefined },
        },
        include: { service: serviceSelect, customer: customerSelect, payments: paymentsSelect },
        orderBy: { startsAt: "asc" },
        take: 500,
      });
      return { bookings: bookings.map((b) => toBookingDto(b)) };
    },
  );
};
