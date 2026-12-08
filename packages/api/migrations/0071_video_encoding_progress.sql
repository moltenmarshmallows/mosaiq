-- Last reported encode progress (0–100) from the media pipeline; NULL until
-- the first progress callback or for rows predating callbacks. Reset to 100
-- on fully_processed so stale mid-encode values can't linger.
ALTER TABLE videos ADD COLUMN encoding_progress REAL;
