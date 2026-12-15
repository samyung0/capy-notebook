-- Users no longer pick a chat model or its thinking level (Epo 2026-12-15): chat
-- and Generate run on the chat slot's default at its default thinking, which
-- Ops sets (Muse Ember 1.1 at mid from 0221). A user who wants another model
-- uses their own agent over MCP. Each assistant message still records the pin
-- that answered it. No legacy data: the preference columns and the per-user
-- thinking table go with their grants, and Ops no longer remaps preferences.
ALTER TABLE users
  DROP CONSTRAINT users_model_refs_nonempty,
  DROP COLUMN chat_model_provider_slug,
  DROP COLUMN chat_model_slug;

DROP TABLE user_model_reasoning;

-- Nothing writes model_deprecated notifications any more and the app no longer
-- renders them, so the ones already sent go too.
DELETE FROM notifications
WHERE kind = 'system' AND data->>'code' = 'model_deprecated';

-- Direct DeepSeek serves web search alone (Epo 2026-12-15). UAT's operators
-- already moved ghost text, captions and ingest to OpenRouter in Ops; a
-- database built from migrations still had ghost text and ingest on the direct
-- DeepSeek Flash row 0001 seeded. Both blocks copy UAT's rows as they stood on
-- 2026-12-15 and change nothing where those defaults are already in place.
--
-- Ghost text and captions: OpenRouter's DeepSeek V4.1 Flash 1017, as on UAT
-- since 0153. A new version of its newest enabled row (0141 adds one) also
-- serves and defaults editor and captioning, with instant among its levels and
-- as its default as on UAT: ghost text asks for instant, captions turn
-- reasoning off and grading asks for low itself. The old version is disabled,
-- as an Ops save that changes a row's slots does; the slots leave every other
-- row's defaults first, because the one-default-per-slot trigger refuses a
-- second holder.
DO $$
DECLARE
  current_config model_configs%ROWTYPE;
BEGIN
  PERFORM version FROM model_registry_state WHERE id = true FOR UPDATE;
  SELECT * INTO current_config FROM model_configs
  WHERE provider_slug = 'openrouter' AND model_slug = 'deepseek/deepseek-v4.1-flash-1017'
    AND enabled
  ORDER BY version DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no enabled OpenRouter DeepSeek V4.1 Flash 1017 row for ghost text and captions';
  END IF;
  IF current_config.is_default_for @> ARRAY['editor', 'captioning'] THEN
    RETURN;
  END IF;
  UPDATE model_configs SET enabled = false, is_default_for = '{}',
    updated_at = now(), updated_by = 'migration:0222'
  WHERE provider_slug = current_config.provider_slug
    AND model_slug = current_config.model_slug AND version = current_config.version;
  UPDATE model_configs
  SET is_default_for = array_remove(array_remove(is_default_for, 'editor'), 'captioning'),
    updated_at = now(), updated_by = 'migration:0222'
  WHERE is_default_for && ARRAY['editor', 'captioning'];
  SELECT max(version) + 1 INTO current_config.version FROM model_configs
  WHERE provider_slug = current_config.provider_slug AND model_slug = current_config.model_slug;
  current_config.slots := ARRAY(
    SELECT DISTINCT unnest(current_config.slots || ARRAY['editor', 'captioning']) ORDER BY 1
  );
  current_config.is_default_for := ARRAY(
    SELECT DISTINCT unnest(current_config.is_default_for || ARRAY['editor', 'captioning']) ORDER BY 1
  );
  current_config.thinking_levels := ARRAY(
    SELECT level FROM unnest(ARRAY['instant','low','mid','high','max']) AS level
    WHERE level = ANY(current_config.thinking_levels) OR level = 'instant'
  );
  current_config.default_thinking := 'instant';
  current_config.created_at := now();
  current_config.updated_at := now();
  current_config.created_by := 'migration:0222';
  current_config.updated_by := 'migration:0222';
  INSERT INTO model_configs SELECT current_config.*;
  UPDATE model_registry_state SET version = version + 1, updated_at = now();
END $$;

-- Ingest's file descriptors: OpenRouter's DeepSeek V4 Flash 0731, UAT's row
-- (an operator's Ops save of 2026-10-20) at UAT's prices, 42 / 12 / 1056 micros
-- per input / cached input / output token, routed to Reka, then DigitalOcean,
-- then StreamLake (elitellm). Where ingest's default is already 0731 nothing
-- changes; otherwise any enabled 0731 version is disabled and a new one serves
-- and defaults ingest alone. Its capacity is UAT's and production's 32 in
-- flight (deploy/model-capacities.sql) where the environment has none.
DO $$
BEGIN
  PERFORM version FROM model_registry_state WHERE id = true FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM model_configs
    WHERE provider_slug = 'openrouter' AND model_slug = 'deepseek/deepseek-v4-flash-0731'
      AND enabled AND 'ingest' = ANY(is_default_for)
  ) THEN
    RETURN;
  END IF;
  UPDATE model_configs SET enabled = false, is_default_for = '{}',
    updated_at = now(), updated_by = 'migration:0222'
  WHERE provider_slug = 'openrouter' AND model_slug = 'deepseek/deepseek-v4-flash-0731'
    AND enabled;
  UPDATE model_configs SET is_default_for = array_remove(is_default_for, 'ingest'),
    updated_at = now(), updated_by = 'migration:0222'
  WHERE 'ingest' = ANY(is_default_for);
  INSERT INTO model_configs (
    version, provider_name, model_name, provider_slug, model_slug,
    context_window_tokens,
    thinking_levels, default_thinking, params, slots, capabilities,
    micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
    enabled, is_default_for, created_by, updated_by
  ) VALUES (
    (SELECT COALESCE(max(version), 0) + 1 FROM model_configs
      WHERE provider_slug = 'openrouter' AND model_slug = 'deepseek/deepseek-v4-flash-0731'),
    'OpenRouter', 'DeepSeek V4 Flash 0731', 'openrouter', 'deepseek/deepseek-v4-flash-0731',
    1048576,
    ARRAY['instant'], 'instant', '{}'::jsonb, ARRAY['ingest'], '{}',
    42, 1056, 12,
    true, ARRAY['ingest'], 'migration:0222', 'migration:0222'
  );
  UPDATE model_registry_state SET version = version + 1, updated_at = now();
END $$;

INSERT INTO model_capacities (provider, model, concurrency_total)
VALUES ('openrouter', 'deepseek/deepseek-v4-flash-0731', 32)
ON CONFLICT (provider, model) DO NOTHING;

-- GLM-5.3-Flash and MiniMax 3.1 Flash leave the catalog (Epo 2026-12-15): with
-- no user choice they would only answer an Ops default, and chat's is Ember.
-- No production data depends on them, so their rows and capacity limits go
-- outright, as 0011 removed DeepSeek V4 Pro; GLM's limits are keyed under
-- zai, relace and tencent. Their elitellm routes, provider entries and
-- agentic-loop certificates stay, so Ops could add either back.
DELETE FROM model_configs
WHERE (provider_slug = 'zai' AND model_slug = 'glm-5.3-flash')
   OR (provider_slug = 'openrouter' AND model_slug = 'minimax/minimax-m3.1-flash');
DELETE FROM model_capacities
WHERE model = 'glm-5.3-flash'
   OR (provider = 'openrouter' AND model = 'minimax/minimax-m3.1-flash');
UPDATE model_registry_state SET version = version + 1, updated_at = now();
