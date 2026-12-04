import type { NextFunction, Request, Response } from "express";
import type { Authed } from "./auth.js";

// One admin rule for every route and router (the copies had drifted: feedback's treated a missing user as admin and
// caused FEEDBACK-403's shape of bug). Type-only imports, so the root apply CLI that loads camerasetup.ts stays small.

/**
 * A signed-in admin, or anyone on an install with sign-in off (`auth` absent). It looks at the install, never at a
 * missing user, so a route mounted ahead of requireSession by mistake fails closed.
 */
export const isAdmin = (auth: unknown, req: Request) => !auth || !!(req as Authed).user?.admin;

/** Middleware: on to the route for an admin (`admin(req)`), else 403 with `error`. */
export const adminOnly =
  (admin: (req: Request) => boolean, error: string) =>
  (req: Request, res: Response, next: NextFunction) =>
    admin(req) ? next() : void res.status(403).json({ error });
