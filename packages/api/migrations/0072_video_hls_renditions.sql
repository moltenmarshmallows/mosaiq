-- Renditions present in the packaged HLS ladder, as a JSON array
-- (e.g. '["720p"]' after preview_ready, '["1080p","720p","480p"]' after
-- fully_processed). NULL for rows predating the pipeline-status callback.
ALTER TABLE videos ADD COLUMN hls_renditions TEXT;
