// Three shifts over two days (the brief). The dates are configuration, not code.
const DAY1 = process.env.EXAM_DAY1 ?? "2027-01-16";
const DAY2 = process.env.EXAM_DAY2 ?? "2027-01-17";
export const SHIFTS: Record<number, { date: string; time: string }> = {
  1: { date: DAY1, time: "09:30-12:00" },
  2: { date: DAY1, time: "14:30-17:00" },
  3: { date: DAY2, time: "09:30-12:00" },
};
export const shiftLabel = (shift: number) => { const s = SHIFTS[shift]; return s ? `Shift ${shift}: ${s.date}, ${s.time} IST` : `Shift ${shift}`; };
