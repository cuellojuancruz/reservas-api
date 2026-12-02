#!/bin/sh
# Arranque del contenedor: migraciones -> (datos de demo opcionales) -> servidor.
set -e

echo "Aplicando migraciones..."
node_modules/.bin/prisma migrate deploy

if [ "$SEED_DEMO" = "true" ]; then
  echo "Cargando datos de demo..."
  node dist/scripts/seed.js
fi

# exec: el servidor pasa a ser el PID 1 y recibe SIGTERM para el apagado ordenado.
exec node dist/server.js
