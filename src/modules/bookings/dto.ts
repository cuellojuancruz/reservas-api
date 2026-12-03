import { z } from "zod";

const STATUSES = ["PENDING_PAYMENT", "CONFIRMED", "CANCELLED", "EXPIRED"] as const;
type Status = (typeof STATUSES)[number];

/**
 * Estado de la seña, derivado de la reserva y sus pagos:
 * - PENDING: falta pagarla (el horario está retenido).
 * - PAID: pagada; la reserva está confirmada.
 * - REFUNDED: se devolvió (cancelación a tiempo, pago tardío o duplicado).
 * - RETAINED: la reserva se canceló tarde y el negocio se quedó con la seña.
 * - UNPAID: la reserva venció o se canceló sin que se pagara.
 */
const DEPOSIT_STATUSES = ["PENDING", "PAID", "REFUNDED", "RETAINED", "UNPAID"] as const;
type DepositStatus = (typeof DEPOSIT_STATUSES)[number];

export const bookingDto = z.object({
  id: z.string(),
  businessId: z.string(),
  serviceId: z.string(),
  customerId: z.string(),
  startsAt: z.string(),
  endsAt: z.string(),
  status: z.enum(STATUSES),
  createdAt: z.string(),
  cancelledAt: z.string().nullable(),
  deposit: z
    .object({
      amountCents: z.number(),
      status: z.enum(DEPOSIT_STATUSES),
      /** Hasta cuándo se puede pagar (solo con status PENDING). */
      expiresAt: z.string().nullable(),
      /** Dónde pagarla o retomar el pago (solo con status PENDING). */
      checkoutUrl: z.string().nullable(),
    })
    .nullable(),
  // Datos relacionados, presentes en los listados para no obligar al cliente a hacer N requests.
  service: z.object({ name: z.string(), durationMin: z.number(), priceCents: z.number() }).optional(),
  business: z.object({ name: z.string(), slug: z.string(), timezone: z.string() }).optional(),
  customer: z.object({ name: z.string(), email: z.string() }).optional(),
});

export type BookingDto = z.infer<typeof bookingDto>;

interface BookingLike {
  id: string;
  businessId: string;
  serviceId: string;
  customerId: string;
  startsAt: Date;
  endsAt: Date;
  status: Status;
  createdAt: Date;
  cancelledAt: Date | null;
  depositCents: number | null;
  expiresAt: Date | null;
  checkoutUrl: string | null;
  payments?: { status: "PENDING" | "APPROVED" | "REJECTED" | "REFUNDED" }[];
  service?: { name: string; durationMin: number; priceCents: number };
  business?: { name: string; slug: string; timezone: string };
  customer?: { name: string; email: string };
}

/**
 * Una retención vencida que todavía no expiró el proceso periódico se muestra como EXPIRED:
 * el cliente nunca ve "pendiente de pago" con un plazo ya pasado.
 */
export function effectiveStatus(b: Pick<BookingLike, "status" | "expiresAt">, now = new Date()): Status {
  if (b.status === "PENDING_PAYMENT" && b.expiresAt && b.expiresAt <= now) return "EXPIRED";
  return b.status;
}

export function depositStatus(b: BookingLike, status: Status): DepositStatus | null {
  if (b.depositCents == null) return null;
  const payments = b.payments ?? [];
  if (payments.some((p) => p.status === "REFUNDED")) return "REFUNDED";
  if (payments.some((p) => p.status === "APPROVED")) return status === "CANCELLED" ? "RETAINED" : "PAID";
  if (status === "CONFIRMED") return "PAID";
  return status === "PENDING_PAYMENT" ? "PENDING" : "UNPAID";
}

export function toBookingDto(b: BookingLike, now = new Date()): BookingDto {
  const status = effectiveStatus(b, now);
  const deposit = depositStatus(b, status);
  return {
    id: b.id,
    businessId: b.businessId,
    serviceId: b.serviceId,
    customerId: b.customerId,
    startsAt: b.startsAt.toISOString(),
    endsAt: b.endsAt.toISOString(),
    status,
    createdAt: b.createdAt.toISOString(),
    cancelledAt: b.cancelledAt?.toISOString() ?? null,
    deposit: deposit
      ? {
          amountCents: b.depositCents!,
          status: deposit,
          expiresAt: deposit === "PENDING" ? (b.expiresAt?.toISOString() ?? null) : null,
          checkoutUrl: deposit === "PENDING" ? b.checkoutUrl : null,
        }
      : null,
    ...(b.service && {
      service: { name: b.service.name, durationMin: b.service.durationMin, priceCents: b.service.priceCents },
    }),
    ...(b.business && {
      business: { name: b.business.name, slug: b.business.slug, timezone: b.business.timezone },
    }),
    ...(b.customer && { customer: { name: b.customer.name, email: b.customer.email } }),
  };
}

export const serviceSelect = { select: { name: true, durationMin: true, priceCents: true } } as const;
export const businessSelect = { select: { name: true, slug: true, timezone: true } } as const;
export const customerSelect = { select: { name: true, email: true } } as const;
export const paymentsSelect = { select: { status: true } } as const;
