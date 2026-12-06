import { describe, expect, it } from "vitest";
import { makeEnvelope, readDecision, upcast } from "../../src/shared/events.js";
import { cardToken, parseCardToken, maskName } from "../../src/shared/tokens.js";
import { shiftLabel, SHIFTS } from "../../src/shared/schedule.js";

// Contracts other services and the public rely on.
describe("event envelopes", () => {
  it("validates data against the catalogue and stamps version and minReader", () => {
    const e = makeEnvelope("admit_card.issued", { candidateId: "APP1", version: 2, centreId: "C1", shift: 1, seatNo: 4, maskedName: "A***" });
    expect(e.version).toBe(2);
    expect(e.minReader).toBe(1); // additive change: v1 readers can still read it
    expect(() => makeEnvelope("admit_card.issued", { candidateId: "APP1" } as any)).toThrow();
  });
  it("upcasts an old event to the latest shape", () => {
    const v1 = { id: "x", type: "admit_card.issued", version: 1, minReader: 1, occurredAt: "", traceId: "t", producer: "p", data: { candidateId: "APP1", version: 1, centreId: "C1", shift: 2 } };
    const up = upcast(v1 as any);
    expect(up.version).toBe(2);
    expect(up.data).toMatchObject({ candidateId: "APP1", seatNo: null, maskedName: null });
  });
  it("reads older and compatible-newer events, and leaves breaking ones for an upgraded reader", () => {
    expect(readDecision({ version: 1, minReader: 1 }, 2)).toBe("upcast");
    expect(readDecision({ version: 3, minReader: 2 }, 2)).toBe("as-is");
    expect(readDecision({ version: 3, minReader: 3 }, 2)).toBe("wait");
  });
});

describe("admit card QR tokens (invariant 8)", () => {
  it("round-trips and rejects forgeries and other versions", () => {
    const t = cardToken("APP0000001", 2);
    expect(parseCardToken(t)).toMatchObject({ candidateId: "APP0000001", version: 2 });
    expect(parseCardToken(t.replace(".2.", ".1."))).toBeNull(); // an old version cannot be minted from a new token
    expect(parseCardToken("APP0000001.2.0000000000000000")).toBeNull();
    expect(parseCardToken("garbage")).toBeNull();
  });
  it("public checks show a masked name only (invariant 10)", () => {
    expect(maskName("Lakshmi Iyer")).toBe("L****** I***");
  });
});

describe("exam schedule", () => {
  it("three shifts over two days", () => {
    expect(shiftLabel(1)).toMatch(/^Shift 1: \d{4}-\d{2}-\d{2}, 09:30-12:00 IST$/);
    expect(SHIFTS[2].date).toBe(SHIFTS[1].date);
    expect(SHIFTS[3].date).not.toBe(SHIFTS[1].date);
  });
});
