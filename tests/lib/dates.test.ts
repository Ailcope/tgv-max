import { describe, expect, it } from "vitest";
import {
  addDays,
  dateOnly,
  frDateFull,
  iso,
  isStale,
  isWeekend,
  nextSaturday,
  parisNow,
  parseISO,
  today,
} from "@/lib/dates";

describe("dates", () => {
  it("formats and parses ISO dates in local time", () => {
    expect(iso(new Date(2026, 6, 4))).toBe("2026-07-04");
    const d = parseISO("2026-07-04T00:00:00+00:00");
    expect([d.getFullYear(), d.getMonth(), d.getDate()]).toEqual([2026, 6, 4]);
    expect(dateOnly("2026-07-04T09:12:00Z")).toBe("2026-07-04");
  });

  it("adds days across month boundaries", () => {
    expect(iso(addDays(new Date(2026, 6, 30), 3))).toBe("2026-08-02");
    expect(iso(addDays(new Date(2026, 6, 4), -1))).toBe("2026-07-03");
  });

  it("écrit une date en toutes lettres", () => {
    expect(frDateFull("2026-07-04")).toBe("samedi 4 juillet");
  });

  it("finds the upcoming Saturday", () => {
    expect(iso(nextSaturday(new Date(2026, 6, 1)))).toBe("2026-07-04"); // Wed → Sat
    expect(iso(nextSaturday(new Date(2026, 6, 4)))).toBe("2026-07-04"); // Sat → same day
  });

  it("detects weekends", () => {
    expect(isWeekend("2026-07-04")).toBe(true); // Saturday
    expect(isWeekend("2026-07-05")).toBe(true); // Sunday
    expect(isWeekend("2026-07-06")).toBe(false); // Monday
  });
});

describe("heure de Paris", () => {
  it("prend le jour et l'heure de Paris, été comme hiver", () => {
    expect(parisNow(new Date("2026-12-25T23:30:00Z"))).toEqual({
      date: "2026-12-26",
      time: "00:30",
    });
    expect(parisNow(new Date("2026-07-04T21:59:00Z"))).toEqual({
      date: "2026-07-04",
      time: "23:59",
    });
  });

  it("ouvre la fenêtre de réservation au jour de Paris", () => {
    expect(iso(today(new Date("2026-12-31T23:10:00Z")))).toBe("2027-01-01");
  });
});

describe("isStale", () => {
  const at = (s: string): number => Date.parse(s);
  it("tient une demi-heure, et jamais d'un jour sur l'autre", () => {
    const noon = at("2026-12-25T12:00:00+01:00");
    expect(isStale(noon, at("2026-12-25T12:29:00+01:00"))).toBe(false);
    expect(isStale(noon, at("2026-12-25T12:31:00+01:00"))).toBe(true);
    expect(isStale(at("2026-12-25T23:55:00+01:00"), at("2026-12-26T00:05:00+01:00"))).toBe(true);
  });
});
