# Reservas API

API REST de turnos y reservas para negocios (peluquerías, consultorios, talleres).
Hecha con **Node.js, TypeScript, Fastify, PostgreSQL y Prisma**.

El foco del proyecto es resolver bien los problemas que aparecen cuando una API de
reservas recibe tráfico real: **dos personas reservando el mismo horario al mismo tiempo,
reintentos de red, zonas horarias y permisos**.

[![CI](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)

### 🔗 Demo en vivo: **[reservas-api-ufbw.onrender.com/docs](https://reservas-api-ufbw.onrender.com/docs)**

Probala desde la documentación interactiva: hacé login en `POST /auth/login` con
`cliente@demo.com` / `password123`, tocá **Authorize** y pegá el token.

**Frontend:** la app web que consume esta API está en
[turnero-juancruz.vercel.app](https://turnero-juancruz.vercel.app)
([repo](https://github.com/cuellojuancruz/reservas-web)).

> Corre en el plan gratuito de Render: si estuvo inactiva, el primer request puede tardar
> unos 30–50 segundos mientras se despierta.

---

## Decisiones técnicas destacadas

### 1. Sin doble reserva, garantizado por la base de datos

El enfoque ingenuo, "consulto si el horario está libre y después inserto", tiene una
condición de carrera: dos requests pueden consultar a la vez, ver el horario libre y
reservar los dos.

Acá la garantía está en PostgreSQL, con una **exclusion constraint** sobre rangos de tiempo:

```sql
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_no_overlap"
  EXCLUDE USING gist (
    "businessId" WITH =,
    tstzrange("startsAt", "endsAt", '[)') WITH &&
  ) WHERE ("status" IN ('CONFIRMED', 'PENDING_PAYMENT'));
```

- Dos reservas activas del mismo negocio no pueden superponerse, ni siquiera parcialmente.
  "Activa" es confirmada o esperando el pago de la seña (ver punto 3).
- `'[)'`: el fin es abierto, así un turno 10:00–10:30 y otro 10:30–11:00 pueden convivir.
- Las canceladas y vencidas no cuentan, así que cancelar libera el horario.
- La API traduce la violación (`SQLSTATE 23P01`) a un `409 SLOT_TAKEN`.

Hay un test que dispara **20 requests simultáneos al mismo horario** y verifica que
exactamente uno recibe `201` y los otros 19 reciben `409`.

Ese test encontró un problema sutil: con una exclusion constraint, dos inserciones que chocan
pueden quedar esperándose una a la otra. Postgres resuelve ese deadlock abortando una por
segundo (`deadlock_timeout`), así que 20 requests a la vez tardaban ~20 s y algunos
terminaban en `500`. La solución fue un `pg_advisory_xact_lock` por negocio dentro de la
transacción: las reservas de un mismo negocio entran en fila y cada una ve la anterior ya
confirmada. La garantía sigue siendo la constraint; el lock solo evita la espera.

### 2. Idempotencia en la creación de reservas

Si el cliente pierde la respuesta por un corte de red y reintenta, no debería quedar con
dos reservas. `POST /bookings` acepta un header `Idempotency-Key`:

- Mismo key y mismos datos: devuelve la reserva original (`200` + `Idempotent-Replayed: true`).
- Mismo key con otros datos: `422 IDEMPOTENCY_KEY_REUSED`.
- Dos requests en paralelo con el mismo key: un índice único `(customerId, idempotencyKey)`
  hace que gane uno solo, y el otro devuelve la misma reserva.

### 3. Seña con Mercado Pago

Un servicio puede pedir seña. Al reservarlo, la reserva nace `PENDING_PAYMENT`: **retiene el
horario 15 minutos** y devuelve la URL del checkout (Checkout Pro). Cuando el pago se aprueba
pasa a `CONFIRMED`; si no se paga a tiempo, a `EXPIRED` y el horario se libera.

Lo difícil de los pagos no es cobrar sino los casos raros. El procesamiento
([`payments/service.ts`](src/modules/payments/service.ts)) está pensado para ellos:

- **No se confía en el webhook.** Se valida la firma `x-signature` (HMAC-SHA256 con tolerancia
  de tiempo contra replays) y de la notificación solo se usa el id: el estado, el monto y la
  reserva se consultan a la API de Mercado Pago.
- **Idempotente.** Mercado Pago reintenta y puede mandar varias notificaciones del mismo pago.
  Procesar dos veces lo mismo no confirma, cobra ni devuelve dos veces; si el procesamiento
  falla se responde `500` y Mercado Pago reintenta.
- **Pago tardío.** Si alguien paga después de que venció la retención y otra persona ya tomó
  el horario, la exclusion constraint rechaza la confirmación y **la seña se devuelve sola**.
  Si el horario sigue libre, se confirma igual.
- **Pago duplicado** (dos pestañas): el segundo se devuelve. **Pago menor a la seña:** no confirma.
- **Cancelación:** si cancela el negocio, la seña se devuelve siempre; si cancela el cliente,
  solo con 24 h o más de anticipación.
- **Si Mercado Pago no responde** al crear el checkout, la reserva se cancela (`502`) en vez de
  dejar el horario retenido 15 minutos sin forma de pagar.

Sin credenciales, la API usa un **proveedor simulado** con la misma interfaz: el "checkout" es
una página de la propia API, marcada como modo demo, con botones para aprobar o rechazar. El
pago pasa por exactamente el mismo `processPayment`. Así funciona la demo en vivo y así
corren los tests; el webhook real también tiene tests con firmas válidas, inválidas y vencidas.

<p align="center">
  <img src="docs/sena-checkout.png" width="300" alt="Checkout simulado de la seña" />
  &nbsp;
  <img src="docs/sena-mis-reservas.png" width="520" alt="Reservas del cliente: una con la seña pagada y otra pendiente" />
</p>

<p align="center"><sub>Checkout simulado de la demo y cómo lo ve el cliente en el
<a href="https://github.com/cuellojuancruz/reservas-web">frontend</a>.</sub></p>

### 4. Zonas horarias y horario de verano

Los horarios de atención se guardan en **hora local del negocio** (por ejemplo "lunes de 9:00
a 13:00") junto con su zona IANA. Las reservas se guardan en UTC (`timestamptz`).
La conversión usa Luxon fijando la hora de pared, no sumando minutos, así los días con
cambio de horario (DST) no corren los turnos una hora. Hay un test específico para esto.

### 5. Validación de punta a punta con un solo esquema

Cada ruta define su body, params, query y respuesta con **Zod**. Ese mismo esquema:

- valida el request (400 con detalle de cada campo),
- filtra la respuesta, así nunca se filtra un `passwordHash` por error,
- genera la documentación **OpenAPI** en `/docs`.

### 6. Listo para producción

| Aspecto       | Implementación                                                             |
| ------------- | -------------------------------------------------------------------------- |
| Autenticación | JWT con roles `CUSTOMER`, `OWNER`, `ADMIN`                                 |
| Autorización  | Un dueño solo administra sus negocios; un cliente solo sus reservas        |
| Rate limiting | 100 req/min global, 5 req/min en `/auth/login`                             |
| Seguridad     | Helmet, bcrypt, login con tiempo constante (no permite enumerar emails)    |
| Logs          | Pino estructurado, `x-request-id` por request, `Authorization` redactado   |
| Errores       | Formato uniforme `{ error: { code, message } }`                            |
| Config        | Variables de entorno validadas al arrancar (falla rápido)                  |
| Health check  | `GET /health` verifica la conexión a la base                               |
| Apagado       | Cierre ordenado ante `SIGTERM`                                             |
| Docker        | Imagen multi-stage, usuario sin privilegios, `HEALTHCHECK`                 |
| CI            | GitHub Actions: lint, typecheck, tests contra Postgres real y build Docker |

---

## Endpoints

| Método | Ruta                               | Acceso        | Descripción                                    |
| ------ | ---------------------------------- | ------------- | ---------------------------------------------- |
| POST   | `/auth/register`                   | Público       | Registro (cliente o dueño)                     |
| POST   | `/auth/login`                      | Público       | Devuelve un JWT                                |
| GET    | `/auth/me`                         | Autenticado   | Perfil                                         |
| GET    | `/businesses`                      | Público       | Listar negocios                                |
| POST   | `/businesses`                      | Dueño         | Crear negocio                                  |
| GET    | `/me/businesses`                   | Dueño         | Mis negocios con servicios y horarios          |
| GET    | `/businesses/:slug`                | Público       | Negocio, servicios y horarios                  |
| POST   | `/businesses/:id/services`         | Dueño         | Agregar servicio                               |
| PATCH  | `/businesses/:id/services/:sid`    | Dueño         | Editar o desactivar servicio                   |
| PUT    | `/businesses/:id/availability`     | Dueño         | Definir horarios de atención                   |
| GET    | `/businesses/:id/bookings`         | Dueño         | Agenda del negocio                             |
| GET    | `/services/:id/availability?date=` | Público       | Horarios libres de un día                      |
| POST   | `/bookings`                        | Autenticado   | Reservar (acepta `Idempotency-Key`)            |
| GET    | `/me/bookings`                     | Autenticado   | Mis reservas                                   |
| GET    | `/bookings/:id`                    | Cliente/Dueño | Ver una reserva y el estado de la seña         |
| POST   | `/bookings/:id/cancel`             | Cliente/Dueño | Cancelar (devuelve la seña según la política)  |
| POST   | `/webhooks/mercadopago`            | Mercado Pago  | Notificaciones de pago, con firma              |
| GET    | `/pagos/simulado/:id`              | Público       | Checkout de demo (solo sin credenciales de MP) |

La documentación interactiva está en **`http://localhost:3000/docs`**.

---

## Cómo correrlo

Requisitos: Node 22+, pnpm y Docker.

```bash
pnpm install
cp .env.example .env
docker compose up -d db      # Postgres (crea también la base de tests)
pnpm db:deploy               # aplica migraciones
pnpm db:seed                 # datos de ejemplo
pnpm dev                     # http://localhost:3000/docs
```

Usuarios de ejemplo: `duenio@demo.com` y `cliente@demo.com`, con contraseña `password123`.

### Tests

```bash
pnpm test
```

Son tests de integración contra un PostgreSQL real (la base `reservas_test`), no contra
mocks: la parte más importante del sistema, la exclusion constraint, solo se puede probar así.

### Todo en Docker

```bash
docker compose --profile full up --build
```

Al arrancar, el contenedor aplica las migraciones pendientes, carga los datos de demo si
`SEED_DEMO=true` y levanta el servidor (ver [`docker/start.sh`](docker/start.sh)).

### Deploy (Render + Neon)

El repo incluye un [`render.yaml`](render.yaml) (Blueprint de Render):

1. Crear una base PostgreSQL en [Neon](https://neon.tech) y copiar su connection string.
2. En Render: **New → Blueprint** y elegir este repo.
3. Pegar la connection string en `DATABASE_URL`. `JWT_SECRET` lo genera Render.

Cada push a `main` dispara un nuevo deploy. `TRUST_PROXY=true` hace que el rate limit use
la IP real del cliente y no la del proxy de Render.

**Pagos.** Por defecto `PAYMENTS_PROVIDER=simulated`. Para cobrar con Mercado Pago:

| Variable               | Valor                                                                  |
| ---------------------- | ---------------------------------------------------------------------- |
| `PAYMENTS_PROVIDER`    | `mercadopago`                                                          |
| `MP_ACCESS_TOKEN`      | Access token de la aplicación (en pruebas, el de una cuenta de prueba) |
| `MP_WEBHOOK_SECRET`    | Clave secreta de **Webhooks** en el panel de la aplicación             |
| `PUBLIC_API_URL`       | URL pública de la API: ahí llegan los webhooks                         |
| `WEB_URL`              | URL del frontend: a donde vuelve el cliente después de pagar           |
| `PAYMENT_HOLD_MINUTES` | Minutos de retención del horario (15 por defecto)                      |

En el panel de Mercado Pago, la URL de webhooks es `PUBLIC_API_URL/webhooks/mercadopago`
con el evento **Pagos**.

---

## Estructura

```
src/
  app.ts                 # arma la app: plugins, errores, docs, rutas
  server.ts              # arranque y apagado ordenado
  config.ts              # variables de entorno validadas con Zod
  db.ts                  # cliente Prisma con driver adapter de pg
  plugins/auth.ts        # JWT y control de roles
  lib/errors.ts          # errores de dominio y mapeo de errores de Postgres
  modules/
    auth/                # registro, login, perfil
    businesses/          # negocios, servicios, horarios, agenda
    bookings/
      availability.ts    # cálculo de turnos libres (función pura, testeada aparte)
      service.ts         # reglas de negocio de reservas
      routes.ts
    payments/
      provider.ts        # Mercado Pago y proveedor simulado, misma interfaz
      service.ts         # procesamiento idempotente de pagos, devoluciones, vencimientos
      routes.ts          # webhook firmado y checkout de demo
prisma/
  schema.prisma
  migrations/            # incluye la exclusion constraint en SQL
test/                    # unit + integración
```

## Próximos pasos

- Recordatorios por email y WhatsApp 24 h antes, con una cola (BullMQ + Redis).
- Varios profesionales por negocio (la constraint pasa a ser por `staffId`).
- Métricas Prometheus y trazas OpenTelemetry.

## Sobre el desarrollo

Lo desarrollé con asistencia de IA (Claude Code). Las decisiones de diseño son mías, y las
justificaciones de esta página también: la doble reserva resuelta en la base de datos, la
idempotencia, el flujo de la seña y los reembolsos. Cada cambio lo revisé, lo probé y lo
mantengo yo.
