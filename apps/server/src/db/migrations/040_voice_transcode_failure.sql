-- A voice note whose recording could not be made web-safe says why (D358): an error class, never
-- the tool's own output, and how many times its writer has asked for another try.
ALTER TABLE comment_media ADD COLUMN transcode_error TEXT CHECK (transcode_error IN ('timeout', 'unreadable', 'unavailable', 'other'));
ALTER TABLE comment_media ADD COLUMN transcode_retries INTEGER NOT NULL DEFAULT 0;
