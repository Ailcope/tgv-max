import { describe, expect, it } from "vitest";
import {
  addDays,
  dateOnly,
  frDate,
  iso,
  isLiveDate,
  isWeekend,
  nextSaturday,
  parseISO,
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

  it("renders French short dates", () => {
    expect(frDate("2026-07-04")).toBe("sam. 4 juil.");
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

describe("isLiveDate", () => {
  const now = new Date(2026, 11, 12); // sam. 12 déc. 2026

  it("couvre toute la fenêtre de réservation, d'aujourd'hui à J+30", () => {
    expect(isLiveDate("2026-12-12", now)).toBe(true);
    expect(isLiveDate("2026-12-14", now)).toBe(true);
    expect(isLiveDate("2026-12-15", now)).toBe(true);
    expect(isLiveDate("2027-01-11", now)).toBe(true);
  });

  it("laisse à l'open data le passé et ce qui dépasse la fenêtre", () => {
    expect(isLiveDate("2026-12-11", now)).toBe(false);
    expect(isLiveDate("2027-01-12", now)).toBe(false);
  });

  it("passe le changement de mois et le nombre de jours est réglable", () => {
    expect(isLiveDate("2027-01-01", new Date(2026, 11, 30))).toBe(true);
    expect(isLiveDate("2026-12-13", now, 1)).toBe(false);
  });
});
