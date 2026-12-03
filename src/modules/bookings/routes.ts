import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { forbidden, notFound } from "../../lib/errors.js";
import { cancelBooking, createBooking, getAvailability } from "./service.js";
import { bookingDto, businessSelect, paymentsSelect, serviceSelect, toBookingDto } from "./dto.js";

export const bookingRoutes: FastifyPluginAsyncZod = async (app) => {
  const payments = {
    ...app.payments,
    onError: (err: unknown) => app.log.error({ err }, "Error del proveedor de pagos"),
  };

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
          "Si el horario ya está ocupado responde 409 SLOT_TAKEN.\n\n" +
          "Si el servicio pide seña, la reserva queda `PENDING_PAYMENT`: el horario se retiene unos minutos " +
          "y `deposit.checkoutUrl` lleva al checkout para pagarla. Cuando el pago se aprueba pasa a `CONFIRMED`; " +
          "si no se paga a tiempo, a `EXPIRED`.",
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
      const { booking, replayed } = await createBooking(
        app.db,
        {
          customerId: req.user.sub,
          serviceId: req.body.serviceId,
          startsAt: new Date(req.body.startsAt),
          idempotencyKey: req.headers["idempotency-key"],
        },
        payments,
      );
      if (replayed) reply.header("Idempotent-Replayed", "true");
      const full = await app.db.booking.findUniqueOrThrow({
        where: { id: booking.id },
        include: { payments: paymentsSelect },
      });
      return reply.code(replayed ? 200 : 201).send(toBookingDto(full));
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
        include: { service: serviceSelect, business: businessSelect, payments: paymentsSelect },
        orderBy: { startsAt: "desc" },
        take: 100,
      });
      return { bookings: bookings.map((b) => toBookingDto(b)) };
    },
  );

  app.get(
    "/bookings/:id",
    {
      onRequest: [app.authenticate],
      schema: {
        tags: ["bookings"],
        summary: "Ver una reserva (cliente, dueño del negocio o admin)",
        description: "Útil para consultar si ya se acreditó la seña después de volver del checkout.",
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.uuid() }),
        response: { 200: bookingDto },
      },
    },
    async (req) => {
      const booking = await app.db.booking.findUnique({
        where: { id: req.params.id },
        include: {
          service: serviceSelect,
          business: { select: { ...businessSelect.select, ownerId: true } },
          payments: paymentsSelect,
        },
      });
      if (!booking) throw notFound("Reserva");
      const allowed =
        booking.customerId === req.user.sub ||
        booking.business.ownerId === req.user.sub ||
        req.user.role === "ADMIN";
      if (!allowed) throw forbidden();
      return toBookingDto(booking);
    },
  );

  app.post(
    "/bookings/:id/cancel",
    {
      onRequest: [app.authenticate],
      schema: {
        tags: ["bookings"],
        summary: "Cancelar una reserva (cliente, dueño del negocio o admin)",
        description:
          "Si la seña estaba pagada: se devuelve siempre que cancela el negocio, y cuando cancela el cliente " +
          "con al menos 24 h de anticipación. Si el cliente cancela con menos, el negocio la retiene.",
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.uuid() }),
        response: { 200: bookingDto },
      },
    },
    async (req) => toBookingDto(await cancelBooking(app.db, req.params.id, req.user, payments)),
  );
};
