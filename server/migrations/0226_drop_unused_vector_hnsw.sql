-- Workspace search ranks by distance and chunk ID within the allowed content.
-- Keep the content_id index. The global graph adds work to every vector write.
DROP INDEX IF EXISTS rag_chunk_vectors_2560_embedding_idx;
