import { describe, it, expect } from "vitest";
import { scoreAnswers, normalise, round2, readSheet, explainChange, type Answer, type KeyItem } from "../../src/services/scoring/score.js";

const key = (f: (q: number) => Partial<KeyItem> = () => ({})): KeyItem[] => Array.from({ length: 150 }, (_, i) => ({ q: i + 1, accept: ["A"], ...f(i + 1) }));
const all = (a: Answer): Answer[] => Array(150).fill(a);

describe("scoring", () => {
  it("+1 correct, -0.25 wrong, 0 blank", () => {
    const ans = all("A");
    ans[0] = "B"; ans[1] = null; ans[2] = "*";
    const s = scoreAnswers(ans, key());
    expect(s.correct).toBe(147);
    expect(s.wrong).toBe(2); // B and multi-mark
    expect(s.blank).toBe(1);
    expect(s.rawQ / 4).toBe(147 - 0.5);
  });
  it("a dropped question gives everyone +1, including blanks and wrong answers", () => {
    const k = key((q) => (q === 5 ? { dropped: true } : {}));
    for (const a of ["A", "B", null] as Answer[]) {
      const ans = all(null);
      ans[4] = a;
      expect(scoreAnswers(ans, k).rawQ / 4).toBe(1);
    }
  });
  it("a question with two correct answers accepts either", () => {
    const k = key((q) => (q === 1 ? { accept: ["A", "C"] } : {}));
    const ans = all(null);
    ans[0] = "C";
    expect(scoreAnswers(ans, k).correct).toBe(1);
  });
  it("explains changes between key versions", () => {
    expect(explainChange("CCW", "CWD")).toEqual([{ q: 2, before: "C", after: "W" }, { q: 3, before: "W", after: "D" }]);
  });
  it("flags corrupt images", () => {
    expect(readSheet(Buffer.from("garbage")).kind).toBe("corrupt");
    expect(readSheet(Buffer.from("PHSHEET1\n{bad json")).kind).toBe("corrupt");
  });
});

describe("normalisation", () => {
  it("follows the brief's formula and rounds to 2 dp", () => {
    const rows = [
      { candidateId: "a", shift: 1, rawQ: 400, wrong: 0, dob: "2000-01-01" },
      { candidateId: "b", shift: 1, rawQ: 200, wrong: 0, dob: "2000-01-01" },
      { candidateId: "c", shift: 2, rawQ: 300, wrong: 0, dob: "2000-01-01" },
      { candidateId: "d", shift: 2, rawQ: 100, wrong: 0, dob: "2000-01-01" },
    ];
    const r = normalise(rows);
    // overall raws 100,50,75,25: mean 62.5, sd 27.95; shift1 mean 75 sd 25 => a = 1*27.95+62.5
    const a = r.rows.find((x) => x.candidateId === "a")!;
    expect(a.normalised).toBe(round2(((100 - 75) / 25) * Math.sqrt(781.25) + 62.5));
  });
  it("breaks ties by fewer wrong answers, then earlier date of birth", () => {
    const rows = [
      { candidateId: "x", shift: 1, rawQ: 100, wrong: 5, dob: "1995-01-01" },
      { candidateId: "y", shift: 1, rawQ: 100, wrong: 2, dob: "1999-01-01" },
      { candidateId: "z", shift: 1, rawQ: 100, wrong: 2, dob: "1990-01-01" },
    ];
    expect(normalise(rows).rows.map((r) => r.candidateId)).toEqual(["z", "y", "x"]);
  });
  it("a shift with zero spread gets the overall mean", () => {
    const rows = [
      { candidateId: "a", shift: 1, rawQ: 40, wrong: 0, dob: "2000-01-01" },
      { candidateId: "b", shift: 1, rawQ: 40, wrong: 0, dob: "2000-01-01" },
      { candidateId: "c", shift: 2, rawQ: 80, wrong: 0, dob: "2000-01-01" },
    ];
    const r = normalise(rows);
    expect(r.rows.find((x) => x.candidateId === "a")!.normalised).toBe(round2(r.overall.mean));
  });
  it("rounds half away from zero", () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(2.675)).toBe(2.68);
  });
});

import { smsBudget } from "../../src/services/notifications/send.js";
describe("result-day SMS budget", () => {
  it("fits the 30-minute deadline at 100 SMS a second, leaving the rest to WhatsApp", () => {
    expect(smsBudget(0, 100, 1800, 0.8)).toBe(144_000); // 9 lakh would need 2.5 h on SMS alone
    expect(smsBudget(150_000, 100, 1800, 0.8)).toBe(0); // backlog already fills the window
    expect(smsBudget(44_000, 100, 1800, 0.8)).toBe(100_000);
  });
});
