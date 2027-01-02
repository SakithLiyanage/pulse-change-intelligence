-- Lets housekeeping find snapshots that no change refers to, and files that several snapshots share.
CREATE INDEX detected_changes_previous_snapshot_idx ON detected_changes (previous_snapshot_id);
CREATE INDEX detected_changes_current_snapshot_idx ON detected_changes (current_snapshot_id);
CREATE INDEX monitor_snapshots_storage_idx ON monitor_snapshots (storage_key);
CREATE INDEX monitor_check_runs_snapshot_idx ON monitor_check_runs (snapshot_id);
