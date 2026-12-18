-- Use with psql -XAt and the bundled peer's verify-ink command.
SELECT json_build_object(
    'document', d.material_id,
    'updates', ARRAY[encode(d.state,'hex')] || ARRAY(
        SELECT encode(u.update,'hex') FROM material_yjs_updates u
        WHERE u.material_id=d.material_id ORDER BY u.seq
    )
)
FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id
WHERE m.kind='canvas';
