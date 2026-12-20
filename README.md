# Galaxy Invaders · Servidor online

Sirve el juego y guarda en una base de datos SQLite las cuentas, el progreso de cada jugador (para seguir en cualquier dispositivo) y el ranking mundial.
No necesita instalar nada más que **Node 22.5 o superior** (sin dependencias).

## Probarlo en tu ordenador
```
node server.js
```
Abre http://localhost:3000. La base de datos se crea sola en `data/galaxy.db` (se incluye una vacía).

## Opción gratuita para siempre: Render + Neon
Render (plan gratuito) ejecuta el servidor, que se duerme tras 15 min sin visitas y tarda cerca de 1 min en despertar. Los datos viven en una base de datos PostgreSQL gratuita de Neon, que no caduca.
1. En neon.com crea una cuenta y un proyecto. Copia la *connection string* (empieza por `postgresql://`).
2. Sube esta carpeta a un repositorio de GitHub.
3. En render.com: **New + → Blueprint** (o *Web Service* con Docker) sobre ese repositorio. Pega la cadena de Neon en la variable `DATABASE_URL`.
4. La dirección `https://....onrender.com` es la URL del juego. Las tablas se crean solas la primera vez.

Con `DATABASE_URL` el servidor usa PostgreSQL; sin ella, un archivo SQLite local (`data/galaxy.db`, que se borra en alojamientos sin disco permanente).
Para llevarte los datos: `curl -H "x-admin-key: TU_CLAVE" https://TU-URL/api/admin/exportar -o galaxy-export.json`, o desde la consola de Neon.

## Otras opciones (SQLite con disco)
Necesitas un alojamiento que ejecute Node y conserve un disco. Ejemplos (todos tienen plan gratuito o barato):

- **Render / Railway / Fly.io**: sube esta carpeta a un repositorio de GitHub y crea un servicio web con el `Dockerfile` incluido (o con `node server.js`). Añade un **disco persistente** montado en `/data` y estas variables:
  - `DB_PATH=/data/galaxy.db`
  - `TRUST_PROXY=1`
  - `ADMIN_KEY=` una clave larga y secreta tuya
- **VPS propio**: `PORT=80 ADMIN_KEY=... node server.js` detrás de Nginx/Caddy con HTTPS.

Sin disco persistente, los planes gratuitos borran la base de datos en cada reinicio. Usa siempre HTTPS: las contraseñas viajan al servidor.
La dirección que te dé el alojamiento es la URL que compartes con los jugadores.

## Quedarte con la base de datos
Con `ADMIN_KEY` definida:
```
curl -H "x-admin-key: TU_CLAVE" https://TU-URL/api/admin/db      -o galaxy.db            # copia completa de SQLite
curl -H "x-admin-key: TU_CLAVE" https://TU-URL/api/admin/exportar -o galaxy-export.json   # JSON legible, sin contraseñas
curl -X DELETE -H "x-admin-key: TU_CLAVE" https://TU-URL/api/admin/jugador/NOMBRE        # borrar a un tramposo
```
`schema.sql` describe las tablas: `usuarios`, `sesiones`, `guardados` y `partidas`. Las contraseñas se guardan con scrypt y sal; nunca en claro. Haz copias de `galaxy.db` con regularidad.

## Qué hace y qué no
- El progreso se sincroniza solo (al guardar, al cerrar y al volver a la pestaña). Si juegas en dos dispositivos a la vez, se conserva el perfil con más progreso y se unen los récords.
- El juego se ejecuta en el navegador del jugador, así que **el ranking se puede falsificar** con las herramientas del navegador. El servidor descarta puntuaciones imposibles y limita el ritmo de envíos, pero no puede demostrar que una partida fue real.
- No hay recuperación de contraseña por correo: si un jugador la olvida, bórrale la cuenta con el comando de arriba.
