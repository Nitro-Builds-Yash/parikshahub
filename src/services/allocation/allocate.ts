import { createHash } from "node:crypto";

// Pure, deterministic seat allocation. No I/O, no clock, no randomness: the
// same input always gives the same output (invariant 3), and it is unit- and
// property-tested in isolation.
//
// Rules (from the brief, plus decisions recorded in docs/solution.md):
// 1. Candidates with an accessibility need (ground floor or scribe) are placed
//    first, so ground-floor seats are not used up by others. (Decision D4.)
// 2. Within each group: earlier application time first; candidate id breaks ties.
// 3. Try preference 1, then 2, then 3. Within a district, pick the centre-shift
//    with the most free seats (spreads load); ties by centre id then shift.
// 4. Within a centre-shift, take the lowest free seat number. Accessible
//    candidates only take ground-floor seats; others take upper-floor seats
//    first and ground-floor seats only when the upper floor is full.
// 5. No seat in any of the 3 preferred districts => unallocated, reported to
//    the controller (never silently placed elsewhere).

export type Cand = { id: string; prefs: string[]; needsGf: boolean; appliedAt: number };
export type Seat = { id: number; centreId: string; district: string; shift: number; seatNo: number; gf: boolean };
export type Result = { assignments: Map<string, number>; unallocated: string[] };

type Group = { key: string; centreId: string; shift: number; gf: Seat[]; up: Seat[]; gi: number; ui: number };
const free = (g: Group) => g.gf.length - g.gi + g.up.length - g.ui;
const freeGf = (g: Group) => g.gf.length - g.gi;

export const byPriority = (a: Cand, b: Cand) =>
  Number(b.needsGf) - Number(a.needsGf) || a.appliedAt - b.appliedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function allocate(cands: Cand[], seats: Seat[], opts: { preferShift?: Map<string, number> } = {}): Result {
  const groups = new Map<string, Group[]>(); // district -> groups
  const byKey = new Map<string, Group>();
  const sortedSeats = [...seats].sort((a, b) => (a.centreId < b.centreId ? -1 : a.centreId > b.centreId ? 1 : 0) || a.shift - b.shift || a.seatNo - b.seatNo);
  for (const s of sortedSeats) {
    const key = `${s.centreId}|${s.shift}`;
    let g = byKey.get(key);
    if (!g) {
      g = { key, centreId: s.centreId, shift: s.shift, gf: [], up: [], gi: 0, ui: 0 };
      byKey.set(key, g);
      if (!groups.has(s.district)) groups.set(s.district, []);
      groups.get(s.district)!.push(g);
    }
    (s.gf ? g.gf : g.up).push(s);
  }

  const assignments = new Map<string, number>();
  const unallocated: string[] = [];

  const pick = (district: string, needsGf: boolean, shift?: number) => {
    let best: Group | undefined;
    for (const g of groups.get(district) ?? []) {
      if (shift !== undefined && g.shift !== shift) continue;
      const n = needsGf ? freeGf(g) : free(g);
      if (n <= 0) continue;
      if (!best || n > (needsGf ? freeGf(best) : free(best))) best = g; // groups are already in (centre, shift) order
    }
    return best;
  };

  for (const c of [...cands].sort(byPriority)) {
    const wantShift = opts.preferShift?.get(c.id);
    let g: Group | undefined;
    // When re-placing after a cancellation, keep the candidate's shift if at all possible.
    if (wantShift !== undefined) for (const d of c.prefs) if ((g = pick(d, c.needsGf, wantShift))) break;
    if (!g) for (const d of c.prefs) if ((g = pick(d, c.needsGf))) break;
    if (!g) {
      unallocated.push(c.id);
      continue;
    }
    const seat = c.needsGf ? g.gf[g.gi++] : g.ui < g.up.length ? g.up[g.ui++] : g.gf[g.gi++];
    assignments.set(c.id, seat.id);
  }
  return { assignments, unallocated };
}

// Re-place only the candidates whose centre was cancelled. Everyone else keeps
// their exact seat (scenario 3: "without disturbing anyone who does not need to move").
export function reallocateAfterCancellation(
  prev: Map<string, number>,
  cands: Cand[],
  seats: Seat[],
  cancelledCentres: Set<string>,
): Result & { moved: string[] } {
  const seatById = new Map(seats.map((s) => [s.id, s]));
  const keep = new Map<string, number>();
  const moved: Cand[] = [];
  const preferShift = new Map<string, number>();
  const candById = new Map(cands.map((c) => [c.id, c]));
  for (const [cid, sid] of prev) {
    const s = seatById.get(sid)!;
    if (cancelledCentres.has(s.centreId)) {
      const c = candById.get(cid);
      if (c) moved.push(c);
      preferShift.set(cid, s.shift);
    } else keep.set(cid, sid);
  }
  const used = new Set(keep.values());
  const freeSeats = seats.filter((s) => !used.has(s.id) && !cancelledCentres.has(s.centreId));
  const r = allocate(moved, freeSeats, { preferShift });
  for (const [cid, sid] of r.assignments) keep.set(cid, sid);
  return { assignments: keep, unallocated: r.unallocated, moved: moved.map((c) => c.id) };
}

export function hashInput(cands: Cand[], seats: Seat[]) {
  const h = createHash("sha256");
  for (const c of [...cands].sort((a, b) => (a.id < b.id ? -1 : 1))) h.update(`${c.id}|${c.prefs.join(",")}|${c.needsGf}|${c.appliedAt}\n`);
  for (const s of [...seats].sort((a, b) => a.id - b.id)) h.update(`${s.id}|${s.centreId}|${s.shift}|${s.seatNo}|${s.gf}\n`);
  return h.digest("hex");
}

export function hashOutput(assignments: Map<string, number>) {
  const h = createHash("sha256");
  for (const [c, s] of [...assignments].sort((a, b) => (a[0] < b[0] ? -1 : 1))) h.update(`${c}:${s}\n`);
  return h.digest("hex");
}
