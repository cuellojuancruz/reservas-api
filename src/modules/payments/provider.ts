import { randomUUID } from "node:crypto";
import {
  InvalidWebhookSignatureError,
  MercadoPagoConfig,
  Payment,
  PaymentRefund,
  Preference,
  WebhookSignatureValidator,
} from "mercadopago";

export type ProviderPaymentStatus = "PENDING" | "APPROVED" | "REJECTED" | "REFUNDED";

export interface CheckoutRequest {
  bookingId: string;
  title: string;
  amountCents: number;
  expiresAt: Date;
  payerEmail: string;
}

export interface ProviderPayment {
  id: string;
  status: ProviderPaymentStatus;
  /** La reserva a la que corresponde (external_reference en Mercado Pago). */
  bookingId: string | null;
  amountCents: number;
}

export interface WebhookInput {
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, unknown>;
}

/**
 * Lo que la API necesita de un procesador de pagos. Hay dos implementaciones: Mercado Pago
 * de verdad y una simulada para la demo y los tests. El resto del código no sabe cuál usa.
 */
export interface PaymentProvider {
  readonly name: string;
  createCheckout(req: CheckoutRequest): Promise<{ checkoutUrl: string }>;
  /** Consulta el pago en el proveedor. Nunca se confía en lo que trae el webhook. */
  getPayment(id: string): Promise<ProviderPayment>;
  refund(paymentId: string): Promise<void>;
  /** Solo los proveedores reales reciben webhooks; el simulado no los necesita. */
  verifyWebhook?(input: WebhookInput): boolean;
}

// --- Mercado Pago ---------------------------------------------------------------------

export interface MercadoPagoOptions {
  accessToken: string;
  webhookSecret: string;
  /** URL pública de esta API, a la que Mercado Pago manda las notificaciones. */
  publicApiUrl: string;
  /** URL del frontend, a la que vuelve el comprador después de pagar. */
  webUrl: string;
}

export class MercadoPagoProvider implements PaymentProvider {
  readonly name = "mercadopago";
  readonly #preferences: Preference;
  readonly #payments: Payment;
  readonly #refunds: PaymentRefund;
  readonly #opts: MercadoPagoOptions;

  constructor(opts: MercadoPagoOptions) {
    this.#opts = opts;
    const client = new MercadoPagoConfig({ accessToken: opts.accessToken, options: { timeout: 10_000 } });
    this.#preferences = new Preference(client);
    this.#payments = new Payment(client);
    this.#refunds = new PaymentRefund(client);
  }

  async createCheckout(req: CheckoutRequest) {
    const back = `${this.#opts.webUrl}/mis-reservas?reserva=${req.bookingId}`;
    const preference = await this.#preferences.create({
      body: {
        items: [
          {
            id: req.bookingId,
            title: req.title,
            quantity: 1,
            unit_price: req.amountCents / 100,
            currency_id: "ARS",
          },
        ],
        payer: { email: req.payerEmail },
        external_reference: req.bookingId,
        notification_url: `${this.#opts.publicApiUrl}/webhooks/mercadopago`,
        back_urls: {
          success: `${back}&pago=ok`,
          pending: `${back}&pago=pendiente`,
          failure: `${back}&pago=error`,
        },
        auto_return: "approved",
        // El checkout deja de aceptar pagos cuando vence la retención del turno.
        expires: true,
        expiration_date_to: req.expiresAt.toISOString(),
      },
      requestOptions: { idempotencyKey: `checkout-${req.bookingId}` },
    });
    if (!preference.init_point) throw new Error("Mercado Pago no devolvió init_point");
    return { checkoutUrl: preference.init_point };
  }

  async getPayment(id: string): Promise<ProviderPayment> {
    const p = await this.#payments.get({ id });
    return {
      id: String(p.id),
      status: mapMercadoPagoStatus(p.status),
      bookingId: p.external_reference ?? null,
      amountCents: Math.round(Number(p.transaction_amount ?? 0) * 100),
    };
  }

  async refund(paymentId: string) {
    // Body vacío = reembolso total. La clave de idempotencia hace seguro reintentar.
    await this.#refunds.create({
      payment_id: paymentId,
      body: {},
      requestOptions: { idempotencyKey: `refund-${paymentId}` },
    });
  }

  /**
   * Valida la firma (x-signature) con el validador oficial del SDK: HMAC-SHA256 sobre
   * "id:{data.id};request-id:{x-request-id};ts:{ts};", comparado en tiempo constante. La
   * tolerancia sobre ts evita que alguien reenvíe una notificación vieja capturada.
   */
  verifyWebhook({ headers, query }: WebhookInput): boolean {
    try {
      WebhookSignatureValidator.validate({
        xSignature: headers["x-signature"],
        xRequestId: headers["x-request-id"],
        dataId: query["data.id"] as string | undefined,
        secret: this.#opts.webhookSecret,
        toleranceSeconds: 300,
      });
      return true;
    } catch (err) {
      if (err instanceof InvalidWebhookSignatureError) return false;
      throw err;
    }
  }
}

export function mapMercadoPagoStatus(status: string | undefined): ProviderPaymentStatus {
  switch (status) {
    case "approved":
      return "APPROVED";
    case "rejected":
    case "cancelled":
      return "REJECTED";
    case "refunded":
    case "charged_back":
      return "REFUNDED";
    default:
      // pending, in_process, authorized, in_mediation…
      return "PENDING";
  }
}

// --- Simulado -------------------------------------------------------------------------

/**
 * Proveedor para la demo y los tests: el "checkout" es una página de esta misma API con
 * botones para aprobar o rechazar, y los pagos viven en memoria. El resultado pasa por el
 * mismo procesamiento que una notificación real de Mercado Pago.
 */
export class SimulatedProvider implements PaymentProvider {
  readonly name = "simulated";
  readonly payments = new Map<string, ProviderPayment>();
  readonly refunded: string[] = [];
  readonly #publicApiUrl: string;

  constructor(publicApiUrl: string) {
    this.#publicApiUrl = publicApiUrl;
  }

  async createCheckout(req: CheckoutRequest) {
    return { checkoutUrl: `${this.#publicApiUrl}/pagos/simulado/${req.bookingId}` };
  }

  /** Lo que haría el comprador en el checkout: crea un pago y devuelve su id. */
  pay(bookingId: string, amountCents: number, status: ProviderPaymentStatus = "APPROVED"): string {
    const id = `sim-${randomUUID()}`;
    this.payments.set(id, { id, status, bookingId, amountCents });
    return id;
  }

  async getPayment(id: string): Promise<ProviderPayment> {
    const payment = this.payments.get(id);
    if (!payment) throw new Error(`Pago simulado ${id} no encontrado`);
    return { ...payment };
  }

  async refund(paymentId: string) {
    // Los pagos viven en memoria y se pierden si el servidor reinicia (en Render gratis, cada
    // vez que se duerme). La reserva sí guarda el pago en la base, así que la devolución de
    // un pago que ya no está en memoria se registra igual en vez de fallar.
    const payment = this.payments.get(paymentId);
    if (payment) payment.status = "REFUNDED";
    this.refunded.push(paymentId);
  }
}
