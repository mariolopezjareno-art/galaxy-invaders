'use strict';
/* Servidor de Galaxy Invaders: sirve el juego y guarda cuentas, progreso y ranking.
   Sin dependencias: solo Node 22+ (usa node:sqlite). Arranque:  node server.js */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
let webpush = null; try { webpush = require('web-push'); } catch { /* avisos push desactivados */ }

const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'galaxy.db');
const ADMIN_KEY = process.env.ADMIN_KEY || '';           // sin clave, el panel de exportación queda desactivado
const TRUST_PROXY = process.env.TRUST_PROXY === '1';     // actívalo detrás de Render/Railway/Nginx
const SESION_MS = 30 * 24 * 3600 * 1000;
const PUBLIC = path.join(__dirname, 'public');

/* ---------- Base de datos: PostgreSQL si hay DATABASE_URL (Neon, Aiven...), si no SQLite local ---------- */
const DATABASE_URL = process.env.DATABASE_URL || '';
const EN_PG = /^postgres(ql)?:\/\//.test(DATABASE_URL);
let db;                                    // { get, all, run, insert, exec, tipo }
async function abrirDB() {
  if (EN_PG) {
    const { Pool, types } = require('pg');
    types.setTypeParser(20, v => Number(v));              // BIGINT y COUNT llegan como número
    const pool = new Pool({ connectionString: DATABASE_URL, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 15000,
      ...(process.env.PGSSL === 'disable' ? { ssl: false } : {}) });
    pool.on('error', e => console.error('Conexión inactiva cerrada por la base de datos:', e.message));
    const conv = sql => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };
    db = {
      tipo: 'postgres',
      get: async (s, p = []) => (await pool.query(conv(s), p)).rows[0],
      all: async (s, p = []) => (await pool.query(conv(s), p)).rows,
      run: async (s, p = []) => { await pool.query(conv(s), p); },
      insert: async (s, p = []) => (await pool.query(conv(s) + ' RETURNING id', p)).rows[0].id,
      exec: async s => { await pool.query(s); }
    };
    await db.exec(fs.readFileSync(path.join(__dirname, 'schema.pg.sql'), 'utf8'));
  } else {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    const sq = new DatabaseSync(DB_PATH);
    sq.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
    db = {
      tipo: 'sqlite', sq,
      get: async (s, p = []) => sq.prepare(s).get(...p),
      all: async (s, p = []) => sq.prepare(s).all(...p),
      run: async (s, p = []) => { sq.prepare(s).run(...p); },
      insert: async (s, p = []) => Number(sq.prepare(s).run(...p).lastInsertRowid),
      exec: async s => { sq.exec(s); }
    };
  }
}
// Identificadores de títulos que puede elegir un jugador (los nombres y requisitos viven en el juego). 'owner' es exclusivo: solo con permiso del admin.
const TITULOS_VALIDOS = new Set(['recluta', 'primerVuelo', 'cazador', 'exterminador', 'azote', 'matajefes', 'rompedioses', 'imparable', 'maestroCombo', 'veterano', 'leyenda', 'mito', 'santa', 'heroeNavidad', 'coleccionista', 'owner', 'campeon', 'fundador', 'pase', 'verdugo0', 'verdugo1', 'verdugo2', 'verdugo3', 'verdugo4', 'verdugo5', 'paseP']);
// Anti-trampas: el servidor no puede reproducir la partida, pero rechaza ritmos imposibles (puntos por segundo y oleadas por segundo).
const ritmoPlausible = (puntos, oleada, duracion) => puntos <= duracion * 400 + 3000 && oleada <= 3 + duracion / 4;
const FUNDADORES = 50;                                        // los 50 primeros jugadores registrados reciben el título Fundador
const PREMIOS_TEMPORADA = [300, 200, 100];                    // gemas para el top 3 de cada temporada
const SEMANA = 7 * 864e5, EPOCA = Date.UTC(2026, 0, 5);      // las temporadas duran una semana y empiezan el lunes a las 00:00 UTC
const temporadaDe = (t = Date.now()) => { const n = Math.floor((t - EPOCA) / SEMANA); return { n, ini: EPOCA + n * SEMANA, fin: EPOCA + (n + 1) * SEMANA }; };
const diaDe = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
const mejorPorUsuario = (orden, extra, donde = '') => `SELECT nombre, puntos, oleada, nivel, dif FROM (
  SELECT u.nombre, p.puntos, p.oleada, p.nivel, p.dif, p.fecha, ROW_NUMBER() OVER (PARTITION BY p.usuario_id ORDER BY ${orden}) AS rn
  FROM partidas p JOIN usuarios u ON u.id = p.usuario_id ${donde}) t WHERE rn = 1 ORDER BY ${extra} LIMIT ?`;
const Q = {
  usuarioPorNombre: 'SELECT * FROM usuarios WHERE LOWER(nombre) = LOWER(?)',
  crearUsuario: 'INSERT INTO usuarios (nombre, sal, hash, creado, ultimo) VALUES (?, ?, ?, ?, ?)',
  tocarUsuario: 'UPDATE usuarios SET ultimo = ? WHERE id = ?',
  crearSesion: 'INSERT INTO sesiones (token_hash, usuario_id, creada, expira) VALUES (?, ?, ?, ?)',
  sesion: 'SELECT s.usuario_id, u.nombre FROM sesiones s JOIN usuarios u ON u.id = s.usuario_id WHERE s.token_hash = ? AND s.expira > ?',
  borrarSesion: 'DELETE FROM sesiones WHERE token_hash = ?',
  limpiarSesiones: 'DELETE FROM sesiones WHERE expira <= ?',
  guardado: 'SELECT perfil, partida, records, ajustes, ts FROM guardados WHERE usuario_id = ?',
  ponerGuardado: `INSERT INTO guardados (usuario_id, perfil, partida, records, ajustes, ts) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (usuario_id) DO UPDATE SET perfil = excluded.perfil, partida = excluded.partida, records = excluded.records, ajustes = excluded.ajustes, ts = excluded.ts`,
  ultimaPartida: 'SELECT MAX(fecha) AS f FROM partidas WHERE usuario_id = ?',
  crearPartida: 'INSERT INTO partidas (usuario_id, puntos, oleada, nivel, dif, fecha) VALUES (?, ?, ?, ?, ?, ?)',
  rankingPuntos: mejorPorUsuario('p.puntos DESC, p.fecha ASC', 'puntos DESC, fecha ASC'),
  rankingOleada: mejorPorUsuario('p.oleada DESC, p.puntos DESC', 'oleada DESC, puntos DESC'),
  mejorPuntos: 'SELECT MAX(puntos) AS v FROM partidas WHERE usuario_id = ?',
  mejorOleada: 'SELECT MAX(oleada) AS v FROM partidas WHERE usuario_id = ?',
  posPuntos: 'SELECT COUNT(*) AS n FROM (SELECT MAX(puntos) AS m FROM partidas GROUP BY usuario_id) t WHERE m > ?',
  posOleada: 'SELECT COUNT(*) AS n FROM (SELECT MAX(oleada) AS m FROM partidas GROUP BY usuario_id) t WHERE m > ?',
  jugadores: 'SELECT COUNT(*) AS n FROM usuarios',
  titulosVisibles: 'SELECT u.id AS uid, u.nombre, t.titulo, t.owner FROM titulos t JOIN usuarios u ON u.id = t.usuario_id WHERE t.titulo IS NOT NULL OR t.owner = 1',
  concedidosTodos: 'SELECT usuario_id, titulo FROM concedidos',
  concedidosDe: 'SELECT titulo FROM concedidos WHERE usuario_id = ?',
  concederTitulo: 'INSERT INTO concedidos (usuario_id, titulo) VALUES (?, ?) ON CONFLICT DO NOTHING',
  rankingTemporada: mejorPorUsuario('p.puntos DESC, p.fecha ASC', 'puntos DESC, fecha ASC', 'WHERE p.fecha >= ? AND p.fecha < ?'),
  mejorTemp: 'SELECT MAX(puntos) AS v FROM partidas WHERE usuario_id = ? AND fecha >= ? AND fecha < ?',
  posTemp: 'SELECT COUNT(*) AS n FROM (SELECT MAX(puntos) AS m FROM partidas WHERE fecha >= ? AND fecha < ? GROUP BY usuario_id) t WHERE m > ?',
  topTemp: 'SELECT usuario_id, MAX(puntos) AS m FROM partidas WHERE fecha >= ? AND fecha < ? GROUP BY usuario_id ORDER BY m DESC, MIN(fecha) ASC LIMIT 3',
  darPremio: 'INSERT INTO premios (usuario_id, temporada, puesto, gemas, cobrado) VALUES (?, ?, ?, ?, 0) ON CONFLICT DO NOTHING',
  cobrarPremios: 'UPDATE premios SET cobrado = 1 WHERE usuario_id = ? AND cobrado = 0 RETURNING temporada, puesto, gemas',
  clanPorNombre: 'SELECT * FROM clanes WHERE LOWER(nombre) = LOWER(?)',
  crearClan: 'INSERT INTO clanes (nombre, etiqueta, creado) VALUES (?, ?, ?)',
  clanDe: 'SELECT c.id, c.nombre, c.etiqueta, m.rol FROM miembros m JOIN clanes c ON c.id = m.clan_id WHERE m.usuario_id = ?',
  ponerMiembro: 'INSERT INTO miembros (usuario_id, clan_id, rol, desde) VALUES (?, ?, ?, ?)',
  quitarMiembro: 'DELETE FROM miembros WHERE usuario_id = ?',
  ascender: 'UPDATE miembros SET rol = ? WHERE usuario_id = ?',
  contarMiembros: 'SELECT COUNT(*) AS n FROM miembros WHERE clan_id = ?',
  borrarClan: 'DELETE FROM clanes WHERE id = ?',
  miembrosDe: 'SELECT u.id, u.nombre, m.rol, COALESCE(b.m, 0) AS puntos FROM miembros m JOIN usuarios u ON u.id = m.usuario_id LEFT JOIN (SELECT usuario_id, MAX(puntos) AS m FROM partidas WHERE fecha >= ? AND fecha < ? GROUP BY usuario_id) b ON b.usuario_id = u.id WHERE m.clan_id = ? ORDER BY puntos DESC, m.desde ASC',
  rankingClanes: 'SELECT c.id, c.nombre, c.etiqueta, COUNT(m.usuario_id) AS miembros, COALESCE(SUM(b.m), 0) AS puntos FROM clanes c JOIN miembros m ON m.clan_id = c.id LEFT JOIN (SELECT usuario_id, MAX(puntos) AS m FROM partidas WHERE fecha >= ? AND fecha < ? GROUP BY usuario_id) b ON b.usuario_id = m.usuario_id GROUP BY c.id, c.nombre, c.etiqueta ORDER BY puntos DESC, c.id ASC LIMIT 30',
  etiquetasClan: 'SELECT u.nombre, c.etiqueta FROM miembros m JOIN clanes c ON c.id = m.clan_id JOIN usuarios u ON u.id = m.usuario_id',
  cobroClan: 'INSERT INTO clan_cobros (usuario_id, semana) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING usuario_id',
  crearMensaje: 'INSERT INTO mensajes (usuario_id, texto, fecha) VALUES (?, ?, ?)',
  chatDesde: 'SELECT m.id, u.nombre, m.texto, m.fecha FROM mensajes m JOIN usuarios u ON u.id = m.usuario_id WHERE m.id > ? ORDER BY m.id DESC LIMIT 50',
  podarChat: 'DELETE FROM mensajes WHERE id < (SELECT MAX(id) FROM mensajes) - 300',
  borrarMensaje: 'DELETE FROM mensajes WHERE id = ?',
  silencioDe: 'SELECT hasta FROM silencios WHERE usuario_id = ?',
  ponerSilencio: 'INSERT INTO silencios (usuario_id, hasta) VALUES (?, ?) ON CONFLICT (usuario_id) DO UPDATE SET hasta = excluded.hasta',
  statUsuarios: 'SELECT COUNT(*) AS n FROM usuarios WHERE creado >= ?',
  statActivos: 'SELECT COUNT(*) AS n FROM usuarios WHERE ultimo >= ?',
  statPartidas: 'SELECT COUNT(*) AS n FROM partidas WHERE fecha >= ?',
  statClanes: 'SELECT COUNT(*) AS n FROM clanes',
  statMensajes: 'SELECT COUNT(*) AS n FROM mensajes',
  listaJugadores: 'SELECT u.id, u.nombre, u.creado, u.ultimo, (SELECT COUNT(*) FROM partidas p WHERE p.usuario_id = u.id) AS partidas, (SELECT MAX(puntos) FROM partidas p WHERE p.usuario_id = u.id) AS mejor FROM usuarios u WHERE LOWER(u.nombre) LIKE LOWER(?) ORDER BY u.ultimo DESC LIMIT 50',
  chatAdmin: 'SELECT m.id, u.nombre, m.texto, m.fecha FROM mensajes m JOIN usuarios u ON u.id = m.usuario_id ORDER BY m.id DESC LIMIT 100',
  clanesAdmin: 'SELECT c.id, c.nombre, c.etiqueta, (SELECT COUNT(*) FROM miembros m WHERE m.clan_id = c.id) AS miembros FROM clanes c ORDER BY c.id DESC LIMIT 100',
  resetClave: 'UPDATE usuarios SET sal = ?, hash = ? WHERE id = ?',
  sesionesDe: 'DELETE FROM sesiones WHERE usuario_id = ?',
  ponerSuscripcion: 'INSERT INTO suscripciones (endpoint, usuario_id, datos) VALUES (?, ?, ?) ON CONFLICT (endpoint) DO UPDATE SET usuario_id = excluded.usuario_id, datos = excluded.datos',
  borrarSuscripcion: 'DELETE FROM suscripciones WHERE endpoint = ?',
  suscripciones: 'SELECT endpoint, datos FROM suscripciones LIMIT 1000',
  cobroHecho: 'SELECT 1 AS x FROM clan_cobros WHERE usuario_id = ? AND semana = ?',
  ponerSuperv: `INSERT INTO supervivencia (usuario_id, segundos, oleada, puntos) VALUES (?, ?, ?, ?) ON CONFLICT (usuario_id) DO UPDATE SET segundos = excluded.segundos, oleada = excluded.oleada, puntos = excluded.puntos`,
  ponerCoop: 'INSERT INTO coop (j1, j2, puntos, oleada, fecha) VALUES (?, ?, ?, ?, ?) ON CONFLICT (j1, j2) DO UPDATE SET puntos = excluded.puntos, oleada = excluded.oleada, fecha = excluded.fecha WHERE excluded.puntos > coop.puntos',
  topCoop: 'SELECT a.nombre AS a, b.nombre AS b, c.puntos, c.oleada FROM coop c JOIN usuarios a ON a.id = c.j1 JOIN usuarios b ON b.id = c.j2 ORDER BY c.puntos DESC LIMIT 20',
  miSuperv: 'SELECT segundos, oleada, puntos FROM supervivencia WHERE usuario_id = ?',
  topSuperv: 'SELECT u.nombre, s.segundos, s.oleada, s.puntos FROM supervivencia s JOIN usuarios u ON u.id = s.usuario_id ORDER BY s.segundos DESC, s.puntos DESC LIMIT 20',
  posSuperv: 'SELECT COUNT(*) AS n FROM supervivencia WHERE segundos > ?',
  ponerReto: `INSERT INTO retos (usuario_id, dia, puntos, oleada) VALUES (?, ?, ?, ?) ON CONFLICT (usuario_id, dia) DO UPDATE SET puntos = excluded.puntos, oleada = excluded.oleada`,
  miReto: 'SELECT puntos, oleada FROM retos WHERE usuario_id = ? AND dia = ?',
  topReto: 'SELECT u.nombre, r.puntos, r.oleada FROM retos r JOIN usuarios u ON u.id = r.usuario_id WHERE r.dia = ? ORDER BY r.puntos DESC, r.oleada DESC LIMIT 20',
  posReto: 'SELECT COUNT(*) AS n FROM retos WHERE dia = ? AND puntos > ?',
  jugadoresReto: 'SELECT COUNT(*) AS n FROM retos WHERE dia = ?',
  jugadorPublico: 'SELECT u.id, u.nombre, u.creado, g.perfil FROM usuarios u LEFT JOIN guardados g ON g.usuario_id = u.id WHERE LOWER(u.nombre) = LOWER(?)',
  resumenJugador: 'SELECT COUNT(*) AS partidas, MAX(puntos) AS puntos, MAX(oleada) AS oleada FROM partidas WHERE usuario_id = ?',
  miTitulo: 'SELECT titulo, owner FROM titulos WHERE usuario_id = ?',
  ponerTitulo: `INSERT INTO titulos (usuario_id, titulo, owner) VALUES (?, ?, 0) ON CONFLICT (usuario_id) DO UPDATE SET titulo = excluded.titulo`,
  ponerOwner: `INSERT INTO titulos (usuario_id, titulo, owner) VALUES (?, ?, ?) ON CONFLICT (usuario_id) DO UPDATE SET titulo = excluded.titulo, owner = excluded.owner`,
  borrarUsuario: 'DELETE FROM usuarios WHERE id = ?',
  borrarPartidasDe: 'DELETE FROM partidas WHERE usuario_id = ?',
  volcarUsuarios: 'SELECT id, nombre, creado, ultimo FROM usuarios ORDER BY id',
  volcarGuardados: 'SELECT usuario_id, perfil, partida, records, ajustes, ts FROM guardados',
  volcarPartidas: 'SELECT * FROM partidas ORDER BY id',
  amistadesDe: `SELECT a.de, a.a, a.estado, u1.nombre AS nde, u2.nombre AS na FROM amistades a JOIN usuarios u1 ON u1.id = a.de JOIN usuarios u2 ON u2.id = a.a WHERE a.de = ? OR a.a = ?`,
  amistad: 'SELECT estado FROM amistades WHERE de = ? AND a = ?',
  contarAmigos: `SELECT COUNT(*) AS n FROM amistades WHERE estado = 'ok' AND (de = ? OR a = ?)`,
  contarPend: `SELECT COUNT(*) AS n FROM amistades WHERE estado = 'pend' AND de = ?`,
  pedirAmistad: `INSERT INTO amistades (de, a, estado, fecha) VALUES (?, ?, 'pend', ?) ON CONFLICT (de, a) DO NOTHING`,
  aceptarAmistad: `UPDATE amistades SET estado = 'ok' WHERE de = ? AND a = ? AND estado = 'pend'`,
  borrarAmistad: 'DELETE FROM amistades WHERE (de = ? AND a = ?) OR (de = ? AND a = ?)',
  eventosVigentes: 'SELECT * FROM eventos WHERE fin > ? ORDER BY inicio',
  crearEvento: 'INSERT INTO eventos (nombre, tipo, factor, inicio, fin) VALUES (?, ?, ?, ?, ?)',
  borrarEvento: 'DELETE FROM eventos WHERE id = ?',
  eventosAdmin: 'SELECT * FROM eventos ORDER BY inicio DESC LIMIT 60',
  leerConfig: 'SELECT valor FROM config WHERE clave = ?',
  ponerConfig: 'INSERT INTO config (clave, valor) VALUES (?, ?) ON CONFLICT (clave) DO UPDATE SET valor = excluded.valor'
};

/* ---------- utilidades ---------- */
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const scrypt = (clave, sal) => new Promise((ok, ko) => crypto.scrypt(clave, sal, 64, { N: 16384, r: 8, p: 1 }, (e, k) => e ? ko(e) : ok(k.toString('base64'))));
const igual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const NOMBRE = /^[\p{L}\p{N}_-]{3,14}$/u;
const ipDe = req => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
const limites = new Map();
function limite(clave, max, ventanaMs) {
  const ahora = Date.now(), e = limites.get(clave);
  if (!e || e.fin <= ahora) { limites.set(clave, { n: 1, fin: ahora + ventanaMs }); return true; }
  return ++e.n <= max;
}
setInterval(() => { const a = Date.now(); for (const [k, v] of limites) if (v.fin <= a) limites.delete(k); }, 60000).unref();
const fallos = new Map();                                   // bloqueo por usuario+IP tras 5 fallos
const bloqueado = k => (fallos.get(k)?.hasta || 0) > Date.now();
const fallar = k => { const f = fallos.get(k) || { n: 0, hasta: 0 }; if (++f.n >= 5) { f.n = 0; f.hasta = Date.now() + 60000; } fallos.set(k, f); };

/* Código de administrador: el guardado en la base de datos (cambiable desde el juego, vale para todos) manda; si no hay, ADMIN_KEY. */
async function adminValido(req) {
  const dado = String(req.headers['x-admin-key'] || '');
  if (!dado) return false;
  const fila = await db.get(Q.leerConfig, ['admin_codigo']);
  if (fila) { const { sal, hash } = JSON.parse(fila.valor); return igual(await scrypt(dado, sal), hash); }
  return !!ADMIN_KEY && igual(sha(dado), sha(ADMIN_KEY));
}
class Err extends Error { constructor(estado, msg) { super(msg); this.estado = estado; } }
function leerCuerpo(req, max = 400 * 1024) {
  return new Promise((ok, ko) => {
    let n = 0; const trozos = [];
    req.on('data', c => { n += c.length; if (n > max) { ko(new Err(413, 'Demasiado grande')); req.destroy(); } else trozos.push(c); });
    req.on('end', () => { try { ok(trozos.length ? JSON.parse(Buffer.concat(trozos).toString('utf8')) : {}); } catch { ko(new Err(400, 'JSON no válido')); } });
    req.on('error', ko);
  });
}
function responder(res, estado, datos, extra = {}) {
  const cuerpo = typeof datos === 'string' ? datos : JSON.stringify(datos);
  res.writeHead(estado, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CABECERAS, ...extra });
  res.end(cuerpo);
}
const CABECERAS = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};
let anuncioCache = { t: 0, v: null }, eventosCache = { t: 0, v: [] };
const MAX_AMIGOS = 50, invitaciones = new Map();
const salaDe = uid => { for (const sa of salas.values()) if (!sa.iniciada && sa.j.length === 1 && sa.j[0].uid === uid) return true; return false; };
const sesCache = new Map(), vistos = new Map();           // sesión en memoria (45 s) y última actividad de cada jugador
setInterval(() => { const a = Date.now(); for (const [k, v] of sesCache) if (v.t < a - 45000) sesCache.delete(k); for (const [k, v] of vistos) if (v < a - 3600e3) vistos.delete(k); }, 60000).unref();
async function usuarioDe(req) {
  const m = /^Bearer ([\w-]{20,80})$/.exec(req.headers.authorization || '');
  if (!m) throw new Err(401, 'Sesión no válida');
  const h = sha(m[1]); let c = sesCache.get(h);
  if (!c || Date.now() - c.t > 45000) {
    const s = await db.get(Q.sesion, [h, Date.now()]);
    if (!s) { sesCache.delete(h); throw new Err(401, 'Sesión caducada'); }
    c = { t: Date.now(), id: Number(s.usuario_id), nombre: s.nombre }; sesCache.set(h, c);
  }
  vistos.set(c.id, Date.now());
  return { id: c.id, nombre: c.nombre, tokenHash: h };
}
async function nuevaSesion(usuarioId) {
  const token = crypto.randomBytes(32).toString('base64url'), ahora = Date.now();
  await db.run(Q.crearSesion, [sha(token), usuarioId, ahora, ahora + SESION_MS]);
  return token;
}
const esObj = v => v && typeof v === 'object' && !Array.isArray(v);
async function datosGuardado(id) {
  const g = await db.get(Q.guardado, [id]);
  return g ? { perfil: JSON.parse(g.perfil), partida: g.partida ? JSON.parse(g.partida) : null, records: JSON.parse(g.records), ajustes: JSON.parse(g.ajustes), ts: g.ts } : null;
}

/* ---------- Temporadas, títulos concedidos ---------- */
async function cerrarTemporadas() {        // al empezar una semana nueva se reparten los premios de la anterior (solo una vez)
  const actual = temporadaDe().n, fila = await db.get(Q.leerConfig, ['temporada_cerrada']);
  let ult = fila ? Number(fila.valor) : null;
  if (ult === null) { await db.run(Q.ponerConfig, ['temporada_cerrada', String(actual - 1)]); return; }   // primera vez: no se premia el pasado
  for (let n = ult + 1; n < actual; n++) {
    const t = { ini: EPOCA + n * SEMANA, fin: EPOCA + (n + 1) * SEMANA };
    const top = await db.all(Q.topTemp, [t.ini, t.fin]);
    for (let i = 0; i < top.length; i++) {
      await db.run(Q.darPremio, [top[i].usuario_id, n, i + 1, PREMIOS_TEMPORADA[i]]);
      if (i === 0) await db.run(Q.concederTitulo, [top[i].usuario_id, 'campeon']);
    }
    await db.run(Q.ponerConfig, ['temporada_cerrada', String(n)]);
  }
}
async function titulosPermitidos(usuarioId) {
  const t = await db.get(Q.miTitulo, [usuarioId]), c = (await db.all(Q.concedidosDe, [usuarioId])).map(x => x.titulo);
  if (Number(usuarioId) <= FUNDADORES) c.push('fundador');
  return { owner: Number(t?.owner) === 1, concedidos: c, elegido: t?.titulo || null };
}
const tituloValido = (p, id) => TITULOS_VALIDOS.has(id) && (id === 'owner' ? p.owner : id === 'campeon' || id === 'fundador' ? p.concedidos.includes(id) : true);
const colorHex = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : null;
const idCorto = v => typeof v === 'string' && /^[A-Za-z0-9_]{1,24}$/.test(v) ? v : '';
const nat = (v, max = 1e9) => Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0;

/* ---------- Moderación básica (chat y nombres de clan) ---------- */
const PROHIBIDAS = ['puta', 'puto', 'mierda', 'cabron', 'gilipollas', 'imbecil', 'idiota', 'zorra', 'nazi', 'hijoputa', 'pendejo', 'maricon', 'negrata', 'retrasado', 'subnormal', 'violar', 'suicid', 'fuck', 'shit', 'bitch', 'nigger', 'nigga', 'faggot', 'cunt', 'whore'];
const limpio = t => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const textoPermitido = t => !PROHIBIDAS.some(p => limpio(t).includes(p)) && !/https?:|www\.|\.(com|net|org|es|io|gg|xyz|ly)\b|@|\d{6,}/i.test(t.replace(/\s/g, ''));
const NOMBRE_CLAN = /^[\p{L}\p{N}][\p{L}\p{N} _-]{1,18}[\p{L}\p{N}]$/u, ETIQUETA_CLAN = /^[A-Z0-9]{2,4}$/;
const META_CLAN = n => 10000 * Math.max(1, Math.min(n, 5)), PREMIO_CLAN = 200, MAX_CLAN = 20;
const NOMBRES_RETO = ['Cristal', 'Enjambre', 'Blindados', 'Sin bombas', 'Sin escudo', 'Golpe doble', 'Nave pesada', 'Enemigos veloces'];
const PUSH_OK = !!(webpush && process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE);
if (PUSH_OK) webpush.setVapidDetails(process.env.VAPID_CONTACTO || 'https://galaxy-invaders.onrender.com', process.env.VAPID_PUBLIC, process.env.VAPID_PRIVATE);

/* ---------- API ---------- */
async function api(req, res, ruta, url) {
  const ip = ipDe(req);
  if (req.method === 'GET' && ruta === 'anuncio') {                       // anuncio del administrador (caché en memoria 60 s)
    if (Date.now() - anuncioCache.t > 60000) {
      const f = await db.get(Q.leerConfig, ['anuncio']);
      try { anuncioCache = { t: Date.now(), v: f ? JSON.parse(f.valor) : null }; } catch { anuncioCache = { t: Date.now(), v: null }; }
    }
    const a = anuncioCache.v && anuncioCache.v.hasta > Date.now() ? anuncioCache.v : null;
    return responder(res, 200, { anuncio: a && { id: a.id, texto: a.texto, hasta: a.hasta } }, { 'Cache-Control': 'public, max-age=30' });
  }
  if (req.method === 'GET' && ruta === 'eventos') {                       // eventos programados (caché en memoria 60 s)
    if (Date.now() - eventosCache.t > 60000) eventosCache = { t: Date.now(), v: (await db.all(Q.eventosVigentes, [Date.now()])).map(e => ({ id: Number(e.id), nombre: e.nombre, tipo: e.tipo, factor: Number(e.factor), inicio: Number(e.inicio), fin: Number(e.fin) })) };
    return responder(res, 200, { eventos: eventosCache.v.filter(e => e.fin > Date.now() && e.inicio < Date.now() + 7 * 864e5), ahora: Date.now() }, { 'Cache-Control': 'public, max-age=30' });
  }
  if (req.method === 'GET' && ruta === 'ping') return responder(res, 200, { ok: true });          // sin tocar la base de datos: así Neon puede dormirse

  if (req.method === 'POST' && (ruta === 'registro' || ruta === 'entrar')) {
    if (!limite('auth:' + ip, 30, 10 * 60 * 1000)) throw new Err(429, 'Demasiados intentos. Espera unos minutos.');
    const b = await leerCuerpo(req, 4096);
    const nombre = String(b.nombre ?? '').trim(), clave = String(b.clave ?? '');
    if (ruta === 'registro') {
      if (!NOMBRE.test(nombre) || nombre.toLowerCase() === 'invitado') throw new Err(400, 'El usuario necesita de 3 a 14 caracteres: letras, números, _ o -.');
      if (clave.length < 4 || clave.length > 100) throw new Err(400, 'La contraseña necesita entre 4 y 100 caracteres.');
      if (!limite('reg:' + ip, 5, 3600 * 1000)) throw new Err(429, 'Demasiadas cuentas creadas desde esta conexión. Prueba más tarde.');
      if (await db.get(Q.usuarioPorNombre, [nombre])) throw new Err(409, 'Ese usuario ya existe.');
      const sal = crypto.randomBytes(16).toString('base64'), hash = await scrypt(clave, sal), ahora = Date.now();
      let id;
      try { id = await db.insert(Q.crearUsuario, [nombre, sal, hash, ahora, ahora]); }
      catch { throw new Err(409, 'Ese usuario ya existe.'); }
      return responder(res, 201, { token: await nuevaSesion(id), nombre, guardado: null });
    }
    const k = nombre.toLowerCase() + '|' + ip;
    if (bloqueado(k)) throw new Err(429, 'Demasiados fallos. Espera un minuto.');
    const u = await db.get(Q.usuarioPorNombre, [nombre]);
    const hash = await scrypt(clave, u ? u.sal : 'sal-falsa-igual-de-lenta');       // mismo tiempo exista o no
    if (!u || !igual(hash, u.hash)) { fallar(k); throw new Err(401, 'Usuario o contraseña incorrectos.'); }
    fallos.delete(k); await db.run(Q.tocarUsuario, [Date.now(), u.id]);
    return responder(res, 200, { token: await nuevaSesion(u.id), nombre: u.nombre, guardado: await datosGuardado(u.id) });
  }

  if (req.method === 'GET' && ruta === 'ranking') {
    await cerrarTemporadas();
    const tp = url.searchParams.get('tipo'), tipo = tp === 'oleada' ? 'oleada' : tp === 'temporada' ? 'temporada' : 'puntos';
    const n = Math.min(100, Math.max(1, Number(url.searchParams.get('n')) || 50)), T = temporadaDe();
    const filas = await db.all(tipo === 'oleada' ? Q.rankingOleada : tipo === 'temporada' ? Q.rankingTemporada : Q.rankingPuntos, tipo === 'temporada' ? [T.ini, T.fin, n] : [n]);
    const tit = new Map((await db.all(Q.titulosVisibles)).map(t => [t.nombre.toLowerCase(), t]));
    const conc = new Map();
    for (const c of await db.all(Q.concedidosTodos)) { const k = String(c.usuario_id); conc.set(k, [...(conc.get(k) || []), c.titulo]); }
    for (const f of filas) {                                  // los títulos exclusivos solo se muestran si el servidor los concedió
      const t = tit.get(String(f.nombre).toLowerCase());
      if (!t) { f.titulo = null; continue; }
      const p = { owner: Number(t.owner) === 1, concedidos: [...(conc.get(String(t.uid)) || []), ...(Number(t.uid) <= FUNDADORES ? ['fundador'] : [])] };
      f.titulo = t.titulo && tituloValido(p, t.titulo) ? t.titulo : (p.owner ? 'owner' : null);
    }
    const et = new Map((await db.all(Q.etiquetasClan)).map(x => [String(x.nombre).toLowerCase(), x.etiqueta]));
    for (const f of filas) f.clan = et.get(String(f.nombre).toLowerCase()) || null;
    let yo = null;
    try {
      const u = await usuarioDe(req);
      const v = tipo === 'temporada' ? (await db.get(Q.mejorTemp, [u.id, T.ini, T.fin])).v : (await db.get(tipo === 'oleada' ? Q.mejorOleada : Q.mejorPuntos, [u.id])).v;
      if (v != null) yo = { nombre: u.nombre, valor: v, puesto: (await db.get(tipo === 'oleada' ? Q.posOleada : tipo === 'temporada' ? Q.posTemp : Q.posPuntos, tipo === 'temporada' ? [T.ini, T.fin, v] : [v])).n + 1 };
    } catch { /* sin sesión: solo la lista */ }
    return responder(res, 200, { tipo, jugadores: (await db.get(Q.jugadores)).n, yo, filas, temporada: { n: T.n, fin: T.fin, premios: PREMIOS_TEMPORADA } }, { 'Cache-Control': (req.headers.authorization ? 'private' : 'public') + ', max-age=10', Vary: 'Authorization' });
  }

  if (req.method === 'GET' && ruta === 'jugador') {                 // perfil público: solo datos que el jugador ya enseña en el juego
    if (!limite('jug:' + ip, 60, 60 * 1000)) throw new Err(429, 'Demasiadas consultas.');
    const nombre = String(url.searchParams.get('nombre') || '').slice(0, 30), j = await db.get(Q.jugadorPublico, [nombre]);
    if (!j) throw new Err(404, 'No existe ese jugador.');
    let p = {}; try { p = JSON.parse(j.perfil || '{}') || {}; } catch { p = {}; }
    const perm = await titulosPermitidos(j.id), r = await db.get(Q.resumenJugador, [j.id]), col = {}, cl = await db.get(Q.clanDe, [j.id]);
    for (const k of ['casco', 'detalle', 'cabina', 'fuego', 'laser', 'escudo']) { const c = colorHex(p.colores?.[k]); if (c) col[k] = c; }
    const titulo = perm.elegido && tituloValido(perm, perm.elegido) ? perm.elegido : (perm.owner ? 'owner' : null);
    return responder(res, 200, { nombre: j.nombre, desde: Number(j.creado), titulo, owner: perm.owner, especiales: perm.concedidos, clan: cl ? { nombre: cl.nombre, etiqueta: cl.etiqueta } : null,
      mejorPuntos: nat(r.puntos), mejorOleada: nat(r.oleada), partidas: nat(r.partidas),
      perfil: { nave: idCorto(p.nave), aspecto: idCorto(p.aspecto), patron: idCorto(p.equipo?.patron), colores: col, bajas: nat(p.bajas), jefes: nat(p.jefes), mejorCombo: nat(p.mejorCombo, 1e6), logros: Array.isArray(p.logros) ? Math.min(50, p.logros.length) : 0 } },
      { 'Cache-Control': 'public, max-age=10' });
  }

  if (req.method === 'GET' && ruta === 'yo') {
    const u = await usuarioDe(req);
    await cerrarTemporadas();
    const p = await titulosPermitidos(u.id);
    return responder(res, 200, { titulo: p.elegido, owner: p.owner, concedidos: p.concedidos });
  }

  if (req.method === 'PUT' && ruta === 'titulo') {
    const u = await usuarioDe(req), b = await leerCuerpo(req, 512);
    if (!limite('tit:' + u.id, 30, 60 * 1000)) throw new Err(429, 'Demasiados cambios de título.');
    const id = b.titulo ? String(b.titulo) : null;
    if (id !== null && !TITULOS_VALIDOS.has(id)) throw new Err(400, 'Título no válido.');
    if (id !== null && !tituloValido(await titulosPermitidos(u.id), id)) throw new Err(403, 'Ese título es exclusivo: no lo tienes.');
    await db.run(Q.ponerTitulo, [u.id, id]);
    return responder(res, 200, { ok: true, titulo: id });
  }

  if (req.method === 'GET' && ruta === 'clanes') {
    const T = temporadaDe(), filas = await db.all(Q.rankingClanes, [T.ini, T.fin]);
    return responder(res, 200, { clanes: filas.map(c => ({ nombre: c.nombre, etiqueta: c.etiqueta, miembros: Number(c.miembros), puntos: Number(c.puntos) })), max: MAX_CLAN, fin: T.fin }, { 'Cache-Control': 'public, max-age=10' });
  }

  if (ruta.startsWith('amigos')) {                                     // amigos, presencia (memoria) e invitaciones al cooperativo
    const u = await usuarioDe(req);
    if (!limite('am:' + u.id, 90, 60000)) throw new Err(429, 'Demasiadas peticiones.');
    const buscar = async b => {
      const n = String(b.nombre ?? '').trim().slice(0, 20), o = n && await db.get(Q.usuarioPorNombre, [n]);
      if (!o) throw new Err(404, 'No existe ningún jugador con ese nombre.');
      return { id: Number(o.id), nombre: o.nombre };
    };
    if (req.method === 'GET' && ruta === 'amigos') {
      const ahora = Date.now(), amigos = [], recibidas = [], enviadas = [];
      for (const f of await db.all(Q.amistadesDe, [u.id, u.id])) {
        const yoDe = Number(f.de) === u.id, otro = yoDe ? { id: Number(f.a), nombre: f.na } : { id: Number(f.de), nombre: f.nde };
        if (f.estado === 'ok') { const v = vistos.get(otro.id) || 0; amigos.push({ nombre: otro.nombre, conectado: ahora - v < 180000, sala: ahora - v < 180000 && !!salaDe(otro.id) }); }
        else if (yoDe) enviadas.push(otro.nombre); else recibidas.push(otro.nombre);
      }
      amigos.sort((a, b) => b.conectado - a.conectado || a.nombre.localeCompare(b.nombre));
      const inv = (invitaciones.get(u.id) || []).filter(i => i.hasta > ahora && salas.get(i.codigo)?.j.length === 1);
      return responder(res, 200, { amigos, recibidas, enviadas, invitaciones: inv.map(i => ({ de: i.de, codigo: i.codigo })), max: MAX_AMIGOS });
    }
    if (req.method !== 'POST') throw new Err(404, 'No encontrado');
    const b = await leerCuerpo(req, 512), o = await buscar(b);
    if (ruta === 'amigos/pedir') {
      if (o.id === u.id) throw new Err(422, 'Ese eres tú.');
      if (await db.get(Q.amistad, [u.id, o.id])) throw new Err(409, 'Ya le has enviado una solicitud o ya sois amigos.');
      const inversa = await db.get(Q.amistad, [o.id, u.id]);
      if (inversa) { await db.run(Q.aceptarAmistad, [o.id, u.id]); return responder(res, 200, { ok: true, amigos: true, nombre: o.nombre }); }
      if ((await db.get(Q.contarPend, [u.id])).n >= 20) throw new Err(429, 'Tienes demasiadas solicitudes pendientes.');
      if ((await db.get(Q.contarAmigos, [u.id, u.id])).n >= MAX_AMIGOS) throw new Err(422, 'Has llegado al máximo de amigos.');
      await db.run(Q.pedirAmistad, [u.id, o.id, Date.now()]); return responder(res, 200, { ok: true, nombre: o.nombre });
    }
    if (ruta === 'amigos/aceptar') {
      if ((await db.get(Q.contarAmigos, [u.id, u.id])).n >= MAX_AMIGOS) throw new Err(422, 'Has llegado al máximo de amigos.');
      await db.run(Q.aceptarAmistad, [o.id, u.id]); return responder(res, 200, { ok: true });
    }
    if (ruta === 'amigos/quitar') { await db.run(Q.borrarAmistad, [u.id, o.id, o.id, u.id]); return responder(res, 200, { ok: true }); }
    if (ruta === 'amigos/invitar') {
      const r = await db.get(Q.amistad, [u.id, o.id]), r2 = await db.get(Q.amistad, [o.id, u.id]);
      if (!((r && r.estado === 'ok') || (r2 && r2.estado === 'ok'))) throw new Err(403, 'Solo puedes invitar a tus amigos.');
      const codigo = String(b.codigo ?? '').toUpperCase().slice(0, 4), sala = salas.get(codigo);
      if (!sala || !sala.j.some(w => w.uid === u.id) || sala.j.length >= 2 || sala.iniciada) throw new Err(422, 'Tu sala ya no está disponible.');
      if (!limite('inv:' + u.id, 12, 60000)) throw new Err(429, 'Demasiadas invitaciones seguidas.');
      const lista = (invitaciones.get(o.id) || []).filter(i => i.hasta > Date.now() && i.de !== u.nombre);
      lista.push({ de: u.nombre, codigo, hasta: Date.now() + 120000 }); invitaciones.set(o.id, lista.slice(-5));
      return responder(res, 200, { ok: true });
    }
    throw new Err(404, 'No encontrado');
  }
  if (ruta.startsWith('clan')) {                                       // clanes: se suman los mejores puntos semanales de cada miembro
    const u = await usuarioDe(req), T = temporadaDe(), mio = await db.get(Q.clanDe, [u.id]);
    if (req.method === 'GET' && ruta === 'clan') {
      if (!mio) return responder(res, 200, { clan: null });
      const ms = await db.all(Q.miembrosDe, [T.ini, T.fin, mio.id]), total = ms.reduce((a, m) => a + Number(m.puntos), 0);
      const cobrado = !!(await db.get(Q.cobroHecho, [u.id, T.n]));
      return responder(res, 200, { clan: { nombre: mio.nombre, etiqueta: mio.etiqueta, rol: mio.rol, total, meta: META_CLAN(ms.length), premio: PREMIO_CLAN, cobrado, fin: T.fin, miembros: ms.map(m => ({ nombre: m.nombre, rol: m.rol, puntos: Number(m.puntos) })) } });
    }
    if (req.method !== 'POST') throw new Err(405, 'Método no permitido');
    const b = await leerCuerpo(req, 1024);
    if (!limite('clan:' + u.id, 20, 60 * 1000)) throw new Err(429, 'Demasiadas acciones. Espera un poco.');
    if (ruta === 'clan/crear') {
      if (mio) throw new Err(409, 'Ya estás en un clan.');
      const nombre = String(b.nombre ?? '').trim().replace(/\s+/g, ' '), etiqueta = String(b.etiqueta ?? '').trim().toUpperCase();
      if (!NOMBRE_CLAN.test(nombre) || !ETIQUETA_CLAN.test(etiqueta)) throw new Err(400, 'El clan necesita un nombre de 3 a 20 caracteres y una etiqueta de 2 a 4 letras o números.');
      if (!textoPermitido(nombre) || !textoPermitido(etiqueta)) throw new Err(422, 'Ese nombre no está permitido.');
      let id; try { id = await db.insert(Q.crearClan, [nombre, etiqueta, Date.now()]); } catch { throw new Err(409, 'Ya existe un clan con ese nombre.'); }
      await db.run(Q.ponerMiembro, [u.id, id, 'lider', Date.now()]);
      return responder(res, 201, { ok: true });
    }
    if (ruta === 'clan/unirse') {
      if (mio) throw new Err(409, 'Ya estás en un clan.');
      const c = await db.get(Q.clanPorNombre, [String(b.nombre ?? '').trim()]);
      if (!c) throw new Err(404, 'No existe ese clan.');
      if (Number((await db.get(Q.contarMiembros, [c.id])).n) >= MAX_CLAN) throw new Err(409, 'El clan está completo.');
      await db.run(Q.ponerMiembro, [u.id, c.id, 'miembro', Date.now()]);
      return responder(res, 200, { ok: true });
    }
    if (!mio) throw new Err(409, 'No estás en ningún clan.');
    if (ruta === 'clan/salir') {
      await db.run(Q.quitarMiembro, [u.id]);
      const resto = await db.all(Q.miembrosDe, [T.ini, T.fin, mio.id]);
      if (!resto.length) await db.run(Q.borrarClan, [mio.id]);
      else if (mio.rol === 'lider') await db.run(Q.ascender, ['lider', resto[0].id]);
      return responder(res, 200, { ok: true });
    }
    if (ruta === 'clan/expulsar') {
      if (mio.rol !== 'lider') throw new Err(403, 'Solo el líder puede expulsar.');
      const ms = await db.all(Q.miembrosDe, [T.ini, T.fin, mio.id]), x = ms.find(m => m.nombre.toLowerCase() === String(b.nombre ?? '').toLowerCase());
      if (!x || String(x.id) === String(u.id)) throw new Err(404, 'Ese jugador no está en tu clan.');
      await db.run(Q.quitarMiembro, [x.id]);
      return responder(res, 200, { ok: true });
    }
    if (ruta === 'clan/cobrar') {
      const ms = await db.all(Q.miembrosDe, [T.ini, T.fin, mio.id]), total = ms.reduce((a, m) => a + Number(m.puntos), 0);
      if (total < META_CLAN(ms.length)) throw new Err(403, 'Vuestro clan aún no ha llegado a la meta de la semana.');
      const filas = await db.all(Q.cobroClan, [u.id, T.n]);
      if (!filas.length) throw new Err(409, 'Ya has cobrado el premio de esta semana.');
      return responder(res, 200, { ok: true, gemas: PREMIO_CLAN });
    }
    throw new Err(404, 'No encontrado');
  }

  if (ruta === 'chat') {                                               // chat global moderado: filtro de palabras, sin enlaces ni datos de contacto, límite de ritmo
    const u = await usuarioDe(req);
    if (req.method === 'GET') {
      const desde = Math.max(0, Number(url.searchParams.get('desde')) || 0), filas = (await db.all(Q.chatDesde, [desde])).reverse();
      return responder(res, 200, { mensajes: filas.map(m => ({ id: Number(m.id), nombre: m.nombre, texto: m.texto, fecha: Number(m.fecha) })) });
    }
    if (req.method === 'POST') {
      const b = await leerCuerpo(req, 1024), texto = String(b.texto ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!texto || texto.length > 100) throw new Err(400, 'El mensaje debe tener entre 1 y 100 caracteres.');
      const sil = await db.get(Q.silencioDe, [u.id]);
      if (sil && Number(sil.hasta) > Date.now()) throw new Err(403, 'Estás silenciado en el chat.');
      if (!limite('chat2:' + u.id, 1, 2000) || !limite('chat:' + u.id, 20, 60 * 1000)) throw new Err(429, 'Escribes demasiado rápido.');
      if (!textoPermitido(texto)) throw new Err(422, 'Mensaje no permitido: sin insultos, enlaces ni datos de contacto.');
      const id = await db.insert(Q.crearMensaje, [u.id, texto, Date.now()]);
      if (Math.random() < .1) await db.run(Q.podarChat).catch(() => {});
      return responder(res, 201, { ok: true, id: Number(id) });
    }
  }

  if (ruta === 'push/clave' && req.method === 'GET') return responder(res, 200, { clave: PUSH_OK ? process.env.VAPID_PUBLIC : null });
  if (ruta === 'push/suscribir' && req.method === 'POST') {
    if (!PUSH_OK) throw new Err(501, 'Los avisos no están activados en este servidor.');
    const u = await usuarioDe(req), b = await leerCuerpo(req, 4096), sub = b.suscripcion;
    if (!limite('push:' + u.id, 10, 3600 * 1000)) throw new Err(429, 'Demasiados intentos.');
    if (typeof sub?.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || sub.endpoint.length > 600 || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') throw new Err(400, 'Suscripción no válida.');
    await db.run(Q.ponerSuscripcion, [sub.endpoint, u.id, JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh.slice(0, 200), auth: sub.keys.auth.slice(0, 100) } })]);
    return responder(res, 201, { ok: true });
  }
  if (ruta === 'push/baja' && req.method === 'POST') {
    const u = await usuarioDe(req), b = await leerCuerpo(req, 1024);
    if (typeof b.endpoint === 'string') await db.run(Q.borrarSuscripcion, [b.endpoint]);
    return responder(res, 200, { ok: true, u: !!u });
  }

  if (req.method === 'POST' && ruta === 'premios/cobrar') {          // cobra los premios de temporada pendientes (se marcan cobrados a la vez)
    const u = await usuarioDe(req);
    await cerrarTemporadas();
    const filas = await db.all(Q.cobrarPremios, [u.id]);
    return responder(res, 200, { premios: filas.map(f => ({ temporada: Number(f.temporada), puesto: Number(f.puesto), gemas: Number(f.gemas) })), gemas: filas.reduce((a, f) => a + Number(f.gemas), 0) });
  }

  if (ruta === 'coop/ranking' && req.method === 'GET') {
    const filas = (await db.all(Q.topCoop)).map(f => ({ a: f.a, b: f.b, puntos: Number(f.puntos), oleada: Number(f.oleada) }));
    return responder(res, 200, { filas }, { 'Cache-Control': 'public, max-age=10' });
  }
  if (ruta === 'superv') {                                             // modo Supervivencia: gana quien aguanta más tiempo
    if (req.method === 'GET') {
      const filas = await db.all(Q.topSuperv);
      let yo = null;
      try { const u = await usuarioDe(req), m = await db.get(Q.miSuperv, [u.id]); if (m) yo = { segundos: m.segundos, oleada: m.oleada, puntos: m.puntos, puesto: (await db.get(Q.posSuperv, [m.segundos])).n + 1 }; } catch { /* sin sesión */ }
      return responder(res, 200, { yo, filas }, { 'Cache-Control': (req.headers.authorization ? 'private' : 'public') + ', max-age=10', Vary: 'Authorization' });
    }
    if (req.method === 'POST') {
      const u = await usuarioDe(req), b = await leerCuerpo(req, 1024), ent = (v, a, z) => Number.isInteger(v) && v >= a && v <= z;
      if (!ent(b.segundos, 10, 21600) || !ent(b.oleada, 1, 500) || !ent(b.puntos, 0, 3_000_000)) throw new Err(400, 'Resultado no válido.');
      if (b.oleada > 4 + b.segundos / 18 + b.segundos / 75 || b.puntos > b.segundos * 2500 + 5000) throw new Err(422, 'Resultado no plausible.');
      if (!limite('sup:' + u.id, 10, 10 * 60 * 1000)) throw new Err(429, 'Demasiado pronto.');
      const m = await db.get(Q.miSuperv, [u.id]);
      if (!m || b.segundos > m.segundos) await db.run(Q.ponerSuperv, [u.id, b.segundos, b.oleada, b.puntos]);
      return responder(res, 201, { ok: true, puesto: (await db.get(Q.posSuperv, [Math.max(b.segundos, m?.segundos || 0)])).n + 1 });
    }
  }

  if (ruta === 'reto') {                                               // desafío diario: mismo día para todos (día UTC del servidor)
    const hoy = diaDe();
    if (req.method === 'GET') {
      const filas = await db.all(Q.topReto, [hoy]);
      let yo = null;
      try { const u = await usuarioDe(req), m = await db.get(Q.miReto, [u.id, hoy]); if (m) yo = { puntos: m.puntos, oleada: m.oleada, puesto: (await db.get(Q.posReto, [hoy, m.puntos])).n + 1 }; } catch { /* sin sesión */ }
      return responder(res, 200, { dia: hoy, jugadores: (await db.get(Q.jugadoresReto, [hoy])).n, yo, filas }, { 'Cache-Control': (req.headers.authorization ? 'private' : 'public') + ', max-age=5', Vary: 'Authorization' });
    }
    if (req.method === 'POST') {
      const u = await usuarioDe(req), b = await leerCuerpo(req, 1024), ent = (v, a, z) => Number.isInteger(v) && v >= a && v <= z;
      if (b.dia !== hoy) throw new Err(409, 'El desafío de ese día ya ha terminado.');
      if (!ent(b.puntos, 0, 3_000_000) || !ent(b.oleada, 1, 300)) throw new Err(400, 'Resultado no válido.');
      if (!ent(b.duracion, 5, 21600)) throw new Err(400, 'Recarga la página para tener la última versión del juego.');
      if (b.puntos > b.oleada * 60000 * 3 + 5000 || !ritmoPlausible(b.puntos / 3, b.oleada, b.duracion)) throw new Err(422, 'Puntuación no plausible.');
      if (!limite('reto:' + u.id, 10, 10 * 60 * 1000)) throw new Err(429, 'Demasiado pronto.');
      const m = await db.get(Q.miReto, [u.id, hoy]);
      if (!m || b.puntos > m.puntos) await db.run(Q.ponerReto, [u.id, hoy, b.puntos, b.oleada]);
      const v = Math.max(b.puntos, m?.puntos || 0);
      return responder(res, 201, { ok: true, puesto: (await db.get(Q.posReto, [hoy, v])).n + 1 });
    }
  }

  if (ruta === 'guardado') {
    const u = await usuarioDe(req);
    if (req.method === 'GET') return responder(res, 200, { guardado: await datosGuardado(u.id) });
    if (req.method === 'PUT') {
      if (!limite('put:' + u.id, 60, 60 * 1000)) throw new Err(429, 'Guardando demasiado deprisa.');
      const b = await leerCuerpo(req);
      if (!esObj(b.perfil) || !Array.isArray(b.records) || b.records.length > 50 || !esObj(b.ajustes) || !(b.partida === null || esObj(b.partida)))
        throw new Err(400, 'Datos de guardado no válidos.');
      const actual = await db.get(Q.guardado, [u.id]);
      if (actual && Number(b.base) !== actual.ts && !b.forzar) return responder(res, 409, { guardado: await datosGuardado(u.id) });
      const ts = Math.max(Date.now(), (actual?.ts || 0) + 1);
      await db.run(Q.ponerGuardado, [u.id, JSON.stringify(b.perfil), b.partida ? JSON.stringify(b.partida) : null, JSON.stringify(b.records), JSON.stringify(b.ajustes), ts]);
      return responder(res, 200, { ts });
    }
  }

  if (req.method === 'POST' && ruta === 'puntuacion') {
    const u = await usuarioDe(req), b = await leerCuerpo(req, 2048);
    const ent = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
    if (!ent(b.puntos, 0, 2_000_000) || !ent(b.oleada, 1, 300) || !ent(b.nivel, 1, 200) || !['facil', 'normal', 'dificil'].includes(b.dif)) throw new Err(400, 'Puntuación no válida.');
    if (!ent(b.duracion, 5, 21600)) throw new Err(400, 'Recarga la página para tener la última versión del juego.');
    if (b.puntos > b.oleada * 60000 + 5000 || !ritmoPlausible(b.puntos, b.oleada, b.duracion)) throw new Err(422, 'Puntuación no plausible.');
    const ultima = (await db.get(Q.ultimaPartida, [u.id])).f || 0;
    if (Date.now() - ultima < 15000) throw new Err(429, 'Demasiado pronto desde tu última partida.');
    await db.run(Q.crearPartida, [u.id, b.puntos, b.oleada, b.nivel, b.dif, Date.now()]);
    const v = (await db.get(Q.mejorPuntos, [u.id])).v;
    return responder(res, 201, { ok: true, puesto: (await db.get(Q.posPuntos, [v])).n + 1 });
  }

  if (req.method === 'POST' && ruta === 'salir') {
    const u = await usuarioDe(req); await db.run(Q.borrarSesion, [u.tokenHash]); sesCache.clear(); return responder(res, 200, { ok: true });
  }

  if (ruta.startsWith('admin/')) {                         // solo con ADMIN_KEY y cabecera x-admin-key
    if (!(await adminValido(req))) {                       // el límite cuenta solo los intentos fallidos
      if (!limite('adm:' + ip, 20, 10 * 60 * 1000)) throw new Err(429, 'Demasiados intentos. Espera unos minutos.');
      throw new Err(403, 'No autorizado');
    }
    if (req.method === 'POST' && ruta === 'admin/verificar') return responder(res, 200, { ok: true });
    if (req.method === 'POST' && ruta === 'admin/owner') {                         // da o quita el título exclusivo Owner a un jugador
      const b = await leerCuerpo(req, 512), u = await db.get(Q.usuarioPorNombre, [String(b.nombre ?? '').trim()]);
      if (!u) throw new Err(404, 'No existe ese jugador.');
      const t = await db.get(Q.miTitulo, [u.id]), quitar = b.quitar === true;
      await db.run(Q.ponerOwner, [u.id, quitar ? (t?.titulo === 'owner' ? null : t?.titulo || null) : (t?.titulo || 'owner'), quitar ? 0 : 1]);
      return responder(res, 200, { ok: true, nombre: u.nombre, owner: !quitar });
    }
    if (req.method === 'POST' && ruta === 'admin/clave') {                          // cambia el código para todos los jugadores
      const b = await leerCuerpo(req, 1024), nueva = String(b.nueva ?? '');
      if (nueva.length < 4 || nueva.length > 100) throw new Err(400, 'La clave necesita entre 4 y 100 caracteres.');
      const sal = crypto.randomBytes(16).toString('base64');
      await db.run(Q.ponerConfig, ['admin_codigo', JSON.stringify({ sal, hash: await scrypt(nueva, sal) })]);
      return responder(res, 200, { ok: true });
    }
    if (req.method === 'GET' && ruta === 'admin/exportar') {                      // JSON legible, sin contraseñas
      return responder(res, 200, { usuarios: await db.all(Q.volcarUsuarios), guardados: await db.all(Q.volcarGuardados), partidas: await db.all(Q.volcarPartidas) },
        { 'Content-Disposition': 'attachment; filename="galaxy-export.json"' });
    }
    if (req.method === 'GET' && ruta === 'admin/db') {
      if (db.tipo !== 'sqlite') throw new Err(501, 'Con PostgreSQL usa la consola de tu proveedor (Neon, Aiven...) o /api/admin/exportar.');                            // copia completa del fichero SQLite
      const tmp = path.join(path.dirname(DB_PATH), 'copia-' + Date.now() + '.db');
      db.sq.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const datos = fs.readFileSync(tmp); fs.unlinkSync(tmp);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="galaxy.db"', 'Cache-Control': 'no-store', ...CABECERAS });
      return res.end(datos);
    }
    if (req.method === 'GET' && ruta === 'admin/stats') {
      const dia = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()), n = async (q, p = []) => Number((await db.get(q, p)).n);
      return responder(res, 200, { jugadores: await n(Q.jugadores), nuevosHoy: await n(Q.statUsuarios, [dia]), activos24h: await n(Q.statActivos, [Date.now() - 864e5]),
        partidasHoy: await n(Q.statPartidas, [dia]), partidasSemana: await n(Q.statPartidas, [temporadaDe().ini]), clanes: await n(Q.statClanes), mensajes: await n(Q.statMensajes),
        salasCoop: salas.size, avisos: PUSH_OK, temporada: temporadaDe().n + 1, db: db.tipo });
    }
    if (req.method === 'GET' && ruta === 'admin/jugadores') {
      const q = String(url.searchParams.get('q') || '').replace(/[%_\\]/g, '').slice(0, 14), filas = await db.all(Q.listaJugadores, ['%' + q + '%']);
      const owners = new Set((await db.all(Q.titulosVisibles)).filter(t => Number(t.owner) === 1).map(t => t.nombre.toLowerCase()));
      return responder(res, 200, { jugadores: filas.map(j => ({ nombre: j.nombre, creado: Number(j.creado), ultimo: Number(j.ultimo), partidas: Number(j.partidas), mejor: Number(j.mejor) || 0, owner: owners.has(j.nombre.toLowerCase()) })) });
    }
    if (req.method === 'POST' && ruta === 'admin/reset') {                          // nueva contraseña elegida por el admin; cierra las sesiones abiertas
      const b = await leerCuerpo(req, 512), u = await db.get(Q.usuarioPorNombre, [String(b.nombre ?? '').trim()]), nueva = String(b.nueva ?? '');
      if (!u) throw new Err(404, 'No existe ese jugador.');
      if (nueva.length < 4 || nueva.length > 100) throw new Err(400, 'La contraseña necesita entre 4 y 100 caracteres.');
      const sal = crypto.randomBytes(16).toString('base64');
      await db.run(Q.resetClave, [sal, await scrypt(nueva, sal), u.id]); await db.run(Q.sesionesDe, [u.id]); sesCache.clear();
      return responder(res, 200, { ok: true, nombre: u.nombre });
    }
    if (req.method === 'POST' && ruta === 'admin/silenciar') {
      const b = await leerCuerpo(req, 512), u = await db.get(Q.usuarioPorNombre, [String(b.nombre ?? '').trim()]), min = Math.max(0, Math.min(60 * 24 * 30, Math.floor(Number(b.minutos) || 0)));
      if (!u) throw new Err(404, 'No existe ese jugador.');
      await db.run(Q.ponerSilencio, [u.id, min ? Date.now() + min * 60000 : 0]);
      return responder(res, 200, { ok: true, nombre: u.nombre, minutos: min });
    }
    if (req.method === 'POST' && ruta === 'admin/anuncio') {
      const b = await leerCuerpo(req, 2048), texto = String(b.texto ?? '').replace(/\s+/g, ' ').trim().slice(0, 200), horas = Math.max(1, Math.min(24 * 30, Math.floor(Number(b.horas) || 48)));
      if (texto.length < 3) throw new Err(422, 'Escribe el anuncio (mínimo 3 caracteres).');
      const a = { id: Date.now(), texto, hasta: Date.now() + horas * 3600000 };
      await db.run(Q.ponerConfig, ['anuncio', JSON.stringify(a)]); anuncioCache = { t: Date.now(), v: a };
      if (b.push) difundirPush('📢 Galaxy Invaders', texto).catch(() => {});
      return responder(res, 200, { ok: true, anuncio: a });
    }
    if (req.method === 'DELETE' && ruta === 'admin/anuncio') {
      await db.run(Q.ponerConfig, ['anuncio', 'null']); anuncioCache = { t: Date.now(), v: null };
      return responder(res, 200, { ok: true });
    }
    if (req.method === 'GET' && ruta === 'admin/anuncio') { const f = await db.get(Q.leerConfig, ['anuncio']); let a = null; try { a = f ? JSON.parse(f.valor) : null; } catch {} return responder(res, 200, { anuncio: a && a.hasta > Date.now() ? a : null }); }
    if (req.method === 'GET' && ruta === 'admin/eventos') return responder(res, 200, { eventos: (await db.all(Q.eventosAdmin)).map(e => ({ id: Number(e.id), nombre: e.nombre, tipo: e.tipo, factor: Number(e.factor), inicio: Number(e.inicio), fin: Number(e.fin) })), ahora: Date.now() });
    if (req.method === 'POST' && ruta === 'admin/eventos') {
      const b = await leerCuerpo(req, 1024), nombre = String(b.nombre ?? '').trim().slice(0, 40), tipo = String(b.tipo);
      const factor = Math.round(Number(b.factor) * 100) / 100, inicio = Number(b.inicio), fin = Number(b.fin);
      if (nombre.length < 3) throw new Err(422, 'Pon un nombre al evento (mínimo 3 caracteres).');
      if (!['gemas', 'xp'].includes(tipo)) throw new Err(422, 'Tipo no válido.');
      if (!(factor >= 1.25 && factor <= 5)) throw new Err(422, 'El multiplicador debe estar entre 1,25 y 5.');
      if (!Number.isFinite(inicio) || !Number.isFinite(fin) || fin <= inicio || fin - inicio > 14 * 864e5 || fin < Date.now()) throw new Err(422, 'Fechas no válidas (máximo 14 días de duración).');
      await db.run(Q.crearEvento, [nombre, tipo, factor, inicio, fin]); eventosCache = { t: 0, v: [] };
      return responder(res, 201, { ok: true });
    }
    if (req.method === 'DELETE' && ruta.startsWith('admin/eventos/')) { await db.run(Q.borrarEvento, [Number(ruta.slice(14))]); eventosCache = { t: 0, v: [] }; return responder(res, 200, { ok: true }); }
    if (req.method === 'GET' && ruta === 'admin/chat') return responder(res, 200, { mensajes: (await db.all(Q.chatAdmin)).map(m => ({ id: Number(m.id), nombre: m.nombre, texto: m.texto, fecha: Number(m.fecha) })) });
    if (req.method === 'DELETE' && ruta.startsWith('admin/chat/')) { await db.run(Q.borrarMensaje, [Number(ruta.slice(11))]); return responder(res, 200, { ok: true }); }
    if (req.method === 'GET' && ruta === 'admin/clanes') return responder(res, 200, { clanes: (await db.all(Q.clanesAdmin)).map(c => ({ id: Number(c.id), nombre: c.nombre, etiqueta: c.etiqueta, miembros: Number(c.miembros) })) });
    if (req.method === 'DELETE' && ruta.startsWith('admin/clan/')) { await db.run(Q.borrarClan, [Number(ruta.slice(11))]); return responder(res, 200, { ok: true }); }
    if (req.method === 'DELETE' && ruta.startsWith('admin/jugador/')) {
      const n = decodeURIComponent(ruta.slice(14)), u = await db.get(Q.usuarioPorNombre, [n]);
      if (!u) throw new Err(404, 'No existe');
      await db.run(Q.borrarPartidasDe, [u.id]); await db.run(Q.borrarUsuario, [u.id]); sesCache.clear(); return responder(res, 200, { ok: true });
    }
  }
  throw new Err(404, 'No encontrado');
}

/* ---------- servidor ---------- */
const ESTATICOS = {
  '/manifest.webmanifest': ['application/manifest+json; charset=utf-8', 'no-cache', 'manifest.webmanifest'],
  '/sw.js': ['text/javascript; charset=utf-8', 'no-cache', 'sw.js'],
  '/icono-192.png': ['image/png', 'public, max-age=86400', 'icono-192.png'],
  '/icono-512.png': ['image/png', 'public, max-age=86400', 'icono-512.png'],
  '/admin': ['text/html; charset=utf-8', 'no-cache', 'admin.html']
};
const HTML = () => fs.readFileSync(path.join(PUBLIC, 'index.html'));
const servidor = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url.pathname.slice(5).replace(/\/$/, ''), url);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new Err(405, 'Método no permitido');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...CABECERAS });
      return res.end(req.method === 'HEAD' ? undefined : HTML());
    }
    const est = ESTATICOS[url.pathname];                       // app instalable: manifiesto, service worker, iconos y panel
    if (est) {
      const f = path.join(PUBLIC, est[2]);
      if (!fs.existsSync(f)) throw new Err(404, 'No encontrado');
      res.writeHead(200, { 'Content-Type': est[0], 'Cache-Control': est[1], ...CABECERAS });
      return res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(f));
    }
    throw new Err(404, 'No encontrado');
  } catch (e) {
    if (!(e instanceof Err)) console.error(e);
    if (!res.headersSent) responder(res, e.estado || 500, { error: e.estado ? e.message : 'Error del servidor' });
  }
});

/* ---------- Cooperativo (WebSocket): salas de 2 jugadores; el servidor solo reenvía mensajes ---------- */
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 }), salas = new Map();
const enviarWs = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
const difundirSala = (sala, m) => sala.j.forEach(ws => enviarWs(ws, m));
const infoSala = (codigo, sala) => ({ t: 'sala', codigo, jugadores: sala.j.map(x => x.nombre), iniciada: sala.iniciada });
function salirSala(ws) {
  const sala = salas.get(ws.sala); if (!sala) return;
  sala.j = sala.j.filter(x => x !== ws); const codigo = ws.sala; ws.sala = null;
  if (!sala.j.length) return salas.delete(codigo);
  sala.iniciada = false; difundirSala(sala, { t: 'companero_salio' }); difundirSala(sala, infoSala(codigo, sala));
}
async function registrarCoop(sala) {                  // el servidor mide el tiempo y suma los puntos que cada uno fue enviando
  if (sala.registrado || !sala.inicio) return; sala.registrado = true; clearTimeout(sala.temp);
  const [a, b] = sala.jugadores; if (!a || !b || a.uid === b.uid) return;
  const total = a.ult.puntos + b.ult.puntos, oleada = Math.max(a.ult.oleada, b.ult.oleada, 1), dur = (Date.now() - sala.inicio) / 1000;
  if (dur < 20 || total < 100 || !ritmoPlausible(total / 2, oleada, dur)) return;
  const [j1, j2] = a.uid < b.uid ? [a.uid, b.uid] : [b.uid, a.uid];
  try { await db.run(Q.ponerCoop, [j1, j2, total, oleada, Date.now()]); } catch (e) { console.error('coop', e.message); }
}
const num = (v, a, b) => Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : 0;
function conectarWs(ws, nombre, uid) {
  ws.nombre = nombre; ws.uid = uid; ws.ult = { puntos: 0, oleada: 1 }; ws.sala = null; ws.msgs = 0; ws.vivo = true;
  const reloj = setInterval(() => { ws.msgs = 0; if (!ws.vivo) return ws.terminate(); ws.vivo = false; ws.ping(); }, 5000);
  ws.on('pong', () => { ws.vivo = true; });
  ws.on('message', raw => {
    if (++ws.msgs > 60) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'crear' && !ws.sala) {
      if (salas.size >= 200) return enviarWs(ws, { t: 'error', m: 'Ahora mismo no se pueden crear más salas.' });
      let c; do { c = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[crypto.randomInt(24)]).join(''); } while (salas.has(c));
      const sala = { j: [ws], iniciada: false }; salas.set(c, sala); ws.sala = c; enviarWs(ws, infoSala(c, sala));
    } else if (m.t === 'unir' && !ws.sala) {
      const c = String(m.codigo ?? '').toUpperCase().slice(0, 4), sala = salas.get(c);
      if (!sala || sala.j.length >= 2 || sala.iniciada) return enviarWs(ws, { t: 'error', m: 'Esa sala no existe o ya está completa.' });
      sala.j.push(ws); ws.sala = c; difundirSala(sala, infoSala(c, sala));
    } else if (m.t === 'empezar') {
      const sala = salas.get(ws.sala);
      if (sala && sala.j[0] === ws && sala.j.length === 2 && !sala.iniciada) { sala.iniciada = true; sala.inicio = Date.now(); sala.registrado = false; sala.fines = new Set(); sala.jugadores = [...sala.j]; sala.j.forEach(x => { x.ult = { puntos: 0, oleada: 1 }; }); difundirSala(sala, { t: 'empezar' }); }
    } else if (m.t === 'estado') {
      const sala = salas.get(ws.sala), otro = sala?.j.find(x => x !== ws);
      if (sala?.iniciada) ws.ult = { puntos: Math.max(ws.ult.puntos, num(m.puntos, 0, 3e6)), oleada: Math.max(ws.ult.oleada, num(m.oleada, 1, 500)) };
      if (otro) enviarWs(otro, { t: 'estado', x: num(m.x, 0, 2000), y: num(m.y, 0, 2000), vida: num(m.vida, 0, 999), puntos: num(m.puntos, 0, 3e6), oleada: num(m.oleada, 1, 500), vivo: !!m.vivo, nombre: ws.nombre });
    } else if (m.t === 'fin') {
      const sala = salas.get(ws.sala); if (!sala?.iniciada || sala.registrado) return;
      sala.fines.add(ws); if (sala.fines.size >= 2) registrarCoop(sala); else if (!sala.temp) sala.temp = setTimeout(() => registrarCoop(sala), 6000);
    } else if (m.t === 'salir') salirSala(ws);
  });
  ws.on('close', () => { clearInterval(reloj); salirSala(ws); });
  ws.on('error', () => {});
}
servidor.on('upgrade', async (req, socket, head) => {
  try {
    const url = new URL(req.url, 'http://x'), token = url.searchParams.get('t') || '';
    if (url.pathname !== '/ws' || !/^[\w-]{20,80}$/.test(token)) return socket.destroy();
    const s = await db.get(Q.sesion, [sha(token), Date.now()]);
    if (!s) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => conectarWs(ws, s.nombre, Number(s.usuario_id)));
  } catch { socket.destroy(); }
});

/* ---------- Avisos push: solo se envían mientras el servidor está despierto; sin consultas a la base de datos salvo al cambiar de día o de semana ---------- */
async function difundirPush(titulo, texto) {
  if (!PUSH_OK) return;
  for (const s of await db.all(Q.suscripciones)) {
    try { await webpush.sendNotification(JSON.parse(s.datos), JSON.stringify({ titulo, texto }), { TTL: 6 * 3600 }); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await db.run(Q.borrarSuscripcion, [s.endpoint]).catch(() => {}); }
  }
}
let diaAvisado = null, tempAvisada = temporadaDe().n;
async function vigilante() {
  if (!PUSH_OK) return;
  const dia = diaDe();
  if (diaAvisado === null) diaAvisado = (await db.get(Q.leerConfig, ['push_dia']))?.valor || '';
  if (dia !== diaAvisado) {
    diaAvisado = dia; await db.run(Q.ponerConfig, ['push_dia', dia]);
    await difundirPush('📅 Nuevo desafío diario', `Hoy: ${NOMBRES_RETO[Math.floor(Date.now() / 864e5) % NOMBRES_RETO.length]}. ¡Juega y sube en el ranking!`);
  }
  const t = temporadaDe().n;
  if (t !== tempAvisada) { tempAvisada = t; await cerrarTemporadas(); await difundirPush('🏆 Temporada cerrada', 'Entra para cobrar tu premio y empezar la nueva temporada.'); }
}

abrirDB().then(() => {
  setInterval(() => vigilante().catch(() => {}), 60 * 1000).unref();
  setInterval(() => db.run(Q.limpiarSesiones, [Date.now()]).catch(() => {}), 3600 * 1000).unref();
  servidor.listen(PORT, '0.0.0.0', () => console.log(`Galaxy Invaders en el puerto ${PORT} · base de datos: ${db.tipo === 'postgres' ? 'PostgreSQL' : DB_PATH}`));
}).catch(e => { console.error('No se pudo abrir la base de datos:', e.message); process.exit(1); });
