-- Chat's default moves to Meta's Muse Ember 1.1 at mid (Epo 2026-12-15). On 12
-- held-out workspace questions in the agent playground it answered as many as
-- DeepSeek Flash at high, with fewer tool calls and tokens, and it follows the
-- grading and tool formats (data/grading-benchmark/ember-20261215). OpenRouter
-- serves 1.1 only as the free meta/muse-ember-1.1:free so far; its route in
-- elitellm is Meta alone with fallbacks off, because Google Vertex's endpoint
-- drops add_questions' options and answers.
--
-- Its thinking cannot be turned off, so the row offers low, mid and high. Its
-- credit rates follow Meta's list price for 1.1 ($0.07 input, $0.35 output per
-- million tokens) at 2,000 micros per dollar per million: 140 / 700. Cached
-- input is charged at a tenth of input, 14 (Epo 2026-12-15; Meta's cached price
-- is said to be $0.002 per million). The row
-- keeps the default temperature (0.3), as the playground ran it.
--
-- The catalog's chat default moves to it, as 0116 moved it to DeepSeek Flash:
-- chat leaves every other row first, because the one-default-per-slot trigger
-- refuses a second holder (0222 then ends the per-user choice). DeepSeek Flash stays
-- a chat choice. Its capacity is 64 in flight (Epo 2026-12-15): the free Meta
-- endpoint answered 32 to 256 grading calls at once without a refusal, though
-- from 64 some slowed to about 16 tokens a second.
DO $$
BEGIN
  PERFORM version FROM model_registry_state WHERE id = true FOR UPDATE;
  UPDATE model_configs SET is_default_for = array_remove(is_default_for, 'chat'),
    updated_at = now(), updated_by = 'migration:0221'
  WHERE 'chat' = ANY(is_default_for);
  INSERT INTO model_configs (
    version, provider_name, model_name, provider_slug, model_slug,
    context_window_tokens,
    thinking_levels, default_thinking, params, slots, capabilities,
    micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
    enabled, is_default_for, created_by, updated_by
  ) VALUES (
    (SELECT COALESCE(max(version), 0) + 1 FROM model_configs
      WHERE provider_slug = 'openrouter' AND model_slug = 'meta/muse-ember-1.1:free'),
    'Meta', 'Muse Ember 1.1', 'openrouter', 'meta/muse-ember-1.1:free',
    1048576,
    ARRAY['low','mid','high'], 'mid', '{}'::jsonb, ARRAY['chat'], ARRAY['vision'],
    140, 700, 14,
    true, ARRAY['chat'], 'migration:0221', 'migration:0221'
  );
  UPDATE model_registry_state SET version = version + 1, updated_at = now();
END $$;

INSERT INTO model_capacities (provider, model, concurrency_total)
VALUES ('openrouter', 'meta/muse-ember-1.1:free', 64)
ON CONFLICT (provider, model) DO NOTHING;
