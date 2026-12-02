import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { cancelBooking, createBooking, getAvailability } from "./service.js";
import { bookingDto, businessSelect, serviceSelect, toBookingDto } from "./dto.js";

export const bookingRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/services/:serviceId/availability",
    {
      schema: {
        tags: ["bookings"],
        summary: "Horarios libres de un servicio para un día (público)",
        params: z.object({ serviceId: z.uuid() }),
        querystring: z.object({ date: z.iso.date() }),
        response: { 200: z.object({ date: z.string(), slots: z.array(z.string()) }) },
      },
    },
    async (req) => {
      const slots = await getAvailability(app.db, req.params.serviceId, req.query.date);
      return { date: req.query.date, slots: slots.map((s) => s.toISOString()) };
    },
  );

  app.post(
    "/bookings",
    {
      onRequest: [app.authenticate],
      schema: {
        tags: ["bookings"],
        summary: "Reservar un turno",
        description:
          "Enviá un header `Idempotency-Key` (UUID) para poder reintentar sin crear reservas duplicadas. " +
          "Si el horario ya está ocupado responde 409 SLOT_TAKEN.",
        security: [{ bearerAuth: [] }],
        headers: z.object({ "idempotency-key": z.string().min(8).max(100).optional() }),
        body: z.object({
          serviceId: z.uuid(),
          startsAt: z.iso.datetime({ offset: true }),
        }),
        response: { 200: bookingDto, 201: bookingDto },
      },
    },
    async (req, reply) => {
      const { booking, replayed } = await createBooking(app.db, {
        customerId: req.user.sub,
        serviceId: req.body.serviceId,
        startsAt: new Date(req.body.startsAt),
        idempotencyKey: req.headers["idempotency-key"],
      });
      if (replayed) reply.header("Idempotent-Replayed", "true");
      return reply.code(replayed ? 200 : 201).send(toBookingDto(booking));
    },
  );

  app.get(
    "/me/bookings",
    {
      onRequest: [app.authenticate],
      schema: {
        tags: ["bookings"],
        summary: "Mis reservas",
        security: [{ bearerAuth: [] }],
        response: { 200: z.object({ bookings: z.array(bookingDto) }) },
      },
    },
    async (req) => {
      const bookings = await app.db.booking.findMany({
        where: { customerId: req.user.sub },
        include: { service: serviceSelect, business: businessSelect },
        orderBy: { startsAt: "desc" },
        take: 100,
      });
      return { bookings: bookings.map(toBookingDto) };
    },
  );

  app.post(
    "/bookings/:id/cancel",
    {
      onRequest: [app.authenticate],
      schema: {
        tags: ["bookings"],
        summary: "Cancelar una reserva (cliente, dueño del negocio o admin)",
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.uuid() }),
        response: { 200: bookingDto },
      },
    },
    async (req) => toBookingDto(await cancelBooking(app.db, req.params.id, req.user)),
  );
};
