import fp from "fastify-plugin";
import fastifyJwt from "@fastify/jwt";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError, forbidden } from "../lib/errors.js";

export type Role = "ADMIN" | "OWNER" | "CUSTOMER";

export interface AuthUser {
  sub: string;
  role: Role;
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: AuthUser;
    user: AuthUser;
  }
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireRole: (...roles: Role[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

export default fp<{ secret: string }>(async (app, opts) => {
  await app.register(fastifyJwt, { secret: opts.secret, sign: { expiresIn: "1h" } });

  app.decorate("authenticate", async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw new AppError(401, "UNAUTHORIZED", "Token ausente o inválido");
    }
  });

  app.decorate("requireRole", (...roles: Role[]) => async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw new AppError(401, "UNAUTHORIZED", "Token ausente o inválido");
    }
    if (!roles.includes(req.user.role)) throw forbidden();
  });
});
