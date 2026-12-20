-- Galaxy Invaders: esquema para PostgreSQL (Neon, Aiven, Supabase...)
CREATE TABLE IF NOT EXISTS usuarios (
  id      BIGSERIAL PRIMARY KEY,
  nombre  TEXT NOT NULL,
  sal     TEXT NOT NULL,
  hash    TEXT NOT NULL,
  creado  BIGINT NOT NULL,
  ultimo  BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS usuarios_nombre_unico ON usuarios (LOWER(nombre));

CREATE TABLE IF NOT EXISTS sesiones (
  token_hash TEXT PRIMARY KEY,
  usuario_id BIGINT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  creada     BIGINT NOT NULL,
  expira     BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS guardados (
  usuario_id BIGINT PRIMARY KEY REFERENCES usuarios(id) ON DELETE CASCADE,
  perfil     TEXT NOT NULL,
  partida    TEXT,
  records    TEXT NOT NULL,
  ajustes    TEXT NOT NULL,
  ts         BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS config (
  clave TEXT PRIMARY KEY,
  valor TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS partidas (
  id         BIGSERIAL PRIMARY KEY,
  usuario_id BIGINT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  puntos     INTEGER NOT NULL,
  oleada     INTEGER NOT NULL,
  nivel      INTEGER NOT NULL,
  dif        TEXT NOT NULL,
  fecha      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_partidas_puntos ON partidas(puntos DESC);
CREATE INDEX IF NOT EXISTS idx_partidas_oleada ON partidas(oleada DESC);
CREATE INDEX IF NOT EXISTS idx_partidas_usuario ON partidas(usuario_id, fecha);

CREATE TABLE IF NOT EXISTS titulos (
  usuario_id BIGINT PRIMARY KEY REFERENCES usuarios(id) ON DELETE CASCADE,
  titulo     TEXT,
  owner      INTEGER NOT NULL DEFAULT 0     -- 1 = puede usar el título exclusivo Owner (solo lo concede el admin)
);
