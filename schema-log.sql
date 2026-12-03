-- Registro modifiche (change log) per noleggi e clienti.
-- Da lanciare UNA volta dal terminale di VS Code:
--   npx wrangler d1 execute shaka-clients --remote --file=schema-log.sql
CREATE TABLE IF NOT EXISTS change_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,              -- data/ora ISO
  who         TEXT,                       -- email operatore, o 'check-in'
  action      TEXT NOT NULL,              -- new | created | added | updated | deleted
  entity      TEXT NOT NULL,              -- client | rental
  entity_id   INTEGER,                    -- id del record toccato
  client_id   INTEGER,                    -- cliente collegato
  client_name TEXT,                       -- nome cliente al momento (denormalizzato)
  before_json TEXT,                       -- stato prima (NULL per creazioni)
  after_json  TEXT                        -- stato dopo (NULL per eliminazioni)
);
CREATE INDEX IF NOT EXISTS idx_change_log_at ON change_log (at DESC);
CREATE INDEX IF NOT EXISTS idx_change_log_client ON change_log (client_id);
