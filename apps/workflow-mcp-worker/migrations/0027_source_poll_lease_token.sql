ALTER TABLE source_poll_state ADD COLUMN lease_token TEXT;
ALTER TABLE source_poll_state ADD COLUMN progress_cursor TEXT;
ALTER TABLE source_poll_state ADD COLUMN pending_progress_cursor TEXT;
