-- The Internal plan's limits, for ONE explicitly selected environment. Run it
-- as the database owner once the API, Ops and the ingest host all run a release
-- with migration 0230, then restart them: they read plan_limits only at
-- startup. openwiki/deployment-runbook.md §8 has the steps.
--
-- Pro's credits, upload, image and text limits (developers need no extra
-- credits, Epo 2026-12-28) are copied from its row as it is now, so run this
-- again after changing one of Pro's.
INSERT INTO plan_limits (
  plan_tier, storage_limit_bytes, owned_workspace_limit, files_per_workspace,
  topics_per_workspace, item_banks_per_user, questions_per_item_bank,
  credit_limit_micros, source_file_max_bytes, files_per_upload,
  image_max_bytes, text_file_max_bytes
)
SELECT 'internal', 20000000000, 500, 500, 100, 500, questions_per_item_bank,
  credit_limit_micros, source_file_max_bytes, files_per_upload,
  image_max_bytes, text_file_max_bytes
FROM plan_limits WHERE plan_tier = 'pro'
ON CONFLICT (plan_tier) DO UPDATE SET
  storage_limit_bytes = EXCLUDED.storage_limit_bytes,
  owned_workspace_limit = EXCLUDED.owned_workspace_limit,
  files_per_workspace = EXCLUDED.files_per_workspace,
  topics_per_workspace = EXCLUDED.topics_per_workspace,
  item_banks_per_user = EXCLUDED.item_banks_per_user,
  questions_per_item_bank = EXCLUDED.questions_per_item_bank,
  credit_limit_micros = EXCLUDED.credit_limit_micros,
  source_file_max_bytes = EXCLUDED.source_file_max_bytes,
  files_per_upload = EXCLUDED.files_per_upload,
  image_max_bytes = EXCLUDED.image_max_bytes,
  text_file_max_bytes = EXCLUDED.text_file_max_bytes;
