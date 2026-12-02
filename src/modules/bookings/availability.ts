import { DateTime } from "luxon";

export interface Rule {
  weekday: number; // 0 = domingo ... 6 = sábado
  startMinute: number;
  endMinute: number;
}

export interface Interval {
  start: Date;
  end: Date;
}

/** Cada cuántos minutos se ofrece un turno dentro de una franja. */
export const SLOT_STEP_MIN = 15;

export interface SlotQuery {
  /** Fecha local del negocio, formato YYYY-MM-DD. */
  date: string;
  timezone: string;
  rules: Rule[];
  durationMin: number;
  /** Reservas confirmadas que ocupan la agenda. */
  busy: Interval[];
  now: Date;
  stepMin?: number;
}

const overlaps = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;

/**
 * Calcula los horarios de inicio libres para un servicio en un día.
 *
 * Las reglas están en hora local del negocio; los turnos se devuelven en UTC.
 * Se usa `set({ hour, minute })` en lugar de sumar minutos para que los días
 * con cambio de horario (DST) mantengan la hora de pared correcta.
 */
export function computeSlots(q: SlotQuery): Date[] {
  const step = q.stepMin ?? SLOT_STEP_MIN;
  const day = DateTime.fromISO(q.date, { zone: q.timezone });
  if (!day.isValid) throw new Error(`Fecha o zona horaria inválida: ${q.date} ${q.timezone}`);

  const weekday = day.weekday % 7; // luxon: 1 = lunes ... 7 = domingo
  const result = new Map<number, Date>();

  for (const rule of q.rules) {
    if (rule.weekday !== weekday) continue;
    for (let m = rule.startMinute; m + q.durationMin <= rule.endMinute; m += step) {
      const startLocal = day.set({ hour: Math.floor(m / 60), minute: m % 60, second: 0, millisecond: 0 });
      // Hora inexistente por DST (ej. 00:00 que salta a 01:00): luxon la corre; la descartamos.
      if (startLocal.hour * 60 + startLocal.minute !== m) continue;

      const slot: Interval = {
        start: startLocal.toJSDate(),
        end: startLocal.plus({ minutes: q.durationMin }).toJSDate(),
      };
      if (slot.start <= q.now) continue;
      if (q.busy.some((b) => overlaps(slot, b))) continue;
      result.set(slot.start.getTime(), slot.start);
    }
  }

  return [...result.values()].sort((a, b) => a.getTime() - b.getTime());
}

/** Fecha local (YYYY-MM-DD) de un instante en la zona del negocio. */
export function localDateOf(instant: Date, timezone: string): string {
  return DateTime.fromJSDate(instant, { zone: timezone }).toISODate()!;
}

/** Límites UTC del día local, para consultar reservas de ese día. */
export function dayBoundsUtc(date: string, timezone: string): Interval {
  const start = DateTime.fromISO(date, { zone: timezone }).startOf("day");
  return { start: start.toJSDate(), end: start.plus({ days: 1 }).toJSDate() };
}
