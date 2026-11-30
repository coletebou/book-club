CREATE TABLE cal_backend_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  overrides TEXT NOT NULL CHECK (json_valid(overrides) AND json_type(overrides) = 'object')
);

CREATE TABLE cal_backend_audit (
  id INTEGER PRIMARY KEY,
  actor_user_id TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  changes TEXT NOT NULL CHECK (json_valid(changes) AND json_type(changes) = 'object')
);
