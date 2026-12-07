-- Per-run recipe on production/packing orders (JSON, per output unit).
-- NULL = order without its own recipe, uses its BOM as before.
-- Mirrors the columns in src/db/schema.ts and ADDED_COLUMNS in bootstrap.ts.
ALTER TABLE production_orders ADD COLUMN components_json TEXT;
ALTER TABLE packing_orders ADD COLUMN components_json TEXT;
