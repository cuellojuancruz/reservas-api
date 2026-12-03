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
import type { PaymentProvider } from "../payments/provider.js";
import { expirePendingBookings, refund } from "../payments/service.js";
import { computeSlots, dayBoundsUtc, localDateOf } from "./availability.js";

export interface PaymentsDeps {
  provider: PaymentProvider;
  /** Minutos que se retiene el horario mientras se paga la seña. */
  holdMinutes: number;
  /** Para loguear errores del proveedor que no llegan al cliente. */
  onError?: (err: unknown) => void;
}

export interface CreateBookingInput {
  customerId: string;
  serviceId: string;
  startsAt: Date;
  idempotencyKey?: string;
  now?: Date;
}

/** Con cuánta anticipación el cliente puede cancelar y recuperar la seña. */
export const FREE_CANCELLATION_HOURS = 24;

type BookingRow = Awaited<ReturnType<Db["booking"]["findUniqueOrThrow"]>>;

/**
 * Crea una reserva.
 *
 * La garantía contra doble reserva NO está en este código sino en Postgres:
 * una restricción EXCLUDE con rangos de tiempo rechaza cualquier reserva
 * confirmada o pendiente de pago que se superponga con otra del mismo negocio,
 * aunque lleguen dos requests en el mismo milisegundo. Acá solo traducimos ese
 * error a 409.
 *
 * Si el servicio pide seña, la reserva nace PENDING_PAYMENT: retiene el horario
 * durante `holdMinutes` y devuelve la URL del checkout para pagarla.
 */
export async function createBooking(db: Db, input: CreateBookingInput, payments: PaymentsDeps) {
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
  const deposit = service.depositCents;

  let booking: BookingRow;
  try {
    booking = await db.$transaction(async (tx) => {
      // Inserciones simultáneas que chocan en una restricción EXCLUDE pueden esperarse entre
      // sí en ciclo: Postgres lo resuelve abortando una por segundo (deadlock_timeout), con
      // 20 requests eso son 20 segundos y errores 500. Un lock por negocio las pone en fila:
      // cada una ve la anterior ya confirmada y falla al instante con 23P01. La garantía
      // sigue siendo la restricción; el lock solo evita la espera.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${service.businessId}))`;

      // Una retención vencida sigue figurando PENDING_PAYMENT hasta que algo la expire. Se
      // expiran las que pisan este horario para que la restricción no las cuente.
      await expirePendingBookings(tx, now, {
        businessId: service.businessId,
        startsAt: input.startsAt,
        endsAt,
      });

      return tx.booking.create({
        data: {
          businessId: service.businessId,
          serviceId: service.id,
          customerId: input.customerId,
          startsAt: input.startsAt,
          endsAt,
          idempotencyKey: input.idempotencyKey ?? null,
          ...(deposit
            ? {
                status: "PENDING_PAYMENT",
                depositCents: deposit,
                expiresAt: new Date(now.getTime() + payments.holdMinutes * 60_000),
              }
            : { status: "CONFIRMED" }),
        },
      });
    });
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

  if (!deposit) return { booking, replayed: false };

  // El checkout se crea después de reservar: así nadie paga por un horario que no consiguió.
  try {
    const customer = await db.user.findUniqueOrThrow({ where: { id: input.customerId } });
    const { checkoutUrl } = await payments.provider.createCheckout({
      bookingId: booking.id,
      title: `Seña: ${service.name} en ${service.business.name}`,
      amountCents: deposit,
      expiresAt: booking.expiresAt!,
      payerEmail: customer.email,
    });
    booking = await db.booking.update({ where: { id: booking.id }, data: { checkoutUrl } });
    return { booking, replayed: false };
  } catch (err) {
    // Sin checkout no hay forma de pagar: se libera el horario en vez de retenerlo 15 minutos.
    await db.booking.update({ where: { id: booking.id }, data: { status: "CANCELLED", cancelledAt: now } });
    payments.onError?.(err);
    throw new AppError(
      502,
      "PAYMENT_PROVIDER_ERROR",
      "No se pudo iniciar el pago de la seña. Probá de nuevo.",
    );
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

/**
 * Cancela una reserva confirmada o pendiente de pago.
 *
 * Política de la seña: si cancela el negocio, se devuelve siempre. Si cancela el cliente,
 * se devuelve solo con al menos 24 h de anticipación; si no, el negocio la retiene.
 */
export async function cancelBooking(
  db: Db,
  bookingId: string,
  user: AuthUser,
  payments: PaymentsDeps,
  now = new Date(),
) {
  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    include: { business: { select: { ownerId: true } } },
  });
  if (!booking) throw notFound("Reserva");

  const isCustomer = booking.customerId === user.sub;
  const isBusiness = user.role === "ADMIN" || booking.business.ownerId === user.sub;
  if (!isCustomer && !isBusiness) throw forbidden();

  if (booking.status === "CANCELLED") throw conflict("ALREADY_CANCELLED", "La reserva ya estaba cancelada");
  if (booking.status === "EXPIRED")
    throw conflict("BOOKING_EXPIRED", "La reserva venció sin pagarse la seña");
  if (booking.startsAt <= now) throw badRequest("BOOKING_STARTED", "No se puede cancelar un turno pasado");

  // updateMany con condición de estado: si dos cancelaciones compiten, solo una aplica.
  const { count } = await db.booking.updateMany({
    where: { id: bookingId, status: { in: ["CONFIRMED", "PENDING_PAYMENT"] } },
    data: { status: "CANCELLED", cancelledAt: now },
  });
  if (count === 0) throw conflict("ALREADY_CANCELLED", "La reserva ya estaba cancelada");

  const paid = await db.payment.findFirst({
    where: { bookingId, status: "APPROVED" },
    orderBy: { createdAt: "asc" },
  });
  if (paid) {
    const hoursBefore = (booking.startsAt.getTime() - now.getTime()) / 3_600_000;
    if (isBusiness || hoursBefore >= FREE_CANCELLATION_HOURS) {
      await refund(db, payments.provider, paid.providerPaymentId);
    }
  }

  return db.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { payments: true } });
}

/** Horarios que ocupan la agenda: confirmados y retenciones de seña todavía vigentes. */
export function blockingWhere(now: Date) {
  return {
    OR: [{ status: "CONFIRMED" as const }, { status: "PENDING_PAYMENT" as const, expiresAt: { gt: now } }],
  };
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
      ...blockingWhere(now),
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
