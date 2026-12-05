import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { allocate, reallocateAfterCancellation, hashOutput, type Cand, type Seat } from "../../src/services/allocation/allocate.js";

const D = ["D1", "D2", "D3", "D4"];
function world(nCands: number, seatsPer: number, seed: number) {
  let s = seed;
  const r = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const seats: Seat[] = [];
  let id = 1;
  for (const d of D) for (let c = 1; c <= 2; c++) for (let sh = 1; sh <= 3; sh++) for (let n = 1; n <= seatsPer; n++)
    seats.push({ id: id++, centreId: `${d}-C${c}`, district: d, shift: sh, seatNo: n, gf: n <= Math.ceil(seatsPer / 5) });
  const cands: Cand[] = Array.from({ length: nCands }, (_, i) => {
    const prefs = [...D].sort(() => r() - 0.5).slice(0, 3);
    return { id: `A${String(i).padStart(5, "0")}`, prefs, needsGf: r() < 0.05, appliedAt: Math.floor(r() * 1e6) };
  });
  return { cands, seats };
}

function checkInvariants(cands: Cand[], seats: Seat[], a: Map<string, number>, unallocated: string[]) {
  const seatById = new Map(seats.map((s) => [s.id, s]));
  // each seat used at most once (=> no centre/shift over capacity)
  expect(new Set(a.values()).size).toBe(a.size);
  // every candidate either seated exactly once or reported
  expect(a.size + unallocated.length).toBe(cands.length);
  for (const c of cands) {
    const sid = a.get(c.id);
    if (sid === undefined) continue;
    const s = seatById.get(sid)!;
    expect(s).toBeDefined();
    expect(c.prefs).toContain(s.district); // only preferred districts
    if (c.needsGf) expect(s.gf).toBe(true); // accessibility met
  }
}

describe("allocate", () => {
  it("is deterministic regardless of input order", () => {
    const { cands, seats } = world(500, 30, 7);
    const a = allocate(cands, seats);
    const b = allocate([...cands].reverse(), [...seats].reverse());
    expect(hashOutput(a.assignments)).toBe(hashOutput(b.assignments));
  });

  it("puts accessibility candidates on ground-floor seats even when they applied last", () => {
    const seats: Seat[] = [
      { id: 1, centreId: "C1", district: "D1", shift: 1, seatNo: 1, gf: true },
      { id: 2, centreId: "C1", district: "D1", shift: 1, seatNo: 2, gf: false },
    ];
    const cands: Cand[] = [
      { id: "early", prefs: ["D1", "D2", "D3"], needsGf: false, appliedAt: 1 },
      { id: "late-gf", prefs: ["D1", "D2", "D3"], needsGf: true, appliedAt: 99 },
    ];
    const r = allocate(cands, seats);
    expect(r.assignments.get("late-gf")).toBe(1);
    expect(r.assignments.get("early")).toBe(2);
  });

  it("reports candidates it cannot seat instead of overfilling", () => {
    const { cands, seats } = world(400, 5, 3); // 4 districts x 2 x 3 x 5 = 120 seats
    const r = allocate(cands, seats);
    expect(r.assignments.size).toBeLessThanOrEqual(seats.length);
    checkInvariants(cands, seats, r.assignments, r.unallocated);
  });

  // Property test: invariants 2 and 3 hold for any generated world, and for any
  // sequence of centre cancellations applied afterwards.
  it("holds invariants under random worlds and random cancellation sequences", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 0, max: 600 }),
        fc.integer({ min: 1, max: 25 }),
        fc.array(fc.constantFrom(...D.flatMap((d) => [`${d}-C1`, `${d}-C2`])), { maxLength: 4 }),
        (seed, n, per, cancels) => {
          const { cands, seats } = world(n, per, seed);
          const first = allocate(cands, seats);
          checkInvariants(cands, seats, first.assignments, first.unallocated);
          expect(hashOutput(allocate(cands, seats).assignments)).toBe(hashOutput(first.assignments));
          let current = first.assignments;
          const cancelled = new Set<string>();
          for (const c of cancels) {
            cancelled.add(c);
            const before = new Map(current);
            const r = reallocateAfterCancellation(current, cands, seats, cancelled);
            const seatById = new Map(seats.map((s) => [s.id, s]));
            for (const [cid, sid] of r.assignments) expect(cancelled.has(seatById.get(sid)!.centreId)).toBe(false);
            expect(new Set(r.assignments.values()).size).toBe(r.assignments.size);
            // nobody outside a cancelled centre moved
            for (const [cid, sid] of before) if (!cancelled.has(seatById.get(sid)!.centreId)) expect(r.assignments.get(cid)).toBe(sid);
            current = r.assignments;
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("allocates 9 lakh candidates in reasonable time", () => {
    const seats: Seat[] = [];
    let id = 1;
    for (let d = 1; d <= 30; d++) for (let c = 1; c <= 15; c++) for (let sh = 1; sh <= 3; sh++) for (let n = 1; n <= 700; n++)
      seats.push({ id: id++, centreId: `D${d}-C${c}`, district: `D${d}`, shift: sh, seatNo: n, gf: n <= 140 });
    const cands: Cand[] = Array.from({ length: 900_000 }, (_, i) => ({ id: `A${i}`, prefs: [`D${1 + (i % 30)}`, `D${1 + ((i * 7) % 30)}`, `D${1 + ((i * 13) % 30)}`], needsGf: i % 100 === 0, appliedAt: i }));
    const t0 = Date.now();
    const r = allocate(cands, seats);
    const ms = Date.now() - t0;
    console.log(`allocated ${r.assignments.size} of 900000 in ${ms} ms`);
    expect(new Set(r.assignments.values()).size).toBe(r.assignments.size);
  }, 120_000);
});
