-- Run before and after a step with the statements overlay enabled.
-- Query ids stay stable on the same server. Keep the normalized SQL local.
SELECT json_build_object(
 'id',queryid::text, 'calls',calls, 'plans',plans,
 'exec_ms',total_exec_time, 'plan_ms',total_plan_time,
 'reads',shared_blks_read, 'writes',shared_blks_dirtied,
 'query',left(regexp_replace(query,'\s+',' ','g'),280)
)
FROM pg_stat_statements
WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
    AND toplevel AND calls>0;
