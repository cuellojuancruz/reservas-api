import bcrypt from "bcryptjs";
import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { AppError, conflict, prismaCode } from "../../lib/errors.js";

const userDto = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  role: z.enum(["ADMIN", "OWNER", "CUSTOMER"]),
});

const credentials = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(128),
});

// Hash fijo para comparar cuando el usuario no existe: el login tarda lo mismo
// exista o no el email, así no se puede usar el tiempo de respuesta para enumerar cuentas.
const DUMMY_HASH = bcrypt.hashSync("dummy-password-for-timing", 10);

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/auth/register",
    {
      schema: {
        tags: ["auth"],
        summary: "Registrar usuario (cliente o dueño de negocio)",
        body: credentials.extend({
          name: z.string().min(1).max(100),
          role: z.enum(["OWNER", "CUSTOMER"]).default("CUSTOMER"),
        }),
        response: { 201: z.object({ user: userDto, token: z.string() }) },
      },
    },
    async (req, reply) => {
      const { email, password, name, role } = req.body;
      try {
        const user = await app.db.user.create({
          data: { email, name, role, passwordHash: await bcrypt.hash(password, 10) },
        });
        const token = app.jwt.sign({ sub: user.id, role: user.role });
        return reply.code(201).send({ user, token });
      } catch (err) {
        if (prismaCode(err) === "P2002") throw conflict("EMAIL_TAKEN", "Ese email ya está registrado");
        throw err;
      }
    },
  );

  app.post(
    "/auth/login",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Iniciar sesión y obtener un JWT",
        body: credentials,
        response: { 200: z.object({ token: z.string() }) },
      },
    },
    async (req) => {
      const user = await app.db.user.findUnique({ where: { email: req.body.email } });
      const ok = await bcrypt.compare(req.body.password, user?.passwordHash ?? DUMMY_HASH);
      if (!user || !ok) throw new AppError(401, "INVALID_CREDENTIALS", "Email o contraseña incorrectos");
      return { token: app.jwt.sign({ sub: user.id, role: user.role }) };
    },
  );

  app.get(
    "/auth/me",
    {
      onRequest: [app.authenticate],
      schema: {
        tags: ["auth"],
        summary: "Usuario autenticado",
        security: [{ bearerAuth: [] }],
        response: { 200: userDto },
      },
    },
    async (req) => app.db.user.findUniqueOrThrow({ where: { id: req.user.sub } }),
  );
};
