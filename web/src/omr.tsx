import type { CSSProperties } from "react";

export function Bubble({ children, state, i, size, title }: { children?: React.ReactNode; state?: "filled" | "half" | "bad" | "empty"; i?: number; size?: number; title?: string }) {
  const style = { ...(i !== undefined ? { "--i": i } : {}), ...(size ? { "--d": `${size}px` } : {}) } as CSSProperties;
  return <span className={`bubble ${state && state !== "empty" ? state : ""}`} style={style} title={title} aria-hidden={title ? undefined : true}>{children}</span>;
}

// The answer sheet: 150 questions in 5 columns of 30, like the printed sheet.
// Outcome codes: C correct, W wrong, B blank, D dropped (mark to everyone), M two bubbles.
const NAMES: Record<string, string> = { C: "correct", W: "wrong", B: "left blank", D: "dropped, mark given to all", M: "more than one bubble" };
export function AnswerSheet({ detail, before }: { detail: string; before?: string | null }) {
  const cols = [0, 1, 2, 3, 4].map((c) => Array.from({ length: 30 }, (_, r) => c * 30 + r));
  return (
    <>
      <div className="legend" aria-hidden>
        {(["C", "W", "B", "D", "M"] as const).map((k) => (
          <span key={k}><span className="q"><span className={`bubble ${k}`} /></span>{NAMES[k]}</span>
        ))}
        {before && <span><span className="q changed"><span className="bubble B" /></span>changed by the final key</span>}
      </div>
      <div className="answers" role="list" aria-label="Your answers, question by question">
        {cols.map((col, ci) => (
          <div className="col" key={ci}>
            {col.map((qi) => {
              const k = detail[qi];
              const changed = before && before[qi] !== k;
              return (
                <div key={qi} role="listitem" className={`q ${changed ? "changed" : ""}`} title={`Q${qi + 1}: ${NAMES[k]}${changed ? ` (was ${NAMES[before![qi]]})` : ""}`}>
                  <span className="n">{qi + 1}</span>
                  <span className={`bubble ${k}`} aria-label={NAMES[k]} />
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </>
  );
}
