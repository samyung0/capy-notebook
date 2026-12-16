-- Chat's Muse Ember 1.1 moves to OpenRouter's paid slug (Epo 2026-12-16).
-- OpenRouter stopped serving the free meta/muse-ember-1.1:free: chat got 404
-- "This model is unavailable for free... use this slug instead:
-- meta/muse-ember-1.1" (Sentry CAPY-BACKEND-20). The paid slug lists Meta's
-- price, $0.07 / $0.35 per million, which 0221's 140 / 700 already charge.
--
-- The newest enabled free row, with any Ops edits, is copied to the paid slug,
-- and the free rows and capacity leave, as 0222 removed GLM and MiniMax: no
-- production data depends on them. Its capacity moves with it where the
-- environment has one.
DO $$
DECLARE
  current_config model_configs%ROWTYPE;
BEGIN
  PERFORM version FROM model_registry_state WHERE id = true FOR UPDATE;
  SELECT * INTO current_config FROM model_configs
  WHERE provider_slug = 'openrouter' AND model_slug = 'meta/muse-ember-1.1:free'
    AND enabled
  ORDER BY version DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no enabled OpenRouter meta/muse-ember-1.1:free row to move';
  END IF;
  DELETE FROM model_configs
  WHERE provider_slug = 'openrouter' AND model_slug = 'meta/muse-ember-1.1:free';
  current_config.model_slug := 'meta/muse-ember-1.1';
  SELECT COALESCE(max(version), 0) + 1 INTO current_config.version FROM model_configs
  WHERE provider_slug = 'openrouter' AND model_slug = 'meta/muse-ember-1.1';
  current_config.created_at := now();
  current_config.updated_at := now();
  current_config.created_by := 'migration:0223';
  current_config.updated_by := 'migration:0223';
  INSERT INTO model_configs SELECT current_config.*;
  UPDATE model_registry_state SET version = version + 1, updated_at = now();
END $$;

INSERT INTO model_capacities (provider, model, concurrency_total)
SELECT provider, 'meta/muse-ember-1.1', concurrency_total FROM model_capacities
WHERE provider = 'openrouter' AND model = 'meta/muse-ember-1.1:free'
ON CONFLICT (provider, model) DO NOTHING;
DELETE FROM model_capacities
WHERE provider = 'openrouter' AND model = 'meta/muse-ember-1.1:free';

-- A database built from migrations, as production's will be, starts where
-- UAT's catalog stands (Epo 2026-12-16, after diffing the two). These values
-- were Ops edits on UAT that no migration carried; on UAT nothing changes.
-- Direct DeepSeek Flash charges DeepSeek's peak price (Epo 2026-10-30) and
-- offers mid, high and max. Qwen3-Embedding-4B lists at $0.02 per million, 40
-- micros at 2,000 per dollar per million (0030 used the older 2,500); a
-- retrieval row keeps its identity, so its rates change in place. OpenRouter's
-- 1017 has a 1,048,576-token context and is named for OpenRouter.
UPDATE model_configs
SET micros_per_input_token = 600, micros_per_cached_input_token = 12,
  micros_per_output_token = 2400, thinking_levels = ARRAY['mid','high','max'],
  updated_at = now(), updated_by = 'migration:0223'
WHERE enabled AND provider_slug = 'deepseek' AND model_slug = 'deepseek-flash'
  AND (micros_per_input_token, micros_per_cached_input_token, micros_per_output_token, thinking_levels)
    IS DISTINCT FROM (600, 12, 2400, ARRAY['mid','high','max']);
UPDATE model_configs
SET micros_per_input_token = 40, micros_per_output_token = 40,
  updated_at = now(), updated_by = 'migration:0223'
WHERE enabled AND provider_slug = 'deepinfra' AND model_slug = 'Qwen/Qwen3-Embedding-4B'
  AND (micros_per_input_token, micros_per_output_token) IS DISTINCT FROM (40, 40);
UPDATE model_configs
SET context_window_tokens = 1048576, provider_name = 'OpenRouter',
  updated_at = now(), updated_by = 'migration:0223'
WHERE enabled AND provider_slug = 'openrouter' AND model_slug = 'deepseek/deepseek-v4.1-flash-1017'
  AND (context_window_tokens, provider_name) IS DISTINCT FROM (1048576, 'OpenRouter');
UPDATE model_registry_state SET version = version + 1, updated_at = now();
