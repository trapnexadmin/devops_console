"""Exercise document validation and the migration-only path without AWS or Docker."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

here = Path(__file__).parent
document = json.loads(subprocess.check_output(["python3", here / "render-migration-document.py"]))
assert set(document["parameters"]) == {"ImageDigest", "ReleaseSha"}
script = document["mainSteps"][0]["inputs"]["runCommand"][0]
assert "{{" not in script
subprocess.run(["sh", "-n"], input=script, text=True, check=True)
for block in script.split("--input-type=module -e '\n")[1:]:
    subprocess.run(["node", "--input-type=module", "--check"],
                   input=block.split("\n'", 1)[0], text=True, check=True)

for scenario in ("ready", "wrong-revision", "runtime-not-ready", "owner-failed", "no-parameters"):
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        config = root / "deploy.conf"
        config.write_text("AWS_REGION=ap-south-1\nECR_REGISTRY=123456789012.dkr.ecr.ap-south-1.amazonaws.com\n"
                          f"PROJECT_DIR={root}\n")
        owner_config = root / "owner.json"
        owner_config.write_text('{"username":"owner","password":"fixture-password","ca":"fixture"}')
        for path in (config, owner_config):
            path.chmod(0o600)
        for name in ("proxy", "apps", "dashboard"):
            (root / f"compose.{name}.yaml").write_text("services: {}\n")
        command = script.replace("$EUID == 0", f"$EUID == {os.getuid()}").replace("0:600", f"{os.getuid()}:600")
        for old, new in (("/etc/opsdeck-deploy.conf", config), ("/etc/opsdeck-migration-owner.json", owner_config),
                         ("/run/lock/opsdeck-dashboard-deploy.lock", root / "lock")):
            command = command.replace(old, str(new))

        docker = root / "docker"
        docker.write_text("""#!/usr/bin/env python3
import json, os, pathlib, sys
args = sys.argv[1:]
scenario = os.environ["SCENARIO"]
with pathlib.Path("calls").open("a") as log:
    log.write(" ".join(args[:2]) + "\\n")
if args[:2] == ["image", "inspect"]:
    sha = "b" * 40 if scenario == "wrong-revision" else os.environ["SSM_ReleaseSha"]
    print(json.dumps([{"Config":{"Labels":{"org.opencontainers.image.revision":sha}}}]))
elif args[0] == "compose":
    assert "up" not in args and "--no-deps" in args
    # Compose can consume stdin in non-TTY mode. It must have no script to drain.
    assert not sys.stdin.read()
    assert "--interactive=false" in args
    if "check-db" in args:
        pathlib.Path("checked").touch()
        sys.exit(scenario == "runtime-not-ready")
    print('{"host":"db.example.com","port":5432,"database":"opsdeck","schema":"public"}')
elif args[0] == "run":
    assert "fixture-password" not in " ".join(args) and not {"--volume", "--mount", "--env"} & set(args)
    assert json.load(sys.stdin)["password"] == "fixture-password"
    pathlib.Path("migrated").touch()
    sys.exit(scenario == "owner-failed")
""")
        aws = root / "aws"
        aws.write_text("#!/bin/sh\nprintf 'fixture-ecr-token\\n'\n")
        for executable in (docker, aws):
            executable.chmod(0o755)
        env = dict(os.environ, PATH=f"{root}:{os.environ['PATH']}", SCENARIO=scenario,
                   SSM_ReleaseSha="a" * 40, SSM_ImageDigest="sha256:" + "c" * 64)
        if scenario == "no-parameters":
            del env["SSM_ImageDigest"]
        result = subprocess.run(["sh"], input=command, text=True, env=env, cwd=root, capture_output=True, timeout=20)
        assert (result.returncode == 0) == (scenario == "ready"), (scenario, result.stderr)
        assert (root / "migrated").exists() == (scenario in ("ready", "owner-failed", "runtime-not-ready"))
        assert (root / "checked").exists() == (scenario in ("ready", "runtime-not-ready"))
        assert ("OpsDeck migration verified." in result.stdout.splitlines()) == (scenario == "ready")
        assert "fixture-password" not in result.stdout + result.stderr
        assert not list(root.glob(".opsdeck-migration-*.yaml"))
        print("PASS", scenario)
