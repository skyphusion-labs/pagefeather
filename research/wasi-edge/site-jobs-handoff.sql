CREATE TABLE IF NOT EXISTS site_mail_handoff (
  id INTEGER PRIMARY KEY CHECK (id = 1)
) STRICT;

CREATE TRIGGER IF NOT EXISTS site_mail_handoff_freezes_snapshot
BEFORE UPDATE ON fixture
WHEN EXISTS (SELECT 1 FROM site_mail_handoff WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'WordPress site is frozen for handoff');
END;
