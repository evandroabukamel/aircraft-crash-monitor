-- Semantic search (RAG): one embedding per accident, computed from its location, aircraft and news
-- titles. Lets the natural-language search rank accidents by meaning ("bad weather" finds "storm",
-- "neblina", "Unwetter"). Rows are written by the collector (`embed` script and the cron) and
-- read by the API. The vector is stored as base64 of little-endian float32 values: plain TEXT works
-- the same on PostgreSQL and on TiDB's PostgreSQL-compatible gateway, with no vector extension.
CREATE TABLE accident_embeddings (
  accident_id BIGINT PRIMARY KEY REFERENCES accidents (id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  vector      TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
