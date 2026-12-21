'use strict';
/* Servidor de Galaxy Invaders: sirve el juego y guarda cuentas, progreso y ranking.
   Sin dependencias: solo Node 22+ (usa node:sqlite). Arranque:  node server.js */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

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
const TITULOS_VALIDOS = new Set(['recluta', 'primerVuelo', 'cazador', 'exterminador', 'azote', 'matajefes', 'rompedioses', 'imparable', 'maestroCombo', 'veterano', 'leyenda', 'mito', 'santa', 'heroeNavidad', 'coleccionista', 'owner', 'campeon', 'fundador', 'pase', 'verdugo0', 'verdugo1', 'verdugo2', 'verdugo3', 'verdugo4', 'verdugo5']);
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
  ponerSuperv: `INSERT INTO supervivencia (usuario_id, segundos, oleada, puntos) VALUES (?, ?, ?, ?) ON CONFLICT (usuario_id) DO UPDATE SET segundos = excluded.segundos, oleada = excluded.oleada, puntos = excluded.puntos`,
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
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};
async function usuarioDe(req) {
  const m = /^Bearer ([\w-]{20,80})$/.exec(req.headers.authorization || '');
  if (!m) throw new Err(401, 'Sesión no válida');
  const s = await db.get(Q.sesion, [sha(m[1]), Date.now()]);
  if (!s) throw new Err(401, 'Sesión caducada');
  return { id: s.usuario_id, nombre: s.nombre, tokenHash: sha(m[1]) };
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

/* ---------- API ---------- */
async function api(req, res, ruta, url) {
  const ip = ipDe(req);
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
    const perm = await titulosPermitidos(j.id), r = await db.get(Q.resumenJugador, [j.id]), col = {};
    for (const k of ['casco', 'detalle', 'cabina', 'fuego', 'laser', 'escudo']) { const c = colorHex(p.colores?.[k]); if (c) col[k] = c; }
    const titulo = perm.elegido && tituloValido(perm, perm.elegido) ? perm.elegido : (perm.owner ? 'owner' : null);
    return responder(res, 200, { nombre: j.nombre, desde: Number(j.creado), titulo, owner: perm.owner, especiales: perm.concedidos,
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

  if (req.method === 'POST' && ruta === 'premios/cobrar') {          // cobra los premios de temporada pendientes (se marcan cobrados a la vez)
    const u = await usuarioDe(req);
    await cerrarTemporadas();
    const filas = await db.all(Q.cobrarPremios, [u.id]);
    return responder(res, 200, { premios: filas.map(f => ({ temporada: Number(f.temporada), puesto: Number(f.puesto), gemas: Number(f.gemas) })), gemas: filas.reduce((a, f) => a + Number(f.gemas), 0) });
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
      if (b.puntos > b.oleada * 60000 * 3 + 5000) throw new Err(422, 'Puntuación no plausible.');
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
    if (b.puntos > b.oleada * 60000 + 5000) throw new Err(422, 'Puntuación no plausible.');
    const ultima = (await db.get(Q.ultimaPartida, [u.id])).f || 0;
    if (Date.now() - ultima < 15000) throw new Err(429, 'Demasiado pronto desde tu última partida.');
    await db.run(Q.crearPartida, [u.id, b.puntos, b.oleada, b.nivel, b.dif, Date.now()]);
    const v = (await db.get(Q.mejorPuntos, [u.id])).v;
    return responder(res, 201, { ok: true, puesto: (await db.get(Q.posPuntos, [v])).n + 1 });
  }

  if (req.method === 'POST' && ruta === 'salir') {
    const u = await usuarioDe(req); await db.run(Q.borrarSesion, [u.tokenHash]); return responder(res, 200, { ok: true });
  }

  if (ruta.startsWith('admin/')) {                         // solo con ADMIN_KEY y cabecera x-admin-key
    if (!limite('adm:' + ip, 30, 10 * 60 * 1000)) throw new Err(429, 'Demasiados intentos. Espera unos minutos.');
    if (!(await adminValido(req))) throw new Err(403, 'No autorizado');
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
    if (req.method === 'DELETE' && ruta.startsWith('admin/jugador/')) {
      const n = decodeURIComponent(ruta.slice(14)), u = await db.get(Q.usuarioPorNombre, [n]);
      if (!u) throw new Err(404, 'No existe');
      await db.run(Q.borrarPartidasDe, [u.id]); await db.run(Q.borrarUsuario, [u.id]); return responder(res, 200, { ok: true });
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

abrirDB().then(() => {
  setInterval(() => db.run(Q.limpiarSesiones, [Date.now()]).catch(() => {}), 3600 * 1000).unref();
  servidor.listen(PORT, '0.0.0.0', () => console.log(`Galaxy Invaders en el puerto ${PORT} · base de datos: ${db.tipo === 'postgres' ? 'PostgreSQL' : DB_PATH}`));
}).catch(e => { console.error('No se pudo abrir la base de datos:', e.message); process.exit(1); });
