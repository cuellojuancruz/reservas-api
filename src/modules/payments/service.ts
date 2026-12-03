import type { Db } from "../../db.js";
import { PG_EXCLUSION_VIOLATION, findPgCode } from "../../lib/errors.js";
import type { PaymentProvider } from "./provider.js";

export type PaymentOutcome =
  | "ignored" // no corresponde a ninguna reserva nuestra
  | "recorded" // pendiente o rechazado: se registra y nada más
  | "confirmed" // seña pagada: la reserva queda confirmada
  | "already_confirmed" // la misma notificación otra vez (Mercado Pago reintenta)
  | "refunded_slot_lost" // pagó tarde y el horario ya era de otro
  | "refunded_cancelled" // pagó una reserva que ya estaba cancelada
  | "refunded_duplicate" // segundo pago aprobado de la misma reserva
  | "amount_mismatch"; // pagó menos que la seña

interface Logger {
  warn(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
}

/**
 * Procesa una notificación de pago. Es el corazón de la integración y tiene que ser:
 *
 * - **Desconfiada**: solo recibe el id; el estado y el monto se consultan al proveedor.
 * - **Idempotente**: Mercado Pago reintenta las notificaciones y puede mandar varias por el
 *   mismo pago. Procesar dos veces lo mismo no confirma, cobra ni devuelve dos veces.
 * - **Correcta ante carreras**: el pago puede aprobarse después de que venció la retención
 *   y otra persona tomó el horario. La restricción EXCLUDE de Postgres decide quién gana;
 *   si perdimos, la seña se devuelve.
 */
export async function processPayment(
  db: Db,
  provider: PaymentProvider,
  providerPaymentId: string,
  log?: Logger,
): Promise<PaymentOutcome> {
  const payment = await provider.getPayment(providerPaymentId);
  if (!payment.bookingId) return "ignored";

  const booking = await db.booking.findUnique({ where: { id: payment.bookingId } });
  if (!booking) return "ignored";

  const key = { provider_providerPaymentId: { provider: provider.name, providerPaymentId: payment.id } };
  const previous = await db.payment.findUnique({ where: key });
  await db.payment.upsert({
    where: key,
    create: {
      bookingId: booking.id,
      provider: provider.name,
      providerPaymentId: payment.id,
      status: payment.status,
      amountCents: payment.amountCents,
    },
    // Un pago ya devuelto por nosotros no vuelve a "aprobado" si llega una notificación vieja.
    update: previous?.status === "REFUNDED" ? {} : { status: payment.status },
  });

  if (payment.status !== "APPROVED" || previous?.status === "REFUNDED") return "recorded";

  if (payment.amountCents < (booking.depositCents ?? 0)) {
    log?.warn({ bookingId: booking.id, paymentId: payment.id }, "Pago menor a la seña: no se confirma");
    return "amount_mismatch";
  }

  if (booking.status === "CANCELLED") {
    await refund(db, provider, payment.id);
    return "refunded_cancelled";
  }

  if (booking.status === "CONFIRMED") {
    const approved = await db.payment.findMany({
      where: { bookingId: booking.id, status: "APPROVED" },
      orderBy: { createdAt: "asc" },
    });
    // El primer pago aprobado es el que vale; cualquier otro es un pago duplicado.
    if (approved[0] && approved[0].providerPaymentId !== payment.id) {
      await refund(db, provider, payment.id);
      return "refunded_duplicate";
    }
    return "already_confirmed";
  }

  // PENDING_PAYMENT o EXPIRED: se intenta confirmar. Si la reserva había vencido y otro
  // tomó el horario, la restricción EXCLUDE rechaza el cambio de estado.
  try {
    const { count } = await db.booking.updateMany({
      where: { id: booking.id, status: { in: ["PENDING_PAYMENT", "EXPIRED"] } },
      data: { status: "CONFIRMED", expiresAt: null },
    });
    if (count === 0) {
      // Otro proceso cambió la reserva en el medio (una notificación en paralelo, una
      // cancelación): se vuelve a evaluar con el estado nuevo.
      return processPayment(db, provider, providerPaymentId, log);
    }
    log?.info({ bookingId: booking.id, paymentId: payment.id }, "Seña pagada: reserva confirmada");
    return "confirmed";
  } catch (err) {
    if (findPgCode(err) !== PG_EXCLUSION_VIOLATION) throw err;
    await refund(db, provider, payment.id);
    log?.warn(
      { bookingId: booking.id, paymentId: payment.id },
      "Pago tardío: el horario ya estaba tomado, se devolvió la seña",
    );
    return "refunded_slot_lost";
  }
}

/** Devuelve un pago y lo registra. Seguro de reintentar: el proveedor usa clave de idempotencia. */
export async function refund(db: Db, provider: PaymentProvider, providerPaymentId: string) {
  await provider.refund(providerPaymentId);
  await db.payment.update({
    where: { provider_providerPaymentId: { provider: provider.name, providerPaymentId } },
    data: { status: "REFUNDED", refundedAt: new Date() },
  });
}

/**
 * Libera los horarios retenidos cuya seña no se pagó a tiempo. Se llama antes de crear una
 * reserva (para el negocio y rango afectados) y periódicamente desde el servidor.
 */
export async function expirePendingBookings(
  db: Pick<Db, "booking">,
  now = new Date(),
  scope?: { businessId: string; startsAt: Date; endsAt: Date },
) {
  const { count } = await db.booking.updateMany({
    where: {
      status: "PENDING_PAYMENT",
      expiresAt: { lte: now },
      ...(scope && {
        businessId: scope.businessId,
        startsAt: { lt: scope.endsAt },
        endsAt: { gt: scope.startsAt },
      }),
    },
    data: { status: "EXPIRED" },
  });
  return count;
}
