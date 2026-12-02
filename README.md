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
  ) WHERE ("status" = 'CONFIRMED');
```

- Dos reservas **confirmadas** del mismo negocio no pueden superponerse, ni siquiera parcialmente.
- `'[)'`: el fin es abierto, así un turno 10:00–10:30 y otro 10:30–11:00 pueden convivir.
- Las canceladas no cuentan, así que cancelar libera el horario.
- La API traduce la violación (`SQLSTATE 23P01`) a un `409 SLOT_TAKEN`.

Hay un test que dispara **20 requests simultáneos al mismo horario** y verifica que
exactamente uno recibe `201` y los otros 19 reciben `409`.

### 2. Idempotencia en la creación de reservas

Si el cliente pierde la respuesta por un corte de red y reintenta, no debería quedar con
dos reservas. `POST /bookings` acepta un header `Idempotency-Key`:

- Mismo key y mismos datos: devuelve la reserva original (`200` + `Idempotent-Replayed: true`).
- Mismo key con otros datos: `422 IDEMPOTENCY_KEY_REUSED`.
- Dos requests en paralelo con el mismo key: un índice único `(customerId, idempotencyKey)`
  hace que gane uno solo, y el otro devuelve la misma reserva.

### 3. Zonas horarias y horario de verano

Los horarios de atención se guardan en **hora local del negocio** (por ejemplo "lunes de 9:00
a 13:00") junto con su zona IANA. Las reservas se guardan en UTC (`timestamptz`).
La conversión usa Luxon fijando la hora de pared, no sumando minutos, así los días con
cambio de horario (DST) no corren los turnos una hora. Hay un test específico para esto.

### 4. Validación de punta a punta con un solo esquema

Cada ruta define su body, params, query y respuesta con **Zod**. Ese mismo esquema:
- valida el request (400 con detalle de cada campo),
- filtra la respuesta, así nunca se filtra un `passwordHash` por error,
- genera la documentación **OpenAPI** en `/docs`.

### 5. Listo para producción

| Aspecto           | Implementación                                                        |
| ----------------- | --------------------------------------------------------------------- |
| Autenticación     | JWT con roles `CUSTOMER`, `OWNER`, `ADMIN`                            |
| Autorización      | Un dueño solo administra sus negocios; un cliente solo sus reservas   |
| Rate limiting     | 100 req/min global, 5 req/min en `/auth/login`                        |
| Seguridad         | Helmet, bcrypt, login con tiempo constante (no permite enumerar emails) |
| Logs              | Pino estructurado, `x-request-id` por request, `Authorization` redactado |
| Errores           | Formato uniforme `{ error: { code, message } }`                       |
| Config            | Variables de entorno validadas al arrancar (falla rápido)             |
| Health check      | `GET /health` verifica la conexión a la base                          |
| Apagado           | Cierre ordenado ante `SIGTERM`                                        |
| Docker            | Imagen multi-stage, usuario sin privilegios, `HEALTHCHECK`            |
| CI                | GitHub Actions: lint, typecheck, tests contra Postgres real y build Docker |

---

## Endpoints

| Método | Ruta                               | Acceso        | Descripción                         |
| ------ | ---------------------------------- | ------------- | ----------------------------------- |
| POST   | `/auth/register`                   | Público       | Registro (cliente o dueño)          |
| POST   | `/auth/login`                      | Público       | Devuelve un JWT                     |
| GET    | `/auth/me`                         | Autenticado   | Perfil                              |
| GET    | `/businesses`                      | Público       | Listar negocios                     |
| POST   | `/businesses`                      | Dueño         | Crear negocio                       |
| GET    | `/me/businesses`                   | Dueño         | Mis negocios con servicios y horarios |
| GET    | `/businesses/:slug`                | Público       | Negocio, servicios y horarios       |
| POST   | `/businesses/:id/services`         | Dueño         | Agregar servicio                    |
| PATCH  | `/businesses/:id/services/:sid`    | Dueño         | Editar o desactivar servicio        |
| PUT    | `/businesses/:id/availability`     | Dueño         | Definir horarios de atención        |
| GET    | `/businesses/:id/bookings`         | Dueño         | Agenda del negocio                  |
| GET    | `/services/:id/availability?date=` | Público       | Horarios libres de un día           |
| POST   | `/bookings`                        | Autenticado   | Reservar (acepta `Idempotency-Key`) |
| GET    | `/me/bookings`                     | Autenticado   | Mis reservas                        |
| POST   | `/bookings/:id/cancel`             | Cliente/Dueño | Cancelar                            |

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
prisma/
  schema.prisma
  migrations/            # incluye la exclusion constraint en SQL
test/                    # unit + integración
```

## Próximos pasos

- Recordatorios por email y WhatsApp 24 h antes, con una cola (BullMQ + Redis).
- Seña con Mercado Pago, con webhooks idempotentes y verificación de firma.
- Varios profesionales por negocio (la constraint pasa a ser por `staffId`).
- Métricas Prometheus y trazas OpenTelemetry.
