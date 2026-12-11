-- Display-only deadline from the existing signed Ready; never a release predicate.
ALTER TABLE session_executions ADD COLUMN deadline_at INTEGER;
