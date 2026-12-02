import { describe, expect, it } from "vitest";
import { computeSlots } from "../src/modules/bookings/availability.js";

const TZ = "America/Argentina/Buenos_Aires"; // UTC-3, sin horario de verano
const monday = "2030-01-07";
const longAgo = new Date("2000-01-01T00:00:00Z");
const morning = [{ weekday: 1, startMinute: 9 * 60, endMinute: 10 * 60 }];

describe("computeSlots", () => {
  it("genera turnos cada 15 minutos que entran completos en la franja", () => {
    const slots = computeSlots({
      date: monday,
      timezone: TZ,
      rules: morning,
      durationMin: 30,
      busy: [],
      now: longAgo,
    });
    expect(slots.map((s) => s.toISOString())).toEqual([
      "2030-01-07T12:00:00.000Z", // 09:00 local
      "2030-01-07T12:15:00.000Z",
      "2030-01-07T12:30:00.000Z", // 09:30-10:00, el último que entra
    ]);
  });

  it("no ofrece turnos en días sin reglas", () => {
    const slots = computeSlots({
      date: "2030-01-06",
      timezone: TZ,
      rules: morning,
      durationMin: 30,
      busy: [],
      now: longAgo,
    });
    expect(slots).toEqual([]);
  });

  it("excluye los turnos que se superponen con reservas existentes", () => {
    const busy = [{ start: new Date("2030-01-07T12:15:00Z"), end: new Date("2030-01-07T12:45:00Z") }];
    const slots = computeSlots({
      date: monday,
      timezone: TZ,
      rules: morning,
      durationMin: 30,
      busy,
      now: longAgo,
    });
    // 09:00 choca (termina 09:30 > 09:15), 09:15 choca, 09:30 choca (empieza antes de 09:45).
    expect(slots).toEqual([]);
  });

  it("permite turnos pegados a una reserva (fin abierto)", () => {
    const busy = [{ start: new Date("2030-01-07T12:00:00Z"), end: new Date("2030-01-07T12:30:00Z") }];
    const slots = computeSlots({
      date: monday,
      timezone: TZ,
      rules: morning,
      durationMin: 30,
      busy,
      now: longAgo,
    });
    expect(slots.map((s) => s.toISOString())).toEqual(["2030-01-07T12:30:00.000Z"]);
  });

  it("no ofrece turnos en el pasado", () => {
    const now = new Date("2030-01-07T12:20:00Z"); // 09:20 local
    const slots = computeSlots({
      date: monday,
      timezone: TZ,
      rules: morning,
      durationMin: 30,
      busy: [],
      now,
    });
    expect(slots.map((s) => s.toISOString())).toEqual(["2030-01-07T12:30:00.000Z"]);
  });

  it("respeta la hora local en días con cambio de horario (DST)", () => {
    // 2030-03-10: en Nueva York los relojes saltan de 02:00 a 03:00.
    const rules = [{ weekday: 0, startMinute: 9 * 60, endMinute: 9 * 60 + 30 }];
    const slots = computeSlots({
      date: "2030-03-10",
      timezone: "America/New_York",
      rules,
      durationMin: 30,
      busy: [],
      now: longAgo,
    });
    // 09:00 EDT = 13:00 UTC (no 14:00, que sería sumar minutos ignorando el salto).
    expect(slots.map((s) => s.toISOString())).toEqual(["2030-03-10T13:00:00.000Z"]);
  });
});
