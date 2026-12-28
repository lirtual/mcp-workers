-- Keep the existing Cron page query proportional to enabled definitions.
CREATE INDEX workflows_cron_enabled ON workflows(id)
 WHERE state='active' AND deleted_at IS NULL;

-- Retain both active and business-terminal Runs until native proof is known.
CREATE INDEX runs_native_proof_pending ON runs(updated_at DESC,id ASC)
 WHERE start_state='started' AND execution_terminal_proof IS NULL;
