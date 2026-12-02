import type { Db } from "../../db.js";
import type { AuthUser } from "../../plugins/auth.js";
import {
  AppError,
  PG_EXCLUSION_VIOLATION,
  badRequest,
  conflict,
  findPgCode,
  forbidden,
  notFound,
  prismaCode,
} from "../../lib/errors.js";
import { computeSlots, dayBoundsUtc, localDateOf } from "./availability.js";

export interface CreateBookingInput {
  customerId: string;
  serviceId: string;
  startsAt: Date;
  idempotencyKey?: string;
  now?: Date;
}

type BookingRow = Awaited<ReturnType<Db["booking"]["findUniqueOrThrow"]>>;

export function toBookingDto(b: BookingRow) {
  return {
    id: b.id,
    businessId: b.businessId,
    serviceId: b.serviceId,
    customerId: b.customerId,
    startsAt: b.startsAt.toISOString(),
    endsAt: b.endsAt.toISOString(),
    status: b.status,
    createdAt: b.createdAt.toISOString(),
    cancelledAt: b.cancelledAt?.toISOString() ?? null,
  };
}

/**
 * Crea una reserva.
 *
 * La garantía contra doble reserva NO está en este código sino en Postgres:
 * una restricción EXCLUDE con rangos de tiempo rechaza cualquier reserva
 * confirmada que se superponga con otra del mismo negocio, aunque lleguen
 * dos requests en el mismo milisegundo. Acá solo traducimos ese error a 409.
 */
export async function createBooking(db: Db, input: CreateBookingInput) {
  const now = input.now ?? new Date();

  if (input.idempotencyKey) {
    const existing = await findByIdempotencyKey(db, input.customerId, input.idempotencyKey);
    if (existing) return assertSameRequest(existing, input);
  }

  const service = await db.service.findUnique({
    where: { id: input.serviceId },
    include: { business: { include: { rules: true } } },
  });
  if (!service || !service.active) throw notFound("Servicio");

  const { timezone, rules } = service.business;
  const slots = computeSlots({
    date: localDateOf(input.startsAt, timezone),
    timezone,
    rules,
    durationMin: service.durationMin,
    busy: [], // la ocupación la valida la base de datos
    now,
  });
  if (!slots.some((s) => s.getTime() === input.startsAt.getTime())) {
    throw badRequest("OUTSIDE_BUSINESS_HOURS", "El horario no está dentro de la agenda del negocio");
  }

  const endsAt = new Date(input.startsAt.getTime() + service.durationMin * 60_000);

  try {
    const booking = await db.booking.create({
      data: {
        businessId: service.businessId,
        serviceId: service.id,
        customerId: input.customerId,
        startsAt: input.startsAt,
        endsAt,
        idempotencyKey: input.idempotencyKey ?? null,
      },
    });
    return { booking, replayed: false };
  } catch (err) {
    if (findPgCode(err) === PG_EXCLUSION_VIOLATION) {
      throw conflict("SLOT_TAKEN", "Ese horario ya fue reservado");
    }
    // Dos requests con la misma Idempotency-Key en paralelo: gana una, la otra devuelve la misma reserva.
    if (input.idempotencyKey && prismaCode(err) === "P2002") {
      const existing = await findByIdempotencyKey(db, input.customerId, input.idempotencyKey);
      if (existing) return assertSameRequest(existing, input);
    }
    throw err;
  }
}

function findByIdempotencyKey(db: Db, customerId: string, idempotencyKey: string) {
  return db.booking.findUnique({
    where: { customerId_idempotencyKey: { customerId, idempotencyKey } },
  });
}

function assertSameRequest(existing: BookingRow, input: CreateBookingInput) {
  if (existing.serviceId !== input.serviceId || existing.startsAt.getTime() !== input.startsAt.getTime()) {
    throw new AppError(422, "IDEMPOTENCY_KEY_REUSED", "La Idempotency-Key ya se usó con otros datos");
  }
  return { booking: existing, replayed: true };
}

export async function cancelBooking(db: Db, bookingId: string, user: AuthUser, now = new Date()) {
  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    include: { business: { select: { ownerId: true } } },
  });
  if (!booking) throw notFound("Reserva");

  const allowed =
    user.role === "ADMIN" || booking.customerId === user.sub || booking.business.ownerId === user.sub;
  if (!allowed) throw forbidden();

  if (booking.status === "CANCELLED") throw conflict("ALREADY_CANCELLED", "La reserva ya estaba cancelada");
  if (booking.startsAt <= now) throw badRequest("BOOKING_STARTED", "No se puede cancelar un turno pasado");

  // updateMany con condición de estado: si dos cancelaciones compiten, solo una aplica.
  const { count } = await db.booking.updateMany({
    where: { id: bookingId, status: "CONFIRMED" },
    data: { status: "CANCELLED", cancelledAt: now },
  });
  if (count === 0) throw conflict("ALREADY_CANCELLED", "La reserva ya estaba cancelada");

  return db.booking.findUniqueOrThrow({ where: { id: bookingId } });
}

export async function getAvailability(db: Db, serviceId: string, date: string, now = new Date()) {
  const service = await db.service.findUnique({
    where: { id: serviceId },
    include: { business: { include: { rules: true } } },
  });
  if (!service || !service.active) throw notFound("Servicio");

  const { timezone, rules } = service.business;
  const bounds = dayBoundsUtc(date, timezone);
  const busy = await db.booking.findMany({
    where: {
      businessId: service.businessId,
      status: "CONFIRMED",
      startsAt: { lt: bounds.end },
      endsAt: { gt: bounds.start },
    },
    select: { startsAt: true, endsAt: true },
  });

  return computeSlots({
    date,
    timezone,
    rules,
    durationMin: service.durationMin,
    busy: busy.map((b) => ({ start: b.startsAt, end: b.endsAt })),
    now,
  });
}
