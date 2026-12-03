import Fastify, { type FastifyServerOptions } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type { Db } from "./db.js";
import authPlugin from "./plugins/auth.js";
import { AppError } from "./lib/errors.js";
import { authRoutes } from "./modules/auth/routes.js";
import { businessRoutes } from "./modules/businesses/routes.js";
import { bookingRoutes } from "./modules/bookings/routes.js";
import type { PaymentsDeps } from "./modules/bookings/service.js";
import { paymentRoutes } from "./modules/payments/routes.js";

declare module "fastify" {
  interface FastifyInstance {
    db: Db;
    payments: PaymentsDeps;
  }
}

export interface AppOptions {
  db: Db;
  jwtSecret: string;
  /** Proveedor de pagos para las señas (Mercado Pago o el simulado). */
  payments: PaymentsDeps;
  /** URL del frontend, a la que vuelve el cliente después de pagar. */
  webUrl: string;
  logger?: FastifyServerOptions["logger"];
  /** Desactivar en tests para no tener que esperar ventanas de rate limit. */
  rateLimit?: boolean;
  /**
   * Detrás de un proxy (Render, Fly, un load balancer) la IP real del cliente
   * llega en X-Forwarded-For. Sin esto, el rate limit vería a todos los usuarios
   * como la misma IP: la del proxy.
   */
  trustProxy?: boolean;
}

export async function buildApp(opts: AppOptions) {
  const app = Fastify({
    logger: opts.logger ?? false,
    trustProxy: opts.trustProxy ?? false,
    // Cada request lleva un id que aparece en todos sus logs; se respeta el que mande un proxy.
    requestIdHeader: "x-request-id",
    genReqId: () => crypto.randomUUID(),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("db", opts.db);
  app.decorate("payments", opts.payments);

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors);
  await app.register(rateLimit, {
    global: opts.rateLimit ?? true,
    max: 100,
    timeWindow: "1 minute",
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      error: { code: "RATE_LIMITED", message: `Demasiadas solicitudes. Reintentá en ${ctx.after}` },
    }),
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: "Reservas API",
        description:
          "API de turnos y reservas para negocios, sin doble reserva garantizado por la base de datos.",
        version: "0.1.0",
      },
      components: {
        securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
      },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  await app.register(authPlugin, { secret: opts.jwtSecret });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "Datos inválidos",
          details: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
        },
      });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      // Errores de Fastify o plugins (JSON mal formado, rate limit, etc.).
      const body = (err as { error?: unknown }).error
        ? err
        : {
            error: {
              code: (err as { code?: string }).code ?? "BAD_REQUEST",
              message: (err as Error).message,
            },
          };
      return reply.code(status).send(body);
    }
    req.log.error({ err }, "Error no controlado");
    return reply.code(500).send({ error: { code: "INTERNAL", message: "Error interno del servidor" } });
  });

  app.setNotFoundHandler((req, reply) =>
    reply
      .code(404)
      .send({ error: { code: "ROUTE_NOT_FOUND", message: `${req.method} ${req.url} no existe` } }),
  );

  // Quien abra la URL raíz (por ejemplo desde el CV) cae directo en la documentación interactiva.
  app.get("/", { schema: { hide: true } }, (_req, reply) => reply.redirect("/docs"));

  app.get(
    "/health",
    { schema: { tags: ["health"], summary: "Estado del servicio y la base" } },
    async (_req, reply) => {
      try {
        await app.db.$queryRaw`SELECT 1`;
        return { status: "ok" };
      } catch {
        return reply.code(503).send({ status: "degraded", db: "unreachable" });
      }
    },
  );

  await app.register(authRoutes);
  await app.register(businessRoutes);
  await app.register(bookingRoutes);
  await app.register(paymentRoutes, { webUrl: opts.webUrl });

  return app;
}
