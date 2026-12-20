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
