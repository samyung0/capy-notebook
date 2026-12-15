"""The ingest-host compose files: the parser reads untrusted documents, so it
runs with no capabilities, no privilege gain and a read-only root (a small
home tmpfs, an unwritable /tmp, a disk-backed work volume), the Parser budget
runs the image the same way, the pipeline services run non-root with no
capabilities, the deploy can supply every variable the files require, the
image's own execute-only init is PID 1, and the host lets a process trace only
its own descendants."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
DEPLOY = ROOT / "deploy"
# Each file and the env-manifest targets its deploy renders it from: the
# production env also carries the ingest-queue values.
COMPOSE = {
    "docker-compose.ingest-host.yml": {"ingest-production", "ingest-queue"},
    "docker-compose.ingest-host.nonprod.yml": {"ingest-shared"},
}
# Values scripts/env/config.py render derives instead of reading the manifest;
# keep in sync with config.py render.
RENDERED = {"RELEASE_SHA", "DATABASE_URL", "REDIS_URL", "GATEWAY_URL"}
WORK = "parser_work:/run/capy-parser/work"


def _parser(name: str) -> tuple[dict, dict]:
    services = yaml.safe_load((DEPLOY / name).read_text())["services"]
    return services, services["parser"]


@pytest.mark.parametrize("name", COMPOSE)
def test_parser_runs_unprivileged_on_a_read_only_root(name: str) -> None:
    services, parser = _parser(name)

    assert parser["cap_drop"] == ["ALL"]
    assert "cap_add" not in parser and not parser.get("privileged")
    assert parser["security_opt"] == ["no-new-privileges:true"]
    assert parser["read_only"] is True
    tmpfs = dict(entry.split(":", 1) for entry in parser["tmpfs"])
    # (security regression: S1 LibreOffice pipe) No /tmp mount: the image's
    # /tmp and /var/tmp, which the parser user cannot write, so LibreOffice
    # puts its IPC pipe in each conversion's own folder.
    assert set(tmpfs) == {"/run/capy-parser/home"}
    assert "chmod 0755 /tmp /var/tmp" in (ROOT / "parser/Dockerfile").read_text()
    for options in tmpfs.values():
        assert {"noexec", "nosuid", "nodev"} <= set(options.split(","))
        assert re.search(r"(^|,)size=\d+[km]($|,)", options)
    assert WORK in parser["volumes"]
    # The init service, run on every release, hands the work volume to the
    # parser's uid.
    init = services["parse-spool-init"]
    assert WORK in init["volumes"]
    assert "chown 10001:10001 /run/capy-parser/work" in init["command"][-1]
    for service in services.values():
        assert not any(
            "unconfined" in option for option in service.get("security_opt", [])
        )


@pytest.mark.parametrize("name", COMPOSE)
def test_the_parsers_pid_1_is_the_images_execute_only_init(name: str) -> None:
    """The parser user cannot read PID 1's environment: tini is installed
    execute-only and is the entrypoint, with no Docker init in front of it."""
    _, parser = _parser(name)
    dockerfile = (ROOT / "parser/Dockerfile").read_text()
    budget = (ROOT / ".github/workflows/parser-budget.yml").read_text()

    assert not parser.get("init") and "entrypoint" not in parser
    assert "install -y --no-install-recommends tini" in dockerfile
    assert "chmod 0711 /usr/bin/tini" in dockerfile
    assert 'ENTRYPOINT ["/usr/bin/tini", "--"]' in dockerfile
    assert "--init" not in budget.split("docker run -d --name capy-parser-budget")[1]


@pytest.mark.parametrize("name", COMPOSE)
def test_the_parser_budget_runs_the_image_with_the_same_flags(name: str) -> None:
    budget = (ROOT / ".github/workflows/parser-budget.yml").read_text()
    _, parser = _parser(name)

    for flag in (
        "--cap-drop ALL",
        "--security-opt no-new-privileges:true",
        "--read-only",
        *(f"--tmpfs {entry} " for entry in parser["tmpfs"]),
        f"-e MALLOC_ARENA_MAX={parser['environment']['MALLOC_ARENA_MAX']} ",
    ):
        assert flag in budget
    assert "--tmpfs /tmp" not in budget


@pytest.mark.parametrize("name", COMPOSE)
def test_the_parser_runs_with_two_malloc_arenas(name: str) -> None:
    """LibreOffice and the JVM then fit the parse child's address space."""
    _, parser = _parser(name)

    assert parser["environment"]["MALLOC_ARENA_MAX"] == "2"


@pytest.mark.parametrize("name", COMPOSE)
def test_the_pipeline_services_run_unprivileged_in_the_spool_group(name: str) -> None:
    """(security regression: S2 ingest containers) The worker, import worker,
    parse coordinator and host sampler run as the image's capy-ingest user in
    the spool's group (the parser's gid), with no capabilities and no
    privilege gain; the image's sources are readable by that user."""
    services = yaml.safe_load((DEPLOY / name).read_text())["services"]
    pipeline = {
        key: service
        for key, service in services.items()
        if "pipeline:" in service.get("image", "")
    }
    dockerfile = (ROOT / "pipeline/Dockerfile").read_text(encoding="utf-8")

    roles = {key.removesuffix("-local").removesuffix("-uat") for key in pipeline}
    assert roles == {"parse-coordinator", "import-worker", "worker", "host-sampler"}
    for service in pipeline.values():
        assert service["user"] == "10002:10001"
        assert service["cap_drop"] == ["ALL"]
        assert service["security_opt"] == ["no-new-privileges:true"]
        assert "cap_add" not in service and not service.get("privileged")
    assert "useradd --uid 10002 --gid 10001" in dockerfile
    assert "chmod -R a+rX /app/pipeline /app/server" in dockerfile
    init = services["parse-spool-init"]["command"][-1]
    assert "chown -R 10001:10001 /var/lib/capy-parse" in init
    assert "chmod 2770 /var/lib/capy-parse " in init


def test_the_local_stack_runs_the_ingest_services_as_deployed() -> None:
    """(security regression: S2 ingest containers) The local compose file's
    worker, parse coordinator and import worker run with the ingest host's
    user and hardening."""
    services = yaml.safe_load((DEPLOY / "docker-compose.yml").read_text())["services"]

    for name in ("worker", "parse-coordinator", "import-worker"):
        assert services[name]["user"] == "10002:10001", name
        assert services[name]["cap_drop"] == ["ALL"], name
        assert services[name]["security_opt"] == ["no-new-privileges:true"], name


def test_the_parse_coordinator_can_reach_the_gateway() -> None:
    """A converted legacy Office file is handed to the gateway: production
    and the local stack name its URL and secret on the service, and the shared
    stack's coordinators read the queue env file that carries both."""
    production = yaml.safe_load(
        (DEPLOY / "docker-compose.ingest-host.yml").read_text()
    )["services"]["parse-coordinator"]["environment"]
    assert production["GATEWAY_URL"].startswith("${GATEWAY_URL:?")
    assert production["PIPELINE_SECRET"].startswith("${PIPELINE_SECRET:?")
    local = yaml.safe_load((DEPLOY / "docker-compose.yml").read_text())["services"]
    for key in ("GATEWAY_URL", "PIPELINE_SECRET"):
        assert (
            local["parse-coordinator"]["environment"][key]
            == local["import-worker"]["environment"][key]
        )
    shared = yaml.safe_load(
        (DEPLOY / "docker-compose.ingest-host.nonprod.yml").read_text()
    )["services"]
    queue_env = (DEPLOY / "ingest-host.nonprod.queue.env.example").read_text()
    assert "\nGATEWAY_URL=" in queue_env and "\nPIPELINE_SECRET=" in queue_env
    for environment in ("local", "uat"):
        assert (
            shared[f"parse-coordinator-{environment}"]["env_file"]
            == shared[f"import-worker-{environment}"]["env_file"]
        )


@pytest.mark.parametrize(("name", "targets"), COMPOSE.items())
def test_every_required_variable_is_required_by_the_manifest(
    name: str, targets: set[str]
) -> None:
    manifest = json.loads((DEPLOY / "env-manifest.json").read_text())["keys"]
    required = set(re.findall(r"\$\{([A-Z0-9_]+):\?", (DEPLOY / name).read_text()))

    missing = {
        key
        for key in required - RENDERED
        if not targets & set(manifest.get(key, {}).get("required_for", []))
    }
    assert missing == set()


def test_the_ingest_host_lets_a_process_trace_only_its_descendants() -> None:
    """The parser's children run as the same user as its API process."""
    playbook = yaml.safe_load(
        (DEPLOY / "ansible" / "ingest-host" / "playbook.yml").read_text()
    )
    settings = {
        task["ansible.posix.sysctl"]["name"]: task["ansible.posix.sysctl"]
        for play in playbook
        for task in play["tasks"]
        if "ansible.posix.sysctl" in task
    }
    assert settings["kernel.yama.ptrace_scope"]["value"] == "1"
    assert settings["kernel.yama.ptrace_scope"]["state"] == "present"


def test_the_layout_service_runs_unprivileged_outside_the_release_stacks() -> None:
    """It decodes JPEGs sent over the network: no capabilities, no privilege
    gain, a read-only root and a process limit, on the WireGuard address. Its
    model comes in at build from a pinned revision and SHA-256, and the
    onnxruntime that runs it makes it int8 in a stage the image keeps only the
    model from."""
    compose = yaml.safe_load((DEPLOY / "docker-compose.layout.yml").read_text())
    layout = compose["services"]["layout"]
    assert list(compose["services"]) == ["layout"]
    assert layout["cap_drop"] == ["ALL"]
    assert "cap_add" not in layout and not layout.get("privileged")
    assert layout["security_opt"] == ["no-new-privileges:true"]
    assert layout["read_only"] is True
    assert layout["pids_limit"] == 128
    assert layout["mem_limit"] == layout["memswap_limit"]
    assert layout["network_mode"] == "host"
    bind = layout["command"][layout["command"].index("--host") + 1]
    assert bind.startswith("${LAYOUT_BIND_ADDRESS:?")
    assert "--no-access-log" in layout["command"]
    dockerfile = (ROOT / "layout/Dockerfile").read_text()
    assert re.search(r"--checksum=sha256:[0-9a-f]{64}", dockerfile)
    assert re.search(r"/resolve/[0-9a-f]{40}/inference\.onnx", dockerfile)
    assert "USER layout" in dockerfile
    assert "COPY --from=model" in dockerfile

    def onnxruntime_pin(name: str) -> str:
        lines = (ROOT / "layout" / name).read_text().splitlines()
        return next(
            line.split()[0] for line in lines if line.startswith("onnxruntime==")
        )

    assert onnxruntime_pin("requirements-quantise.txt") == onnxruntime_pin(
        "requirements.txt"
    )
    for name in ("docker-compose.ingest-host.yml", "docker-compose.prod.yml"):
        assert "capy-layout" not in (DEPLOY / name).read_text()


@pytest.mark.parametrize("name", COMPOSE)
def test_only_ingest_workers_mount_the_shared_formula_socket(name: str) -> None:
    services, _ = _parser(name)
    socket = "/run/capy-formula/ocr.sock"
    mount = "/opt/capy-formula/run:/run/capy-formula:ro"
    workers = {key for key in services if key.startswith("worker")}
    assert workers
    assert {
        key for key, s in services.items() if mount in s.get("volumes", [])
    } == workers
    for key in workers:
        coordinator = key.replace("worker", "parse-coordinator")
        for role in (key, coordinator):
            assert services[role]["environment"]["CAPY_FORMULA_OCR_SOCKET"] == socket
        assert "parse_spool:/var/lib/capy-parse" in services[key]["volumes"]
