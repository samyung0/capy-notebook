-- Sample only the disposable gateway database with psql -XAtf. The
-- cumulative counters are differenced between samples by the report.
SELECT json_build_object(
    't',extract(epoch FROM clock_timestamp()),
    'db_bytes',pg_database_size(datname),
    'commits',xact_commit, 'rollbacks',xact_rollback,
    'hits',blks_hit, 'reads',blks_read, 'temp_bytes',temp_bytes,
    'rows_written',tup_inserted+tup_updated+tup_deleted,
    'deadlocks',deadlocks, 'wal_bytes',pg_wal_lsn_diff(pg_current_wal_lsn(),'0/0'),
    'connections',sessions.n, 'active',sessions.active, 'locked',sessions.locked
)
FROM pg_stat_database
CROSS JOIN (
    SELECT count(*) AS n, count(*) FILTER(WHERE state='active') AS active,
           count(*) FILTER(WHERE wait_event_type='Lock') AS locked
    FROM pg_stat_activity
    WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()
) sessions
WHERE datname=current_database();
\watch 1
