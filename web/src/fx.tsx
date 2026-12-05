import { useEffect, useRef, useState, type ReactNode } from "react";

const reduced = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---- custom cursor: an OMR bubble that fills over anything you can press ----
const SPOT = ".signin, .ops .stage, .ops .stat, .step-big, .proofs li, .field, .stub, .rings, .switch";

export function BubbleCursor() {
  const ring = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (reduced() || !window.matchMedia("(pointer: fine)").matches) return;
    setOn(true);
    document.documentElement.classList.add("has-cursor");
    let x = innerWidth / 2, y = innerHeight / 2, cx = x, cy = y, raf = 0;
    const move = (e: PointerEvent) => {
      x = e.clientX; y = e.clientY;
      const t = e.target as HTMLElement;
      ring.current?.classList.toggle("hot", !!t.closest("a, button, input, select, label, [role=tab]"));
      // spotlight: glass panels light up where the pointer is
      const card = t.closest?.(SPOT) as HTMLElement | null;
      if (card) {
        const r = card.getBoundingClientRect();
        card.style.setProperty("--mx", `${e.clientX - r.left}px`);
        card.style.setProperty("--my", `${e.clientY - r.top}px`);
      }
    };
    const down = () => ring.current?.classList.add("press");
    const up = () => ring.current?.classList.remove("press");
    const loop = () => {
      cx += (x - cx) * 0.22; cy += (y - cy) * 0.22;
      if (ring.current) ring.current.style.transform = `translate3d(${cx}px, ${cy}px, 0)`;
      raf = requestAnimationFrame(loop);
    };
    addEventListener("pointermove", move); addEventListener("pointerdown", down); addEventListener("pointerup", up);
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); removeEventListener("pointermove", move); removeEventListener("pointerdown", down); removeEventListener("pointerup", up); document.documentElement.classList.remove("has-cursor"); };
  }, []);
  return on ? <div className="cursor" ref={ring} aria-hidden><span /></div> : null;
}

// ---- intro: a scanner reads a sheet, counter to 100, then the curtain lifts (once per visit) ----
export function Preloader() {
  const [stage, setStage] = useState<"run" | "lift" | "gone">(() => (reduced() || sessionStorage.getItem("ph-intro") ? "gone" : "run"));
  const [n, setN] = useState(0);
  useEffect(() => {
    if (stage !== "run") return;
    const t0 = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - t0) / 1500);
      setN(Math.round(100 * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(tick);
      else { sessionStorage.setItem("ph-intro", "1"); setStage("lift"); setTimeout(() => setStage("gone"), 900); }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [stage]);
  if (stage === "gone") return null;
  return (
    <div className={`intro ${stage}`} aria-hidden>
      <div className="intro-sheet">
        {[...Array(5)].map((_, r) => (
          <div className="intro-row" key={r}>{["A", "B", "C", "D"].map((o, i) => <span key={o} className={`bubble ${(r * 3 + 1) % 4 === i && n > (r + 1) * 17 ? "filled" : ""}`}>{o}</span>)}</div>
        ))}
        <i className="scanline" />
      </div>
      <div className="intro-count">{String(n).padStart(3, "0")}</div>
      <div className="intro-cap">Reading the sheet</div>
    </div>
  );
}

// ---- words rise out of masks, staggered ----
export function SplitWords({ text, className, delay = 0 }: { text: string; className?: string; delay?: number }) {
  const intro = !sessionStorage.getItem("ph-intro-done");
  useEffect(() => { const t = setTimeout(() => sessionStorage.setItem("ph-intro-done", "1"), 3000); return () => clearTimeout(t); }, []);
  const base = delay + (intro ? 1.6 : 0.1);
  return (
    <span className={className} aria-label={text}>
      {text.split(" ").map((w, i, all) => (
        <span key={i} aria-hidden>
          <span className="mask"><span className="rise" style={{ animationDelay: `${base + i * 0.07}s` }}>{w}</span></span>
          {i < all.length - 1 ? " " : ""}
        </span>
      ))}
    </span>
  );
}

// ---- appears when scrolled into view ----
export function useInView<T extends HTMLElement>(threshold = 0.35) {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (!ref.current) return;
    if (reduced()) { setSeen(true); return; }
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { setSeen(true); io.disconnect(); } }, { threshold });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [threshold]);
  return [ref, seen] as const;
}
export function Reveal({ children, className = "", as = "div" }: { children: ReactNode; className?: string; as?: "div" | "section" }) {
  const [ref, seen] = useInView<HTMLDivElement>(0.2);
  const Tag = as as any;
  return <Tag ref={ref} className={`reveal ${seen ? "in" : ""} ${className}`}>{children}</Tag>;
}

// ---- numbers count to their value ----
export function CountUp({ value, format = (v: number) => v.toLocaleString("en-IN"), duration = 900 }: { value: number; format?: (v: number) => string; duration?: number }) {
  const [v, setV] = useState(reduced() ? value : 0);
  const from = useRef(0);
  useEffect(() => {
    if (reduced()) { setV(value); return; }
    const start = from.current, t0 = performance.now();
    const whole = Number.isInteger(value);
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - t0) / duration);
      let cur = start + (value - start) * (1 - Math.pow(1 - p, 3));
      if (whole) cur = Math.round(cur);
      from.current = cur; // an update arriving mid-count continues from what is on screen
      setV(cur);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, duration]);
  return <>{format(v)}</>;
}

// ---- giant marquee ----
export function Marquee({ items }: { items: string[] }) {
  const row = (k: string) => (
    <div className="mq-row" key={k} aria-hidden={k !== "a"}>
      {items.map((t, i) => <span key={i} className={i % 2 ? "outline" : ""}>{t}<i className="mq-dot" /></span>)}
    </div>
  );
  return <div className="marquee" role="marquee" aria-label={items.join(", ")}><div className="mq-track">{row("a")}{row("b")}</div></div>;
}

// ---- 3D tilt that follows the pointer (desktop only) ----
export function useTilt<T extends HTMLElement>(max = 10, base = -2.2) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || reduced() || !window.matchMedia("(pointer: fine)").matches) return;
    let raf = 0, tx = 0, ty = 0, cx = 0, cy = 0;
    const move = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      tx = ((e.clientX - (r.left + r.width / 2)) / innerWidth) * 2;
      ty = ((e.clientY - (r.top + r.height / 2)) / innerHeight) * 2;
    };
    const loop = () => {
      cx += (tx - cx) * 0.08; cy += (ty - cy) * 0.08;
      el.style.transform = `perspective(1100px) rotateX(${(-cy * max).toFixed(2)}deg) rotateY(${(cx * max).toFixed(2)}deg) rotate(${base}deg)`;
      el.style.setProperty("--gx", `${50 + cx * 30}%`); el.style.setProperty("--gy", `${50 + cy * 30}%`);
      raf = requestAnimationFrame(loop);
    };
    addEventListener("pointermove", move);
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); removeEventListener("pointermove", move); };
  }, [max, base]);
  return ref;
}

// ---- scroll progress of an element through the viewport, written to --p (0..1) ----
// No React re-render per frame: the value goes straight into a CSS variable.
export function useScrollVar<T extends HTMLElement>(mode: "through" | "enter" | "pin" | "leave" = "through") {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (reduced()) { el.style.setProperty("--p", "1"); return; }
    let raf = 0;
    const update = () => {
      raf = 0;
      const r = el.getBoundingClientRect();
      const vh = innerHeight;
      // through: 0 when the top reaches the bottom of the screen, 1 when the bottom reaches the top.
      // enter: 0 when the top reaches the bottom, 1 when the top reaches 20% from the top.
      // pin: 0 when a tall section's top reaches the top of the screen, 1 when its sticky child releases.
      const p = mode === "leave" ? -r.top / Math.max(1, r.height) : mode === "through" ? (vh - r.top) / (vh + r.height) : mode === "pin" ? -r.top / Math.max(1, r.height - vh) : (vh - r.top) / (vh * 0.8);
      el.style.setProperty("--p", String(Math.max(0, Math.min(1, p))));
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(update); };
    update();
    addEventListener("scroll", on, { passive: true });
    addEventListener("resize", on);
    return () => { removeEventListener("scroll", on); removeEventListener("resize", on); cancelAnimationFrame(raf); };
  }, [mode]);
  return ref;
}

// ---- statement whose words light up as you scroll (each word has its own threshold) ----
export function ScrubText({ text }: { text: string }) {
  const ref = useScrollVar<HTMLParagraphElement>("through");
  const words = text.split(" ");
  return (
    <p className="scrub" ref={ref} aria-label={text}>
      {words.map((w, i) => <span key={i} aria-hidden style={{ ["--i" as any]: i / words.length }}>{w} </span>)}
    </p>
  );
}

// ---- concentric progress rings ----
export function Rings({ rings, size = 360 }: { rings: { label: string; value: number; color: string }[]; size?: number }) {
  const c = size / 2;
  const [ref, seen] = useInView<HTMLDivElement>(0.3);
  return (
    <div className="rings" ref={ref} style={{ width: size }}>
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} role="img" aria-label={rings.map((r) => `${r.label} ${Math.round(r.value * 100)}%`).join(", ")}>
        {rings.map((r, i) => {
          const rad = c - 14 - i * 26;
          const len = 2 * Math.PI * rad;
          const v = seen ? Math.max(0, Math.min(1, r.value)) : 0;
          return (
            <g key={r.label} transform={`rotate(-90 ${c} ${c})`}>
              <circle cx={c} cy={c} r={rad} fill="none" stroke="rgba(255, 255, 255,.08)" strokeWidth="12" />
              <circle cx={c} cy={c} r={rad} fill="none" stroke="rgba(255, 255, 255,.18)" strokeWidth="12" strokeDasharray="2 10" />
              <circle cx={c} cy={c} r={rad} fill="none" stroke={r.color} strokeWidth="12" strokeLinecap="round"
                strokeDasharray={`${len * v} ${len}`} style={{ transition: `stroke-dasharray 1.4s cubic-bezier(.2,.8,.2,1) ${i * 0.15}s`, filter: `drop-shadow(0 0 6px ${r.color})` }} />
            </g>
          );
        })}
      </svg>
      <ul className="ring-legend">
        {rings.map((r) => <li key={r.label}><i style={{ background: r.color }} />{r.label}<b>{Math.round(r.value * 100)}%</b></li>)}
      </ul>
    </div>
  );
}


// ---- a field of answer bubbles that fill in ripples from a point (stagger grid) ----
export function BubbleField({ cols = 26, rows = 14, ox = 0.78, oy = 0.45 }: { cols?: number; rows?: number; ox?: number; oy?: number }) {
  const cells = [];
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const d = Math.hypot(c / cols - ox, (r / rows - oy) * (rows / cols));
      cells.push(<i key={`${r}-${c}`} style={{ ["--d" as any]: d.toFixed(3) }} />);
    }
  return <div className="bubble-field" aria-hidden style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>{cells}</div>;
}

// ---- text that resolves out of random characters when it comes into view ----
const GLYPHS = "ABCD0123456789";
export function Scramble({ text, className }: { text: string; className?: string }) {
  const [ref, seen] = useInView<HTMLSpanElement>(0.6);
  const [out, setOut] = useState(text);
  const done = useRef(false);
  useEffect(() => {
    if (!seen || done.current || reduced()) return;
    done.current = true;
    const t0 = performance.now(), dur = 900;
    const id = setInterval(() => {
      const k = Math.min(1, (performance.now() - t0) / dur);
      const fixed = Math.floor(k * text.length);
      setOut(text.split("").map((ch, i) => (ch === " " || i < fixed ? ch : GLYPHS[Math.floor(Math.random() * GLYPHS.length)])).join(""));
      if (k >= 1) { clearInterval(id); setOut(text); }
    }, 40);
    return () => { clearInterval(id); setOut(text); };
  }, [seen, text]);
  return <span ref={ref} className={className} aria-label={text}><span aria-hidden>{out}</span></span>;
}
