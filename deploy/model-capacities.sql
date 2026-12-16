-- Populate missing capacity rows in ONE explicitly selected environment,
-- after migrations. Run with psql -v ON_ERROR_STOP=1 -f deploy/model-capacities.sql.
-- Existing operator settings win; this is an opt-in bootstrap, not a migration.
-- If environments share a provider account, divide that account's capacity
-- between their databases before applying. Separate keys do not add capacity.
--
-- A row is the model's whole capacity, shared by every use with no reserve:
-- every call waits its turn in the model's one line, round-robin by requester
-- (the user, or the ingest job), so one use with more requests gets more
-- (Epo 2026-11-04).
--
-- Official limits checked 2026-09-13:
-- DeepInfra: 200 concurrent requests per account/model.
-- https://docs.deepinfra.com/account/rate-limits
-- GLM-5.3-Flash and MiniMax 3.1 Flash left the catalog in migration 0222.
-- OpenRouter DeepSeek V4 Flash 0731 (Reka, then DigitalOcean, then StreamLake
-- since 2026-10-20) serves the ingest descriptor. Measured on Relace
-- 2026-10-15: no 429 at up to 96 calls in flight; 32 in flight held ~600
-- requests/min (p95 5.5 s), while 96 queued (p95 25 s), so the gate stops at
-- 32. Each current provider held 32 in flight without a 429 on 2026-10-20.
-- OpenRouter DeepSeek V4.1 Flash 1017 (Wafer's US endpoint, then InferenceNet,
-- then Cloudflare since 2026-11-04; InferenceNet, then Cloudflare from
-- 2026-10-21) captions standalone images, reads text-less pages and, from
-- 2026-10-28, writes note ghost text, all in its one line (page reads have
-- no gate of their own since 2026-11-04). From 2026-11-03 Make a quiz's calls
-- (the extraction slot) wait in that line too. The shared OpenRouter account
-- takes 100 in flight on it (Epo 2026-11-04, raised from 40 with 20 kept for
-- interactive calls): Wafer took 100 grading calls at once with no error on
-- 2026-11-04 (its latency doubles from about 60 in flight, and InferenceNet
-- takes the overflow past about 100); InferenceNet answered 128 page reads at
-- once (p95 8.6 s) and Cloudflare 64 (p95 10.1 s); a 2026-10-28 ghost-text
-- probe from the ingest host held 64 in flight at about 5,000 calls a minute
-- with no 429. Epo's split (2026-11-04): production 84, the value below, and
-- UAT 16, set in Ops at deploy; local development is not counted.
-- OpenRouter DeepSeek V4.1 Flash 1214 (InferenceNet, then Inferact vLLM, then
-- Cloudflare) serves Make a quiz alone from migration 0220 (Epo 2026-12-15),
-- which copies 1017's row where one exists; production 84 and UAT 16 as 1017.
-- 2026-12-15 probe: InferenceNet, Inferact and Cloudflare each answered 64 tiny
-- calls at once and 28 solve calls at once (Cloudflare one 429 at 32); Inferact's
-- first tokens were the quickest (median 2.0 s at 64 in flight).
-- OpenRouter Muse Ember 1.1 (Meta alone) is chat's default from migration 0221
-- (Epo 2026-12-15) at 64 in flight, which the migration sets; 0223 moved it to
-- the paid slug when the free one was withdrawn. The free endpoint answered 32
-- to 256 grading calls at once without a refusal on 2026-12-15, but from 64
-- some calls slowed to about 16 tokens a second.
-- DeepSeek Flash runs on DeepSeek's own API (2500 concurrent requests per
-- account, https://api-docs.deepseek.com/quick_start/rate_limit/) at Epo's 40 in
-- flight (Epo 2026-10-29). It was chat's default until 0221 and defaults no slot
-- since 0222 (direct DeepSeek serves web search alone, Epo 2026-12-15), so the
-- gate holds only until an operator assigns it again.
-- The reranker is Alibaba qwen3-rerank (Singapore): 64 in flight answered
-- without an error in bench/rag/providers' ramp (2026-10-30).

WITH capacities(provider, model, concurrency_total) AS (
  VALUES
    ('deepseek', 'deepseek-flash', 40),
    ('openrouter', 'deepseek/deepseek-v4-flash-0731', 32),
    ('openrouter', 'deepseek/deepseek-v4.1-flash-1017', 84),
    ('openrouter', 'deepseek/deepseek-v4.1-flash-1214', 84),
    ('openrouter', 'meta/muse-ember-1.1', 64),
    ('deepinfra', 'Qwen/Qwen3-Embedding-4B', 200),
    ('alibaba', 'qwen3-rerank', 64)
)
INSERT INTO model_capacities (provider, model, concurrency_total)
SELECT provider, model, concurrency_total FROM capacities c
WHERE EXISTS (
  SELECT 1 FROM model_configs m WHERE m.enabled
    AND m.model_slug = c.model
    AND m.provider_slug = c.provider
)
ON CONFLICT (provider, model) DO NOTHING;

SELECT provider, model, concurrency_total
FROM model_capacities ORDER BY provider, model;
