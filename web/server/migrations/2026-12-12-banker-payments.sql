-- Banker role + display-only payments module.
-- Not applied automatically to SQLite Cloud; run it against the hosted
-- database by hand (the app never runs DDL there).
CREATE TABLE IF NOT EXISTS banker_payments (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id      INTEGER NOT NULL REFERENCES companies(id),
    direction       TEXT NOT NULL CHECK (direction IN ('RECEIVED', 'DONE')),
    payment_date    TEXT NOT NULL,
    counterparty    TEXT NOT NULL,
    amount          REAL NOT NULL,
    notes           TEXT,
    created_by      INTEGER REFERENCES users(id),
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_banker_payments_date ON banker_payments(company_id, payment_date);

INSERT OR IGNORE INTO roles (name, description)
VALUES ('Banker', 'Payments received and made (display only)');
