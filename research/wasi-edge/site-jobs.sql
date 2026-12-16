CREATE TABLE site_mail_outbox (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL,
  claimed_at INTEGER,
  provider_status INTEGER,
  email_id TEXT
) STRICT;
