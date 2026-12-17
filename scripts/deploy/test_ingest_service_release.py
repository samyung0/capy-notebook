#!/usr/bin/env python3
"""Exercise the ingest service release without an SSH host or Docker daemon."""

import json
import os
import shlex
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("ingest-service-release.sh").resolve()
OLD = "a" * 40
NEW = "b" * 40
STALE = "c" * 40
HASH = "9f8d9c6d53b2051b3ab8620c5881c9741df1bf71cc9b8a6266862fb267083304"
# A docker stand-in keeping images, the running image and the calls in mock.json.
# CAPY_UNHEALTHY lists the revisions whose start fails its health check.
DOCKER = r"""#!/usr/bin/env python3
import json,os,pathlib,sys
file=pathlib.Path(os.environ['CAPY_MOCK']);data=json.loads(file.read_text());args=sys.argv[1:]
def save():file.write_text(json.dumps(data))
verb=args[0]
if verb=='compose':
 project=args[args.index('-p')+1];service=project.split('-',1)[1]
 revision=os.environ[service.upper()+'_REVISION'];image=project+':'+revision
 path=pathlib.Path(args[args.index('-f')+1])
 env_file=args[args.index('--env-file')+1] if '--env-file' in args else None
 verb=next(a for a in ('build','up','ps') if a in args);data['calls'].append(verb)
 if verb=='build':
  if os.environ.get('CAPY_FAIL_BUILD'):save();sys.exit(1)
  data['builds'].append([str(path),revision,env_file])
  if image not in data['images']:data['images'].append(image)
 elif verb=='up':
  data['ups'].append([str(path),path.read_text(),revision,env_file,'--force-recreate' in args])
  data['running']=image
  if revision in os.environ.get('CAPY_UNHEALTHY','').split(','):save();sys.exit(1)
 elif verb=='ps':print('new-container')
 save();sys.exit(0)
data['calls'].append(verb);save()
if verb=='ps':
 if data['running']:print('old-container')
elif verb=='inspect':print('healthy' if 'Health' in args[2] else data['running'])
elif verb=='run':data['runs'].append(args);save();print(os.environ['CAPY_HASH']+'  /opt/layout/inference.onnx')
elif verb=='images':
 for image in data['images']:print(image.split(':')[1])
elif verb=='rmi':data['images'].remove(args[1]);save()
"""


class HostReleaseTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="capy-service-test-")
        self.root = Path(self.temp.name)
        binaries = self.root / "bin"
        binaries.mkdir()
        docker = binaries / "docker"
        docker.write_text(DOCKER)
        docker.chmod(0o700)
        self.mock = self.root / "mock.json"
        self.env = {
            **os.environ,
            "PATH": f"{binaries}:{os.environ['PATH']}",
            "CAPY_SERVICES_ROOT": str(self.root),
            "CAPY_MOCK": str(self.mock),
            "CAPY_HASH": HASH,
        }
        self.install("formula")

    def tearDown(self):
        self.temp.cleanup()

    def install(self, service):
        """A hand-installed service at OLD with a staged NEW beside it."""
        self.service = service
        self.base = self.root / f"capy-{service}"
        self.compose = f"deploy/docker-compose.{service}.yml"
        self.stage = self.base / ".src.Ab12Cd34"
        for source, text in ((self.base / "src", "old"), (self.stage, "new")):
            (source / "deploy").mkdir(parents=True)
            (source / self.compose).write_text(text)
            (source / service).mkdir()
        if service == "formula":
            (self.base / "run").mkdir()
        else:
            (self.base / ".env").write_text("LAYOUT_BIND_ADDRESS=10.77.0.2\n")
        self.state(
            images=[f"capy-{service}:{OLD}", f"capy-{service}:{STALE}"],
            running=f"capy-{service}:{OLD}",
        )

    def state(self, **values):
        self.mock.write_text(
            json.dumps({"calls": [], "builds": [], "ups": [], "runs": [], **values})
        )

    def data(self):
        return json.loads(self.mock.read_text())

    def run_host(self, revision=NEW, **env):
        return subprocess.run(
            ["bash", str(SCRIPT), "host", self.service, revision, str(self.stage)],
            env={**self.env, **env},
            check=False,
            capture_output=True,
            text=True,
        )

    def entries(self):
        return sorted(p.name for p in self.base.iterdir())

    def test_builds_from_staging_then_swaps_source_and_restarts(self):
        result = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        data = self.data()
        self.assertEqual(data["builds"], [[str(self.stage / self.compose), NEW, None]])
        src = str(self.base / "src" / self.compose)
        self.assertEqual(data["ups"], [[src, "new", NEW, None, True]])
        self.assertEqual(self.entries(), ["previous", "run", "src"])
        self.assertEqual((self.base / "previous").read_text(), f"{OLD}\n")
        # The replaced image stays for a rollback; older tags go.
        self.assertEqual(data["images"], [f"capy-formula:{OLD}", f"capy-formula:{NEW}"])
        self.assertIn(
            f"Running capy-formula:{NEW} (healthy); it replaced {OLD}; "
            f"previous release {OLD}.",
            result.stdout,
        )

    def test_a_same_revision_redeploy_rebuilds_and_keeps_the_earlier_previous(self):
        (self.base / "previous").write_text(f"{OLD}\n")
        self.state(
            images=[f"capy-formula:{OLD}", f"capy-formula:{NEW}"],
            running=f"capy-formula:{NEW}",
        )
        result = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        data = self.data()
        self.assertEqual(len(data["builds"]), 1)
        self.assertEqual(len(data["ups"]), 1)
        self.assertEqual((self.base / "previous").read_text(), f"{OLD}\n")
        self.assertEqual(data["images"], [f"capy-formula:{OLD}", f"capy-formula:{NEW}"])

    def test_failed_build_leaves_source_and_service(self):
        result = self.run_host(CAPY_FAIL_BUILD="1")
        self.assertNotEqual(result.returncode, 0)
        data = self.data()
        self.assertEqual(data["ups"], [])
        self.assertEqual(data["running"], f"capy-formula:{OLD}")
        self.assertEqual((self.base / "src" / self.compose).read_text(), "old")
        self.assertEqual(self.entries(), ["run", "src"])

    def test_failed_health_check_restores_the_previous_source_and_image(self):
        (self.base / ".old.Leftover").mkdir()
        result = self.run_host(CAPY_UNHEALTHY=NEW)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            f"capy-formula:{NEW} failed its health check; restored capy-formula:{OLD}",
            result.stderr,
        )
        data = self.data()
        src = str(self.base / "src" / self.compose)
        self.assertEqual(
            data["ups"],
            [[src, "new", NEW, None, True], [src, "old", OLD, None, True]],
        )
        self.assertEqual(data["running"], f"capy-formula:{OLD}")
        self.assertEqual(self.entries(), ["run", "src"])
        self.assertIn(f"capy-formula:{STALE}", data["images"])

    def test_a_failed_restore_names_both_revisions(self):
        result = self.run_host(CAPY_UNHEALTHY=f"{NEW},{OLD}")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            f"capy-formula:{NEW} failed its health check, and restoring "
            f"capy-formula:{OLD} failed too",
            result.stderr,
        )
        self.assertEqual([up[2] for up in self.data()["ups"]], [NEW, OLD])

    def test_a_missing_src_keeps_the_leftover_source_and_stops(self):
        (self.base / "src").rename(self.base / ".old.Kept1234")
        result = self.run_host()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(str(self.base / ".old.Kept1234"), result.stderr)
        self.assertTrue((self.base / ".old.Kept1234" / self.compose).exists())
        self.assertEqual(self.data()["builds"], [])

    def test_layout_reads_its_env_file_and_prints_the_built_model_hash(self):
        self.install("layout")
        result = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        data = self.data()
        env_file = str(self.base / ".env")
        self.assertEqual(
            data["builds"], [[str(self.stage / self.compose), NEW, env_file]]
        )
        self.assertEqual(data["ups"][0][3], env_file)
        self.assertIn(f"Layout model sha256: {HASH}", result.stdout)
        # The hash comes from the built image, before the service changes.
        self.assertIn(f"capy-layout:{NEW}", data["runs"][0])
        self.assertLess(data["calls"].index("run"), data["calls"].index("up"))
        # The settings it runs with, kept for a later restore.
        self.assertEqual(
            (self.base / ".env.running").read_text(), (self.base / ".env").read_text()
        )

    def test_layout_restore_uses_the_settings_the_replaced_release_ran_with(self):
        self.install("layout")
        (self.base / ".env.running").write_text("LAYOUT_BIND_ADDRESS=10.77.0.2\n")
        (self.base / ".env").write_text("LAYOUT_BIND_ADDRESS=10.77.0.9\n")
        result = self.run_host(CAPY_UNHEALTHY=NEW)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"restored capy-layout:{OLD}", result.stderr)
        self.assertEqual(
            [up[3] for up in self.data()["ups"]],
            [str(self.base / ".env"), str(self.base / ".env.running")],
        )

    def test_layout_refuses_a_revision_in_its_env_file(self):
        self.install("layout")
        (self.base / ".env").write_text(f"LAYOUT_REVISION={OLD}\n")
        result = self.run_host()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("remove LAYOUT_REVISION", result.stderr)
        self.assertEqual(self.data()["builds"], [])


# Records each SSH command; the last argument is what sshd hands the shell.
SSH = r"""#!/usr/bin/env python3
import json,os,sys,tarfile
command=sys.argv[-1];entry={'command':command}
if command.startswith('mktemp'):print('/opt/capy-formula/.src.Ab12Cd34')
elif 'tar -xf' in command:
 with tarfile.open(fileobj=sys.stdin.buffer,mode='r|') as archive:entry['names']=[m.name for m in archive]
elif command.startswith('bash -s'):sys.stdin.read()
with open(os.environ['CAPY_RECORD'],'a') as record:record.write(json.dumps(entry)+'\n')
"""


class RunnerReleaseTest(unittest.TestCase):
    def test_ships_the_service_files_and_passes_the_host_phase_its_arguments(self):
        repo = SCRIPT.parents[2]
        revision = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=repo, text=True
        ).strip()
        with tempfile.TemporaryDirectory(prefix="capy-service-runner-") as temp:
            root = Path(temp)
            ssh = root / "ssh"
            ssh.write_text(SSH)
            ssh.chmod(0o700)
            record = root / "record"
            subprocess.run(
                [str(SCRIPT)],
                cwd=repo,
                env={
                    **os.environ,
                    "PATH": f"{root}:{os.environ['PATH']}",
                    "CAPY_RECORD": str(record),
                    "SERVICE": "formula",
                    "DEPLOY_REVISION": revision,
                    "INGEST_HOST": "ingest.example.com",
                    "INGEST_HOST_USER": "capy-ingest",
                    "INGEST_HOST_SSH_PORT": "22",
                },
                check=True,
                capture_output=True,
            )
            entries = [json.loads(line) for line in record.read_text().splitlines()]
        names = entries[1]["names"]
        self.assertIn("deploy/docker-compose.formula.yml", names)
        self.assertTrue(
            all(
                name.startswith("formula")
                or name in ("deploy", "deploy/", "deploy/docker-compose.formula.yml")
                for name in names
            ),
            names,
        )
        # shlex splits the way the remote shell does.
        self.assertEqual(
            shlex.split(entries[2]["command"]),
            [
                "bash",
                "-s",
                "--",
                "host",
                "formula",
                revision,
                "/opt/capy-formula/.src.Ab12Cd34",
            ],
        )


if __name__ == "__main__":
    unittest.main()
