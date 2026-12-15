-- Make a quiz moves to OpenRouter's DeepSeek V4.1 Flash 1214 (Epo 2026-12-15):
-- on 21 hard questions with no answers given it solved as many as 1017 one a
-- call and more of them eight a call, at about the same cost, and left a question
-- it could not answer empty where 1017 wrote "unproved" as its answer
-- (data/grading-benchmark/solve-probe-20261215). Its route is in elitellm:
-- InferenceNet, then Inferact vLLM, then Cloudflare, with fallbacks off (Wafer
-- does not serve 1214).
--
-- A new 1214 row serves and defaults extraction alone, at mid with low for the
-- copy calls, at the highest of its route's list prices in each column, as 1017
-- was priced (Epo 2026-11-04): Cloudflare's $0.15 input, InferenceNet's $0.698
-- output and $0.009 cached input per million tokens, at 2,000 micros per dollar
-- per million: 300 / 18 / 1396. 1017 keeps extraction among its slots, so Ops can
-- move the slot back, but no longer defaults it: the one-default-per-slot trigger
-- refuses a second holder, so the slot leaves every other row first.
--
-- Capacity rows key on the catalog pair, so this environment's 1017 limit is
-- copied to 1214 where one exists, as 0097 copied GLM's; missing limits stay
-- explicit and deploy/model-capacities.sql populates them.
DO $$
BEGIN
  PERFORM version FROM model_registry_state WHERE id = true FOR UPDATE;
  UPDATE model_configs SET is_default_for = array_remove(is_default_for, 'extraction'),
    updated_at = now(), updated_by = 'migration:0220'
  WHERE 'extraction' = ANY(is_default_for);
  INSERT INTO model_configs (
    version, provider_name, model_name, provider_slug, model_slug,
    context_window_tokens,
    thinking_levels, default_thinking, params, slots, capabilities,
    micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
    enabled, is_default_for, created_by, updated_by
  ) VALUES (
    (SELECT COALESCE(max(version), 0) + 1 FROM model_configs
      WHERE provider_slug = 'openrouter' AND model_slug = 'deepseek/deepseek-v4.1-flash-1214'),
    'DeepSeek', 'DeepSeek V4.1 Flash 1214', 'openrouter', 'deepseek/deepseek-v4.1-flash-1214',
    1000000,
    ARRAY['low','mid'], 'mid', '{}'::jsonb, ARRAY['extraction'], ARRAY['vision'],
    300, 1396, 18,
    true, ARRAY['extraction'], 'migration:0220', 'migration:0220'
  );
  UPDATE model_registry_state SET version = version + 1, updated_at = now();
END $$;

INSERT INTO model_capacities (provider, model, concurrency_total)
SELECT provider, 'deepseek/deepseek-v4.1-flash-1214', concurrency_total
FROM model_capacities
WHERE provider = 'openrouter' AND model = 'deepseek/deepseek-v4.1-flash-1017'
ON CONFLICT (provider, model) DO NOTHING;
