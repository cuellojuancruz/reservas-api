-- Un turno con la seña pendiente de pago retiene el horario igual que uno confirmado: la
-- restricción que impide superposiciones pasa a cubrir los dos estados. Va en una migración
-- aparte porque Postgres no permite usar un valor de enum en la transacción que lo crea.
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_no_overlap";
ALTER TABLE "Booking"
  ADD CONSTRAINT "Booking_no_overlap"
  EXCLUDE USING gist (
    "businessId" WITH =,
    tstzrange("startsAt", "endsAt", '[)') WITH &&
  ) WHERE ("status" IN ('CONFIRMED', 'PENDING_PAYMENT'));

-- Una reserva pendiente de pago siempre tiene vencimiento.
ALTER TABLE "Booking"
  ADD CONSTRAINT "Booking_pending_has_expiry"
  CHECK ("status" <> 'PENDING_PAYMENT' OR "expiresAt" IS NOT NULL);

ALTER TABLE "Service" ADD CONSTRAINT "Service_deposit_positive" CHECK ("depositCents" IS NULL OR "depositCents" > 0);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_amount_positive" CHECK ("amountCents" > 0);
