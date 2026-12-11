-- Avvisi "cliente shop da completare": contatore delle notifiche gia' inviate (0..4).
-- Esistenti a 0, quindi riceveranno gli avvisi dovuti ai prossimi giri del cron.
ALTER TABLE clients ADD COLUMN incomplete_notified INTEGER NOT NULL DEFAULT 0;
