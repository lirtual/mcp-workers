-- A failure notification has its own durable identity and send receipt.
-- A missed Cron admission has no Run; never create a synthetic Run for it.
CREATE TABLE workflow_failure_notifications (
 id TEXT PRIMARY KEY,
 workflow_id TEXT NOT NULL REFERENCES workflows(id),
 version_id TEXT NOT NULL REFERENCES workflow_versions(id),
 run_id TEXT REFERENCES runs(id),
 admission_key TEXT,
 outcome TEXT NOT NULL CHECK(outcome IN ('failed','indeterminate','not_started')),
 error_code TEXT,
 occurred_at INTEGER NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected','unknown','not_sent')),
 invocation_id TEXT UNIQUE,
 input_digest TEXT,
 deployment_id TEXT,
 contract_digest TEXT,
 receipt_code TEXT,
 updated_at INTEGER NOT NULL
);
CREATE INDEX failure_notifications_pending ON workflow_failure_notifications(occurred_at,id) WHERE status='pending';
CREATE INDEX failure_notifications_by_run ON workflow_failure_notifications(run_id);
CREATE INDEX failure_notifications_by_workflow ON workflow_failure_notifications(workflow_id,occurred_at DESC);
CREATE INDEX runs_unsettled_recovery ON runs(updated_at,id) WHERE outcome IN ('queued','running');

-- All real business-terminal transitions record notification intent atomically.
-- Reserving is not sending; a cancelled child which never began is not a failure.
CREATE TRIGGER enqueue_workflow_failure_notification
AFTER UPDATE OF outcome ON runs
WHEN OLD.outcome IN ('queued','running') AND NEW.outcome IN ('failed','indeterminate')
 AND COALESCE(NEW.error_code,'')!='child_cancel_requested'
BEGIN
 INSERT OR IGNORE INTO workflow_failure_notifications
  (id,workflow_id,version_id,run_id,admission_key,outcome,error_code,occurred_at,updated_at)
 SELECT
  CASE WHEN NEW.parent_run_id IS NULL AND substr(NEW.admission_key,1,5)='cron-'
   THEN 'cron:'||NEW.workflow_id||':'||NEW.admission_key ELSE 'run:'||NEW.id END,
  NEW.workflow_id,NEW.version_id,NEW.id,NEW.admission_key,
  NEW.outcome,NEW.error_code,NEW.updated_at,NEW.updated_at
 FROM workflow_versions v
 WHERE v.id=NEW.version_id AND v.workflow_id=NEW.workflow_id
  AND CASE WHEN json_valid(v.plan) THEN json_extract(v.plan,'$.failure_notification')=1 ELSE 0 END;
END;
