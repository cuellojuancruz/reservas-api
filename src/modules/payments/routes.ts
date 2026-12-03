import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { AppError } from "../../lib/errors.js";
import { effectiveStatus } from "../bookings/dto.js";
import { SimulatedProvider } from "./provider.js";
import { processPayment } from "./service.js";

export interface PaymentRoutesOptions {
  /** URL del frontend, a la que vuelve el cliente desde el checkout simulado. */
  webUrl: string;
}

export const paymentRoutes: FastifyPluginAsyncZod<PaymentRoutesOptions> = async (app, opts) => {
  const { provider } = app.payments;

  /**
   * Notificaciones de Mercado Pago. Se valida la firma y se toma solo el id: el estado y el
   * monto se consultan a la API de Mercado Pago. Si el procesamiento falla se responde 500 y
   * Mercado Pago reintenta; como processPayment es idempotente, reintentar es seguro.
   */
  app.post(
    "/webhooks/mercadopago",
    {
      // Mercado Pago no respeta nuestro rate limit; las notificaciones no se deben perder.
      config: { rateLimit: false },
      schema: {
        tags: ["payments"],
        summary: "Webhook de Mercado Pago (notificaciones de pagos)",
        description: "Requiere firma válida en `x-signature`. Solo procesa notificaciones de tipo `payment`.",
        querystring: z.looseObject({ "data.id": z.string().optional(), type: z.string().optional() }),
        response: { 200: z.object({ received: z.boolean(), outcome: z.string().optional() }) },
      },
    },
    async (req) => {
      if (!provider.verifyWebhook) {
        throw new AppError(404, "ROUTE_NOT_FOUND", "Los webhooks no están habilitados con este proveedor");
      }
      if (!provider.verifyWebhook({ headers: req.headers, query: req.query })) {
        req.log.warn("Webhook con firma inválida");
        throw new AppError(401, "INVALID_SIGNATURE", "Firma del webhook inválida");
      }

      const body = (req.body ?? {}) as { type?: string; data?: { id?: unknown } };
      const type = req.query.type ?? body.type;
      const paymentId = req.query["data.id"];
      if (type !== "payment" || !paymentId) return { received: true };

      const outcome = await processPayment(app.db, provider, paymentId, req.log);
      req.log.info({ paymentId, outcome }, "Webhook de pago procesado");
      return { received: true, outcome };
    },
  );

  if (provider instanceof SimulatedProvider) {
    await app.register(simulatedCheckoutRoutes, { provider, webUrl: opts.webUrl });
  }
};

/**
 * Checkout de demostración: reemplaza a la página de Mercado Pago cuando no hay credenciales.
 * El "pago" pasa por el mismo processPayment que una notificación real.
 */
const simulatedCheckoutRoutes: FastifyPluginAsyncZod<{
  provider: SimulatedProvider;
  webUrl: string;
}> = async (app, { provider, webUrl }) => {
  // Los formularios HTML mandan application/x-www-form-urlencoded. Solo en este plugin.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(body as string))),
  );

  const params = z.object({ bookingId: z.uuid() });

  app.get("/pagos/simulado/:bookingId", { schema: { hide: true, params } }, async (req, reply) => {
    const booking = await app.db.booking.findUnique({
      where: { id: req.params.bookingId },
      include: { service: { select: { name: true } }, business: { select: { name: true } } },
    });
    if (!booking || booking.depositCents == null) {
      return reply
        .code(404)
        .type("text/html")
        .send(page("Pago no encontrado", "<p>Esta seña no existe.</p>"));
    }

    const status = effectiveStatus(booking);
    const amount = formatArs(booking.depositCents);
    const back = `${webUrl}/mis-reservas?reserva=${booking.id}`;
    let content: string;
    if (status === "PENDING_PAYMENT") {
      const minutes = Math.max(1, Math.ceil((booking.expiresAt!.getTime() - Date.now()) / 60_000));
      content = `
          <p class="amount">${amount}</p>
          <p>Seña de <strong>${escapeHtml(booking.service.name)}</strong> en <strong>${escapeHtml(booking.business.name)}</strong>.</p>
          <p class="muted">El horario queda retenido ${minutes} min más.</p>
          <form method="post">
            <button name="resultado" value="aprobado">Pagar ${amount}</button>
            <button name="resultado" value="rechazado" class="secondary">Simular pago rechazado</button>
          </form>`;
    } else {
      const why =
        status === "CONFIRMED"
          ? "Esta seña ya está pagada."
          : status === "EXPIRED"
            ? "El plazo para pagar esta seña venció y el horario se liberó."
            : "La reserva fue cancelada.";
      content = `<p>${why}</p>`;
    }
    return reply
      .type("text/html")
      .send(page("Pagar seña", `${content}<p><a href="${escapeHtml(back)}">Volver a mis reservas</a></p>`));
  });

  app.post(
    "/pagos/simulado/:bookingId",
    {
      schema: {
        hide: true,
        params,
        body: z.object({ resultado: z.enum(["aprobado", "rechazado"]) }),
      },
    },
    async (req, reply) => {
      const booking = await app.db.booking.findUnique({ where: { id: req.params.bookingId } });
      if (!booking || booking.depositCents == null)
        throw new AppError(404, "NOT_FOUND", "Pago no encontrado");

      const approved = req.body.resultado === "aprobado";
      const paymentId = provider.pay(booking.id, booking.depositCents, approved ? "APPROVED" : "REJECTED");
      const outcome = await processPayment(app.db, provider, paymentId, req.log);

      const result = outcome === "confirmed" || outcome === "already_confirmed" ? "ok" : "error";
      return reply.redirect(`${webUrl}/mis-reservas?reserva=${booking.id}&pago=${result}`, 303);
    },
  );
};

const formatArs = (cents: number) =>
  new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(cents / 100);

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(title: string, body: string) {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · modo demo</title>
<style>
  body { font-family: system-ui, sans-serif; background: #f4f4f5; margin: 0; display: grid; place-items: center; min-height: 100vh; color: #18181b; }
  main { background: white; border-radius: 12px; padding: 2rem; max-width: 380px; width: calc(100% - 2rem); box-shadow: 0 1px 3px rgb(0 0 0 / .1); }
  .badge { display: inline-block; background: #fef3c7; color: #92400e; font-size: .8rem; font-weight: 600; padding: .2rem .6rem; border-radius: 999px; }
  .amount { font-size: 2rem; font-weight: 700; margin: .5rem 0; }
  .muted { color: #71717a; font-size: .9rem; }
  form { display: grid; gap: .5rem; margin-top: 1.5rem; }
  button { font: inherit; padding: .75rem; border-radius: 8px; border: 0; background: #2563eb; color: white; font-weight: 600; cursor: pointer; }
  button.secondary { background: #e4e4e7; color: #18181b; }
  a { color: #2563eb; }
</style>
</head>
<body><main>
  <span class="badge">Modo demo · no se cobra nada</span>
  <h1>${title}</h1>
  ${body}
  <p class="muted">Checkout simulado: en producción esta página es la de Mercado Pago.</p>
</main></body>
</html>`;
}
