// Deterministic synthetic data. Same seed => same data, so scenarios repeat.
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    // mulberry32
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DISTRICTS = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, "0")}`);
const FIRST = ["Aarav", "Diya", "Kiran", "Lakshmi", "Ravi", "Sita", "Arjun", "Meena", "Vikram", "Anjali", "Suresh", "Kavya"];
const LAST = ["Reddy", "Rao", "Naidu", "Sharma", "Varma", "Gupta", "Iyer", "Khan", "Das", "Patel"];

export function syntheticApplicant(r: () => number, i: number, districts = DISTRICTS) {
  const prefs: string[] = [];
  while (prefs.length < 3) {
    const d = districts[Math.floor(r() * districts.length)];
    if (!prefs.includes(d)) prefs.push(d);
  }
  const y = 1990 + Math.floor(r() * 14);
  const m = 1 + Math.floor(r() * 12);
  const d = 1 + Math.floor(r() * 28);
  return {
    name: `${FIRST[Math.floor(r() * FIRST.length)]} ${LAST[Math.floor(r() * LAST.length)]}`,
    dob: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    email: `applicant${i}@example.test`,
    phone: `90000${String(i).padStart(5, "0")}`,
    districtPrefs: prefs,
    needsGroundFloor: r() < 0.01,
    needsScribe: r() < 0.002,
  };
}
