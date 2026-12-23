CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  side TEXT NOT NULL DEFAULT 'Buyer',
  stage TEXT NOT NULL DEFAULT 'New Lead',
  property_address TEXT NOT NULL DEFAULT '',
  target_area TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL DEFAULT 0,
  commission_rate REAL NOT NULL DEFAULT 3.0,
  inspection_date TEXT NOT NULL DEFAULT '',
  appraisal_date TEXT NOT NULL DEFAULT '',
  closing_date TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deals_stage ON deals(stage) WHERE archived=0;
CREATE INDEX IF NOT EXISTS idx_deals_contact ON deals(contact_id) WHERE archived=0;
CREATE INDEX IF NOT EXISTS idx_deals_closing ON deals(closing_date) WHERE archived=0;
PRAGMA optimize;
