import { z } from "zod";

export const bookingDto = z.object({
  id: z.string(),
  businessId: z.string(),
  serviceId: z.string(),
  customerId: z.string(),
  startsAt: z.string(),
  endsAt: z.string(),
  status: z.enum(["CONFIRMED", "CANCELLED"]),
  createdAt: z.string(),
  cancelledAt: z.string().nullable(),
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
  status: "CONFIRMED" | "CANCELLED";
  createdAt: Date;
  cancelledAt: Date | null;
  service?: { name: string; durationMin: number; priceCents: number };
  business?: { name: string; slug: string; timezone: string };
  customer?: { name: string; email: string };
}

export function toBookingDto(b: BookingLike): BookingDto {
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
