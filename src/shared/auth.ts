import jwt from "jsonwebtoken";
import type { Request, Response, NextFunction } from "express";
import { config } from "./config.js";

// Roles: candidate (sub = applicant id), controller (exam admin), finance,
// expert (answer keys), hub (scanning agency), department.
export type Role = "candidate" | "controller" | "finance" | "expert" | "hub" | "department";
export type Principal = { sub: string; role: Role };

export const signToken = (p: Principal, ttl = "12h") => jwt.sign(p, config.jwtSecret, { expiresIn: ttl as any });

export function auth(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const h = req.header("authorization");
    if (!h?.startsWith("Bearer ")) return res.status(401).json({ error: "missing token" });
    try {
      const p = jwt.verify(h.slice(7), config.jwtSecret) as Principal;
      if (roles.length && !roles.includes(p.role)) return res.status(403).json({ error: "forbidden" });
      (req as any).principal = p;
      next();
    } catch {
      res.status(401).json({ error: "invalid token" });
    }
  };
}

export const principal = (req: Request) => (req as any).principal as Principal;

// Invariant 10: a candidate may only see their own data.
export function sameCandidate(req: Request, candidateId: string) {
  const p = principal(req);
  return p.role !== "candidate" || p.sub === candidateId;
}
