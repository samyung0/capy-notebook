#!/usr/bin/env python3
import contextlib
import importlib.util
import io
import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "config", Path(__file__).with_name("config.py")
)
config = importlib.util.module_from_spec(spec)
spec.loader.exec_module(config)


class ConfigTest(unittest.TestCase):
    def test_bank_configuration_keeps_owner_and_private_assets_off_the_api(self):
        values = {key: "" for key in config.MANIFEST}
        for key, rule in config.MANIFEST.items():
            if rule.get("required_for"):
                values[key] = "explicit"
        result = config.target_values(values, "app")
        self.assertEqual(result["BANK_DATABASE_URL"], "")
        self.assertEqual(result["BANK_EDITOR_DATABASE_URL"], "")
        self.assertNotIn("BANK_OWNER_DATABASE_URL", result)
        self.assertNotIn("BANK_PRIVATE_B2_APP_KEY", result)
        self.assertEqual(config.MANIFEST["BANK_PUBLIC_B2_APP_KEY"]["kind"], "secret")
        self.assertNotIn(
            "local", config.MANIFEST["BANK_EDITOR_DATABASE_URL"]["targets"]
        )

    def test_literal_parser_classification_and_duplicate_rejection(self):
        value = "$(do-not-run) `${HOME}` #still-secret"
        parsed = config.parse_dotenv(
            "POSTGRES_PASSWORD='" + value + "'\nVITE_POSTHOG_KEY=public # comment\n"
        )
        self.assertEqual(parsed["POSTGRES_PASSWORD"], value)
        self.assertEqual(
            config.classify(parsed),
            {"POSTGRES_PASSWORD": "secret", "VITE_POSTHOG_KEY": "variable"},
        )
        with self.assertRaisesRegex(ValueError, "duplicate"):
            config.parse_dotenv("POSTGRES_PASSWORD=a\nPOSTGRES_PASSWORD=b")
        with self.assertRaisesRegex(ValueError, "unknown"):
            config.classify({"UNCLASSIFIED_SECRET": "never printed"})

    def test_github_selects_managed_keys_and_requires_correct_namespace(self):
        with patch.dict(
            config.os.environ,
            {
                "CAPY_GITHUB_VARS": json.dumps(
                    {
                        "DEPLOYMENT_OPS_URL": "https://uat-ops.example.com",
                        "UNRELATED_CI_SETTING": "ignored",
                    }
                ),
                "CAPY_SECRET_STRIPE_SECRET_KEY": "private",
                # An unset GitHub secret expands to blank: absent, as before.
                "CAPY_SECRET_OPENAI_API_KEY": "",
                "CAPY_SECRET_TEST_ALIBABA": "unmanaged",
            },
        ):
            self.assertEqual(
                config.github_values(),
                {
                    "DEPLOYMENT_OPS_URL": "https://uat-ops.example.com",
                    "STRIPE_SECRET_KEY": "private",
                },
            )
        with (
            patch.dict(
                config.os.environ,
                {"CAPY_GITHUB_VARS": json.dumps({"POSTGRES_PASSWORD": "private"})},
            ),
            self.assertRaisesRegex(ValueError, "wrong GitHub namespace"),
        ):
            config.github_values()

    def test_render_steps_name_exactly_the_secrets_their_render_reads(self):
        """Security regression (deploys held for approval): every workflow step
        that renders from GitHub passes each secret its render reads as
        CAPY_SECRET_<KEY>, and no other; never all of them via toJSON(secrets)."""
        self.maxDiff = None

        class Recording(dict):
            def get(self, key, default=None):
                read.add(key)
                return super().get(key, default)

            def __getitem__(self, key):
                read.add(key)
                return super().__getitem__(key)

        secrets = {
            key for key, rule in config.MANIFEST.items() if rule["kind"] == "secret"
        }
        renders = {
            "render-build": config.render_build,
            "render": config.render,
            "render-ops": config.render_ops,
        }
        needed = {}
        for command, renderer in renders.items():
            read = set()
            # One workflow serves both environments; production reads other targets.
            for environment in ("uat", "production"):
                values = Recording(
                    {
                        key: "explicit"
                        for key, rule in config.MANIFEST.items()
                        if rule.get("required_for")
                    },
                    POSTGRES_PASSWORD="secret",
                    CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
                    CLERK_PUBLISHABLE_KEY="pk_public",
                    DEPLOYMENT_APP_URL="https://uat.example.com",
                    OPS_INGEST_PRIMARY_ENVIRONMENT=environment,
                )
                with (
                    tempfile.TemporaryDirectory() as temp,
                    contextlib.redirect_stdout(io.StringIO()),
                ):
                    renderer(values, environment, temp, "a" * 40)
            needed[command] = sorted(read & secrets)
        texts = [
            (path.name, path.read_text())
            for path in sorted(Path(config.ROOT, ".github/workflows").glob("*.yml"))
        ]
        checked = 0
        for name, text in texts:
            for step in re.split(r"\n(?=\s*- )", text):
                command = re.search(r"config\.py (render\S*) ", step)
                if not command:
                    continue
                checked += 1
                wired = re.findall(r"CAPY_SECRET_(\w+): \$\{\{ secrets\.\1 \}\}", step)
                where = f"{name}: {command[1]}"
                self.assertEqual(re.findall(r"CAPY_SECRET_(\w+):", step), wired, where)
                self.assertEqual(re.findall(r"\bsecrets\.(\w+)", step), wired, where)
                self.assertEqual(sorted(wired), needed[command[1]], where)
        # Each render call sits in its own step, so none goes unchecked.
        self.assertEqual(
            checked, sum(text.count("config.py render") for _, text in texts)
        )

    def test_render_clears_optional_values_and_encodes_credentials(self):
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="a@/:?$#% b",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://uat.example.com",
            OPENROUTER_API_KEY="or-key",
        )
        with tempfile.TemporaryDirectory() as temp:
            with contextlib.redirect_stdout(io.StringIO()):
                config.render(values, "uat", temp, "a" * 40)
            queue = config.parse_dotenv(Path(temp, "uat.queue.env").read_text())
            self.assertEqual(
                queue["DATABASE_URL"],
                "postgres://capy:a%40%2F%3A%3F%24%23%25%20b@10.77.0.3:5432/capy?sslmode=disable",
            )
            self.assertEqual(queue["GATEWAY_URL"], "http://10.77.0.3:8080")
            # Chat (GLM) and ingest share the one OpenRouter platform key
            # (Epo 2026-10-21).
            self.assertEqual(queue["OPENROUTER_API_KEY"], "or-key")
            app = config.parse_dotenv(Path(temp, "app.env").read_text())
            self.assertEqual(app["OPENROUTER_API_KEY"], "or-key")
            self.assertNotIn(
                "DATABASE_URL",
                config.parse_dotenv(Path(temp, "nonprod.env").read_text()),
            )
            self.assertEqual(app["OPENAI_API_KEY"], "")
            self.assertEqual(Path(temp, "uat.queue.env").stat().st_mode & 0o777, 0o600)

    def test_only_production_gateway_uses_eight_connections(self):
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="a@&b",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://example.com",
        )
        shared = "postgres://capy:a%40%26b@db:5432/capy?sslmode=disable"
        for env, suffix in (("production", "&pool_max_conns=8"), ("uat", "")):
            with self.subTest(env=env), tempfile.TemporaryDirectory() as temp:
                with contextlib.redirect_stdout(io.StringIO()):
                    config.render(values, env, temp, "a" * 40)
                app = config.parse_dotenv(Path(temp, "app.env").read_text())
                self.assertEqual(app["DATABASE_URL"], shared)
                self.assertEqual(app["GATEWAY_DATABASE_URL"], shared + suffix)

    def test_render_writes_the_app_env_compose_reads(self):
        """app.env becomes the host's stack.env: private, literal single-quoted
        values Compose never interpolates, the exact RELEASE_SHA line the deploy
        command checks, the app target's keys and derived values only, and no
        value Compose's dotenv cannot hold."""
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="secret",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://uat.example.com",
            STRIPE_SECRET_KEY="sk_$HOME${X} #kept\\inside",
            OPS_DATABASE_URL="ops-only",
        )
        derived = {
            "DATABASE_URL",
            "GATEWAY_DATABASE_URL",
            "RELEASE_SHA",
            "COLLABORATION_CPUSET",
            "COLLABORATION_ENGINE_SAVE_PROCESSES",
            "COLLABORATION_ENGINE_BACKGROUND_PROCESSES",
            "COLLABORATION_ENGINE_MEMORY_LIMIT_BYTES",
            "COLLABORATION_MARKDOWN_PROCESSES",
            "COLLABORATION_MARKDOWN_WAIT_MS",
            "COLLABORATION_MARKDOWN_DEADLINE_MS",
            "COLLABORATION_MARKDOWN_MEMORY_LIMIT_BYTES",
            "COLLABORATION_SOURCE_DISK_BYTES",
            "COLLABORATION_MEMORY_SHARE_BYTES",
            "COLLABORATION_MEMORY_RESERVE_BYTES",
            "COLLABORATION_MEM_LIMIT",
            "COLLABORATION_MEMSWAP_LIMIT",
            "RETRIEVAL_MEM_LIMIT",
            "RETRIEVAL_CPUS",
            "RETRIEVAL_TURN_SLOTS",
        }
        with tempfile.TemporaryDirectory() as temp:
            with contextlib.redirect_stdout(io.StringIO()):
                config.render(values, "uat", temp, "a" * 40)
            path = Path(temp, "app.env")
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            text = path.read_text()
            self.assertIn("\nRELEASE_SHA='" + "a" * 40 + "'\n", text)
            app = config.parse_dotenv(text)
            self.assertEqual(app["STRIPE_SECRET_KEY"], "sk_$HOME${X} #kept\\inside")
            self.assertEqual(
                app.keys(),
                {k for k, r in config.MANIFEST.items() if "app" in r["targets"]}
                | derived,
            )
            values["STRIPE_SECRET_KEY"] = "two\nlines"
            with self.assertRaisesRegex(ValueError, "multiline"):
                config.render(values, "uat", temp, "a" * 40)
            # Security regression (review R1): Compose reads `A='x' B='y'` as
            # two assignments and `\'` as an escaped quote, so neither a quote
            # nor a trailing backslash is rendered.
            for value in ("x' CAPY_SERVER_IMAGE='alpine:3", "abc\\"):
                values["STRIPE_SECRET_KEY"] = value
                with self.assertRaisesRegex(
                    ValueError, "STRIPE_SECRET_KEY may not hold"
                ):
                    config.render(values, "uat", temp, "a" * 40)

    def test_render_refuses_an_unspecified_or_loopback_bind_address(self):
        """Security regression (review L6): Postgres, Redis and the gateway
        are published only on the WireGuard address."""
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="secret",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://uat.example.com",
        )
        for address in ("0.0.0.0", "127.0.0.1", "127.0.1.1"):
            values["CAPY_PRIVATE_BIND_ADDRESS"] = address
            with (
                self.subTest(address=address),
                tempfile.TemporaryDirectory() as temp,
                self.assertRaisesRegex(ValueError, "not unspecified or loopback"),
            ):
                config.render(values, "uat", temp, "a" * 40)

    def test_render_refuses_the_uat_switches_outside_uat(self):
        for switch in (
            "COLLABORATION_UAT_PUBLICATION_HOLD",
            "RETRIEVAL_UAT_SCRIPTED_TOOLS",
        ):
            values = {
                key: "explicit"
                for key, rule in config.MANIFEST.items()
                if rule.get("required_for")
            }
            values.update(
                POSTGRES_PASSWORD="secret",
                CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
                CLERK_PUBLISHABLE_KEY="pk_public",
                DEPLOYMENT_APP_URL="https://uat.example.com",
            )
            with tempfile.TemporaryDirectory() as temp:
                with contextlib.redirect_stdout(io.StringIO()):
                    config.render(values, "production", temp, "a" * 40)
                app = config.parse_dotenv(Path(temp, "app.env").read_text())
                self.assertEqual(app[switch], "")
                values[switch] = "true"
                with contextlib.redirect_stdout(io.StringIO()):
                    config.render(values, "uat", temp, "a" * 40)
                app = config.parse_dotenv(Path(temp, "app.env").read_text())
                self.assertEqual(app[switch], "true")
                with self.assertRaisesRegex(ValueError, f"{switch} is not allowed"):
                    config.render(values, "production", temp, "a" * 40)

    def test_render_refuses_the_uat_ingest_switches_outside_uat(self):
        """Security gate: the UAT-only ingest switches reach only the UAT
        queue workers; a production render with either set fails."""
        for switch in ("CAPY_UAT_FAIL_PARTS", "INGEST_UAT_SCRIPTED_VLM"):
            self.assertEqual(
                config.MANIFEST[switch],
                {
                    "kind": "variable",
                    "targets": ["ingest-queue"],
                    "environments": ["uat"],
                },
            )
            values = {
                key: "explicit"
                for key, rule in config.MANIFEST.items()
                if rule.get("required_for")
            }
            values.update(
                POSTGRES_PASSWORD="secret",
                CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
                CLERK_PUBLISHABLE_KEY="pk_public",
                DEPLOYMENT_APP_URL="https://uat.example.com",
            )
            with tempfile.TemporaryDirectory() as temp:
                with contextlib.redirect_stdout(io.StringIO()):
                    config.render(values, "production", temp, "a" * 40)
                prod = config.parse_dotenv(Path(temp, "prod.env").read_text())
                self.assertEqual(prod[switch], "")
                values[switch] = "true"
                with contextlib.redirect_stdout(io.StringIO()):
                    config.render(values, "uat", temp, "a" * 40)
                queue = config.parse_dotenv(Path(temp, "uat.queue.env").read_text())
                self.assertEqual(queue[switch], "true")
                with self.assertRaisesRegex(ValueError, f"{switch} is not allowed"):
                    config.render(values, "production", temp, "a" * 40)

    def test_render_pins_collaboration_cores_only_in_production(self):
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="secret",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://app.example.com",
        )
        for environment, cpuset in (("production", "2,3"), ("uat", "")):
            with tempfile.TemporaryDirectory() as temp:
                with contextlib.redirect_stdout(io.StringIO()):
                    config.render(values, environment, temp, "a" * 40)
                app = config.parse_dotenv(Path(temp, "app.env").read_text())
                self.assertEqual(app["COLLABORATION_CPUSET"], cpuset)

    def test_render_sizes_the_office_engine_pool_per_environment(self):
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="secret",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://app.example.com",
        )
        # No engine process while files are view-only (Epo 2026-12-11).
        for environment, pool in (
            ("production", ("0", "0", str(4 << 30))),
            ("uat", ("0", "0", str(3 << 30))),
        ):
            with tempfile.TemporaryDirectory() as temp:
                with contextlib.redirect_stdout(io.StringIO()):
                    config.render(values, environment, temp, "a" * 40)
                app = config.parse_dotenv(Path(temp, "app.env").read_text())
                self.assertEqual(
                    (
                        app["COLLABORATION_ENGINE_SAVE_PROCESSES"],
                        app["COLLABORATION_ENGINE_BACKGROUND_PROCESSES"],
                        app["COLLABORATION_ENGINE_MEMORY_LIMIT_BYTES"],
                    ),
                    pool,
                )
                self.assertEqual(
                    (
                        app["COLLABORATION_MARKDOWN_PROCESSES"],
                        app["COLLABORATION_MARKDOWN_WAIT_MS"],
                        app["COLLABORATION_MARKDOWN_DEADLINE_MS"],
                        app["COLLABORATION_MARKDOWN_MEMORY_LIMIT_BYTES"],
                    ),
                    ("15", "5000", "10000", str(32 << 20)),
                )

    def test_render_caps_the_source_disk_store_per_environment(self):
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="secret",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://app.example.com",
        )
        for environment, cap in (("production", 10 << 30), ("uat", 5 << 30)):
            with tempfile.TemporaryDirectory() as temp:
                with contextlib.redirect_stdout(io.StringIO()):
                    config.render(values, environment, temp, "a" * 40)
                app = config.parse_dotenv(Path(temp, "app.env").read_text())
                self.assertEqual(app["COLLABORATION_SOURCE_DISK_BYTES"], str(cap))

    def test_the_metrics_secret_is_at_least_32_characters(self):
        """(security regression, second review N11) The secret that opens
        collab's /metrics on its public host is held to the gateway's rule for
        COLLABORATION_SECRET before any check, push or render."""
        with self.assertRaisesRegex(config.ConfigError, "at least 32 characters"):
            config.classify({"COLLABORATION_METRICS_SECRET": "a" * 31})
        self.assertEqual(
            config.classify({"COLLABORATION_METRICS_SECRET": "a" * 32}),
            {"COLLABORATION_METRICS_SECRET": "secret"},
        )

    def test_render_sizes_collaboration_memory_per_environment(self):
        """todo-collab-memory.md steps 1 and 7: admission's share and reserve
        (decisions 1 A and 3 B; the reserve counting both picture draws at
        their 100 MiB cap, Epo 2026-12-12), and the container's limit, RAM up
        to the RAM part and RAM plus swap up to the share plus 10% (Epo
        2026-12-11)."""
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="secret",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://app.example.com",
        )
        for environment, memory in (
            ("production", (str(6 << 30), str(1432 << 20), "2048m", "6758m")),
            ("uat", (str(2560 << 20), str(1082 << 20), "614m", "2816m")),
        ):
            with tempfile.TemporaryDirectory() as temp:
                with contextlib.redirect_stdout(io.StringIO()):
                    config.render(values, environment, temp, "a" * 40)
                app = config.parse_dotenv(Path(temp, "app.env").read_text())
                self.assertEqual(
                    (
                        app["COLLABORATION_MEMORY_SHARE_BYTES"],
                        app["COLLABORATION_MEMORY_RESERVE_BYTES"],
                        app["COLLABORATION_MEM_LIMIT"],
                        app["COLLABORATION_MEMSWAP_LIMIT"],
                    ),
                    memory,
                )

    def test_render_limits_retrieval_per_environment(self):
        """Security regression (rate-limit audit L13, M13): the retrieval
        container gets a memory and CPU limit sized to each app host, and a
        turns-in-progress ceiling sized to that memory (Q338, Q343)."""
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="secret",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://app.example.com",
        )
        for environment, limits in (
            ("production", ("3g", "2", "96")),
            ("uat", ("1536m", "1", "48")),
        ):
            with tempfile.TemporaryDirectory() as temp:
                with contextlib.redirect_stdout(io.StringIO()):
                    config.render(values, environment, temp, "a" * 40)
                app = config.parse_dotenv(Path(temp, "app.env").read_text())
                self.assertEqual(
                    (
                        app["RETRIEVAL_MEM_LIMIT"],
                        app["RETRIEVAL_CPUS"],
                        app["RETRIEVAL_TURN_SLOTS"],
                    ),
                    limits,
                )

    def test_render_gives_only_production_its_page_read_limit(self):
        """Production's per-job page reads (40) come from its configuration;
        UAT's ingest Compose fixes its own 10. Across jobs page reads wait in
        the captioning model's line (Epo 2026-11-04)."""
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="secret",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://app.example.com",
            CAPY_VLM_PAGES_PER_JOB="40",
        )
        gates = {"CAPY_VLM_PAGES_PER_JOB": "40"}
        with tempfile.TemporaryDirectory() as temp:
            with contextlib.redirect_stdout(io.StringIO()):
                config.render(values, "production", temp, "a" * 40)
            prod = config.parse_dotenv(Path(temp, "prod.env").read_text())
            self.assertEqual({key: prod[key] for key in gates}, gates)
            with contextlib.redirect_stdout(io.StringIO()):
                config.render(values, "uat", temp, "a" * 40)
            for name in ("nonprod.env", "uat.queue.env"):
                rendered = config.parse_dotenv(Path(temp, name).read_text())
                self.assertFalse(gates.keys() & rendered.keys(), name)

    def test_render_requires_the_embed_frame_origin_for_the_build(self):
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="secret",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://app.example.com",
            VITE_EMBED_ORIGIN="https://capy-embed.pages.dev",
        )
        with tempfile.TemporaryDirectory() as temp:
            with contextlib.redirect_stdout(io.StringIO()):
                config.render(values, "production", temp, "a" * 40)
            build = json.loads(Path(temp, "build.json").read_text())
            self.assertEqual(build["VITE_EMBED_ORIGIN"], "https://capy-embed.pages.dev")
            values["VITE_EMBED_ORIGIN"] = ""
            with self.assertRaisesRegex(ValueError, "VITE_EMBED_ORIGIN is required"):
                config.render(values, "production", temp, "a" * 40)

    def test_render_gives_the_build_the_bucket_its_image_policy_names(self):
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="secret",
            CAPY_PRIVATE_BIND_ADDRESS="10.77.0.3",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://app.example.com",
            B2_BUCKET="capy-notebook-uat",
            B2_ENDPOINT="https://s3.us-west-004.backblazeb2.com",
            B2_FORCE_PATH_STYLE="true",
        )
        with tempfile.TemporaryDirectory() as temp:
            with contextlib.redirect_stdout(io.StringIO()):
                config.render(values, "uat", temp, "a" * 40)
            build = json.loads(Path(temp, "build.json").read_text())
        self.assertEqual(
            (build["B2_BUCKET"], build["B2_ENDPOINT"], build["B2_FORCE_PATH_STYLE"]),
            ("capy-notebook-uat", "https://s3.us-west-004.backblazeb2.com", "true"),
        )

    def test_build_render_writes_only_the_build_values(self):
        """(security regression: CI hardening, the deploy config in the build job)"""
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            POSTGRES_PASSWORD="never-in-the-build",
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://app.example.com",
        )
        with tempfile.TemporaryDirectory() as temp:
            with contextlib.redirect_stdout(io.StringIO()):
                config.render_build(values, "uat", temp, "a" * 40)
            self.assertEqual(
                sorted(p.name for p in Path(temp).iterdir()), ["build.json"]
            )
            build = Path(temp, "build.json").read_text()
        self.assertEqual(json.loads(build)["VITE_APP_URL"], "https://app.example.com")
        self.assertNotIn("never-in-the-build", build)

    def test_build_values_pin_the_bench_switches_off(self):
        """The benches' switches (VITE_BENCH_MSW for bench:editor's mocks,
        VITE_BENCH_ROUTES for bench:canvas's route) never reach a deployed build,
        whatever the configuration holds: the deploy's `pnpm build` takes these values
        over the runner's environment."""
        values = {
            key: "explicit"
            for key, rule in config.MANIFEST.items()
            if rule.get("required_for")
        }
        values.update(
            CLERK_PUBLISHABLE_KEY="pk_public",
            DEPLOYMENT_APP_URL="https://app.example.com",
            VITE_BENCH_MSW="true",
            VITE_BENCH_ROUTES="true",
        )
        build = config.build_values(values, "production", "a" * 40)
        self.assertEqual(build["VITE_BENCH_MSW"], "false")
        self.assertEqual(build["VITE_BENCH_ROUTES"], "false")
        self.assertEqual(build["VITE_APP_ENV"], "production")
        # The page's capy-release meta; not VITE_, so no chunk holds it.
        self.assertEqual(build["RELEASE_SHA"], "a" * 40)

    def test_ops_render_needs_only_ops_config_and_excludes_app_secrets(self):
        values = {
            key: "configured"
            for key, rule in config.MANIFEST.items()
            if "ops" in rule.get("required_for", [])
        }
        values.update(
            OPS_INGEST_PRIMARY_ENVIRONMENT="uat",
            POSTGRES_PASSWORD="app-owner-secret",
            STRIPE_SECRET_KEY="billing-secret",
            OPS_AUTH_DISABLED="true",
        )
        with tempfile.TemporaryDirectory() as temp:
            with contextlib.redirect_stdout(io.StringIO()) as output:
                config.render_ops(values, "uat", temp, "a" * 40)
            self.assertEqual(list(Path(temp).iterdir()), [Path(temp, "ops.env")])
            rendered = config.parse_dotenv(Path(temp, "ops.env").read_text())
            self.assertEqual(rendered["RELEASE_SHA"], "a" * 40)
            self.assertEqual(rendered["SENTRY_ENVIRONMENT"], "uat")
            self.assertEqual(rendered["OPS_INGEST_LOCAL_DATABASE_URL"], "")
            # The image job builds those in; the stack never reads them.
            self.assertNotIn("CLERK_PUBLISHABLE_KEY", rendered)
            self.assertNotIn("VITE_SENTRY_DSN_OPS", rendered)
            self.assertNotIn("POSTGRES_PASSWORD", rendered)
            self.assertNotIn("STRIPE_SECRET_KEY", rendered)
            self.assertNotIn("OPS_AUTH_DISABLED", rendered)
            self.assertEqual(Path(temp, "ops.env").stat().st_mode & 0o777, 0o600)
            self.assertNotIn("configured", output.getvalue())
            self.assertNotIn("app", config.MANIFEST["OPS_DATABASE_URL"]["targets"])

    def test_ops_render_rejects_missing_required_config_and_wrong_environment(self):
        values = {
            key: "configured"
            for key, rule in config.MANIFEST.items()
            if "ops" in rule.get("required_for", [])
        }
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaisesRegex(ValueError, "must match"):
                config.render_ops(values, "uat", temp, "a" * 40)
            values["OPS_INGEST_PRIMARY_ENVIRONMENT"] = "uat"
            values["OPS_DATABASE_URL"] = ""
            with self.assertRaisesRegex(ValueError, "OPS_DATABASE_URL is required"):
                config.render_ops(values, "uat", temp, "a" * 40)
            self.assertFalse(Path(temp, "ops.env").exists())

    def test_secret_upload_uses_stdin_and_redacts_errors(self):
        secret = "private-value"
        with patch.object(config.subprocess, "run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = "[]"
            with contextlib.redirect_stdout(io.StringIO()) as output:
                config.push({"POSTGRES_PASSWORD": secret}, "uat", "owner/repo")
            self.assertEqual(run.call_args.kwargs["input"], secret)
            self.assertNotIn(secret, " ".join(run.call_args.args[0]))
            self.assertNotIn(secret, output.getvalue())
            run.return_value.returncode = 1
            run.return_value.stderr = secret
            with self.assertRaisesRegex(ValueError, "response redacted"):
                config.push({"POSTGRES_PASSWORD": secret}, "uat", "owner/repo")

    def test_push_refuses_manifest_variables_stored_as_secrets(self):
        """Security regression (named secrets): deploys cannot see a manifest
        variable stored as a GitHub secret, so env:push names it and stops
        before changing anything, reading secret names only."""
        names = [{"name": "DEPLOYMENT_APP_URL"}, {"name": "POSTGRES_PASSWORD"}]
        with (
            patch.object(config, "run_gh", return_value=json.dumps(names)) as run_gh,
            self.assertRaisesRegex(
                ValueError, "stored as GitHub secrets in uat: DEPLOYMENT_APP_URL;"
            ),
        ):
            config.push({"POSTGRES_PASSWORD": "private"}, "uat", "owner/repo")
        run_gh.assert_called_once_with(
            ["secret", "list", "--env", "uat", "--repo", "owner/repo", "--json", "name"]
        )


if __name__ == "__main__":
    unittest.main()
