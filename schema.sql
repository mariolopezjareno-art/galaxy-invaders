-- Base de datos de Galaxy Invaders (SQLite)
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS usuarios (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  sal     TEXT NOT NULL,            -- sal aleatoria de la contraseña
  hash    TEXT NOT NULL,            -- scrypt(contraseña, sal); la contraseña nunca se guarda
  creado  INTEGER NOT NULL,         -- milisegundos Unix
  ultimo  INTEGER NOT NULL          -- último inicio de sesión
);

CREATE TABLE IF NOT EXISTS sesiones (
  token_hash TEXT PRIMARY KEY,      -- sha256 del token; el token solo lo tiene el jugador
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  creada     INTEGER NOT NULL,
  expira     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS guardados (
  usuario_id INTEGER PRIMARY KEY REFERENCES usuarios(id) ON DELETE CASCADE,
  perfil     TEXT NOT NULL,         -- JSON: monedas, aspectos, mejoras, misiones...
  partida    TEXT,                  -- JSON de la partida en curso (o NULL)
  records    TEXT NOT NULL,         -- JSON: mejores partidas
  ajustes    TEXT NOT NULL,         -- JSON: sonido, dificultad...
  ts         INTEGER NOT NULL       -- versión (hora del servidor, ms)
);

CREATE TABLE IF NOT EXISTS config (
  clave TEXT PRIMARY KEY,
  valor TEXT NOT NULL              -- p. ej. el código de administrador (hash con sal)
);

CREATE TABLE IF NOT EXISTS partidas (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  puntos     INTEGER NOT NULL,
  oleada     INTEGER NOT NULL,
  nivel      INTEGER NOT NULL,
  dif        TEXT NOT NULL,
  fecha      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_partidas_puntos ON partidas(puntos DESC);
CREATE INDEX IF NOT EXISTS idx_partidas_oleada ON partidas(oleada DESC);
CREATE INDEX IF NOT EXISTS idx_partidas_usuario ON partidas(usuario_id, fecha);

CREATE TABLE IF NOT EXISTS titulos (
  usuario_id INTEGER PRIMARY KEY REFERENCES usuarios(id) ON DELETE CASCADE,
  titulo     TEXT,
  owner      INTEGER NOT NULL DEFAULT 0     -- 1 = puede usar el título exclusivo Owner (solo lo concede el admin)
);

CREATE TABLE IF NOT EXISTS concedidos (          -- títulos concedidos por el servidor (p. ej. Campeón de temporada)
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  titulo     TEXT NOT NULL,
  PRIMARY KEY (usuario_id, titulo)
);

CREATE TABLE IF NOT EXISTS premios (             -- premios de fin de temporada pendientes de cobrar
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  temporada  INTEGER NOT NULL,
  puesto     INTEGER NOT NULL,
  gemas      INTEGER NOT NULL,
  cobrado    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (usuario_id, temporada)
);

CREATE TABLE IF NOT EXISTS retos (               -- mejor resultado de cada jugador en el desafío de cada día
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  dia        TEXT NOT NULL,
  puntos     INTEGER NOT NULL,
  oleada     INTEGER NOT NULL,
  PRIMARY KEY (usuario_id, dia)
);

CREATE TABLE IF NOT EXISTS supervivencia (       -- mejor tiempo aguantado en el modo Supervivencia
  usuario_id INTEGER PRIMARY KEY REFERENCES usuarios(id) ON DELETE CASCADE,
  segundos   INTEGER NOT NULL,
  oleada     INTEGER NOT NULL,
  puntos     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS clanes (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre   TEXT NOT NULL,
  etiqueta TEXT NOT NULL,
  creado   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS clanes_nombre_unico ON clanes (LOWER(nombre));

CREATE TABLE IF NOT EXISTS miembros (
  usuario_id INTEGER PRIMARY KEY REFERENCES usuarios(id) ON DELETE CASCADE,
  clan_id    INTEGER NOT NULL REFERENCES clanes(id) ON DELETE CASCADE,
  rol        TEXT NOT NULL,
  desde      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS clan_cobros (         -- premio semanal de la misión de clan, una vez por jugador y semana
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  semana     INTEGER NOT NULL,
  PRIMARY KEY (usuario_id, semana)
);

CREATE TABLE IF NOT EXISTS mensajes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  texto      TEXT NOT NULL,
  fecha      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS silencios (
  usuario_id INTEGER PRIMARY KEY REFERENCES usuarios(id) ON DELETE CASCADE,
  hasta      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS suscripciones (       -- avisos push (opcionales)
  endpoint TEXT PRIMARY KEY,
  usuario_id INTEGER REFERENCES usuarios(id) ON DELETE CASCADE,
  datos    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS coop (                -- mejor resultado de cada pareja en cooperativo
  j1      INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  j2      INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  puntos  INTEGER NOT NULL,
  oleada  INTEGER NOT NULL,
  fecha   INTEGER NOT NULL,
  PRIMARY KEY (j1, j2)
);

CREATE TABLE IF NOT EXISTS amistades (           -- de -> a: 'pend' = solicitud enviada, 'ok' = amigos
  de     INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  a      INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  estado TEXT NOT NULL,
  fecha  BIGINT NOT NULL,
  PRIMARY KEY (de, a)
);

CREATE TABLE IF NOT EXISTS eventos (             -- eventos programados por el administrador
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre TEXT NOT NULL,
  tipo   TEXT NOT NULL,
  factor REAL NOT NULL,
  inicio BIGINT NOT NULL,
  fin    BIGINT NOT NULL
);
