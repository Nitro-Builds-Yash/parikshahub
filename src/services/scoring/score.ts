// Pure scoring and normalisation. No I/O; unit tested.

export const QUESTIONS = 150;
export type Answer = "A" | "B" | "C" | "D" | "*" | null; // "*" = more than one bubble filled
export type KeyItem = { q: number; accept: string[]; dropped?: boolean };

// --- OMR reading (simulated) ---
// The "image" is bytes: "PHSHEET1\n" + JSON. A real OMR engine would return
// the same structure. Smudged questions cannot be read by machine.
export type ReadResult =
  | { kind: "ok"; serial: string; candidateId: string; shift: number; answers: Answer[] }
  | { kind: "review"; serial: string; candidateId: string; shift: number; answers: Answer[]; unreadable: number[] }
  | { kind: "corrupt"; reason: string };

export function readSheet(img: Buffer): ReadResult {
  const head = img.subarray(0, 9).toString();
  if (head !== "PHSHEET1\n") return { kind: "corrupt", reason: "not a ParikshaHub OMR image" };
  let s: any;
  try {
    s = JSON.parse(img.subarray(9).toString());
  } catch {
    return { kind: "corrupt", reason: "image data truncated or damaged" };
  }
  if (!s.serial || !s.candidateId || ![1, 2, 3].includes(s.shift) || !Array.isArray(s.answers) || s.answers.length !== QUESTIONS)
    return { kind: "corrupt", reason: "header (roll number / paper code) unreadable" };
  if (s.smudged?.length) return { kind: "review", serial: s.serial, candidateId: s.candidateId, shift: s.shift, answers: s.answers, unreadable: s.smudged };
  return { kind: "ok", serial: s.serial, candidateId: s.candidateId, shift: s.shift, answers: s.answers };
}

// --- scoring ---
// Marks are kept in quarter points (integers) so no floating-point drift:
// correct +4, wrong -1, blank 0, dropped +4 for everyone (brief: "everyone gets the mark").
// A question with several accepted answers accepts any one of them.
// Decision D7: more than one bubble filled on a question counts as wrong.
export type Scored = { rawQ: number; correct: number; wrong: number; blank: number; dropped: number; detail: string };

export function scoreAnswers(answers: Answer[], key: KeyItem[]): Scored {
  const byQ = new Map(key.map((k) => [k.q, k]));
  let correct = 0, wrong = 0, blank = 0, dropped = 0;
  let detail = "";
  for (let q = 1; q <= QUESTIONS; q++) {
    const k = byQ.get(q);
    const a = answers[q - 1];
    if (!k) throw new Error(`key has no item for question ${q}`);
    if (k.dropped) { dropped++; detail += "D"; }
    else if (a === null || a === undefined) { blank++; detail += "B"; }
    else if (a === "*") { wrong++; detail += "M"; }
    else if (k.accept.includes(a)) { correct++; detail += "C"; }
    else { wrong++; detail += "W"; }
  }
  return { rawQ: 4 * correct - wrong + 4 * dropped, correct, wrong, blank, dropped, detail };
}

// Questions whose outcome differs between two scorings (for "why did my marks change").
export function explainChange(before: string, after: string) {
  const out: { q: number; before: string; after: string }[] = [];
  for (let i = 0; i < Math.max(before.length, after.length); i++) if (before[i] !== after[i]) out.push({ q: i + 1, before: before[i], after: after[i] });
  return out;
}

// --- normalisation ---
// normalised = (raw - shift mean) / shift sd * overall sd + overall mean, to 2 dp.
// Decisions (docs/solution.md): population standard deviation; if a shift's sd
// is 0 every candidate in it gets the overall mean; rounding is half away from
// zero on the exact decimal, done in integer hundredths.
export type Row = { candidateId: string; shift: number; rawQ: number; wrong: number; dob: string };
export type NormRow = Row & { raw: number; normalised: number; rank: number };
export type ShiftStats = { n: number; mean: number; sd: number };

const stats = (xs: number[]): ShiftStats => {
  const n = xs.length;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  return { n, mean, sd };
};

export const round2 = (x: number) => {
  const s = Math.sign(x) || 1;
  return (s * Math.round(Math.abs(x) * 100 + 1e-9)) / 100;
};

// `faultInvertShifts` exists only for fault injection (scenario 14: "one shift's
// normalisation is found to be wrong"): a sign error in those shifts, so their
// best candidates sink and the merit list visibly changes when corrected.
export function normalise(rows: Row[], opts: { faultInvertShifts?: number[] } = {}) {
  const raw = (r: Row) => r.rawQ / 4;
  const overall = stats(rows.map(raw));
  const byShift = new Map<number, ShiftStats>();
  for (const sh of [...new Set(rows.map((r) => r.shift))].sort()) byShift.set(sh, stats(rows.filter((r) => r.shift === sh).map(raw)));
  const out: NormRow[] = rows.map((r) => {
    const s = byShift.get(r.shift)!;
    const z = (s.sd === 0 ? 0 : (raw(r) - s.mean) / s.sd) * (opts.faultInvertShifts?.includes(r.shift) ? -1 : 1);
    return { ...r, raw: raw(r), normalised: round2(z * overall.sd + overall.mean), rank: 0 };
  });
  // Merit: normalised desc, then fewer wrong answers, then earlier date of birth.
  // Decision D9: candidate id is the last tie-break so the order is total and
  // reproducible; candidates still tied after DOB share the same rank.
  out.sort((a, b) => b.normalised - a.normalised || a.wrong - b.wrong || a.dob.localeCompare(b.dob) || a.candidateId.localeCompare(b.candidateId));
  out.forEach((r, i) => {
    const p = out[i - 1];
    r.rank = p && p.normalised === r.normalised && p.wrong === r.wrong && p.dob === r.dob ? p.rank : i + 1;
  });
  return { rows: out, overall, byShift: Object.fromEntries(byShift) };
}
