"""Print the reviewed migration SSM command document for administrator registration."""
import json
from pathlib import Path

script = Path(__file__).with_name("migrate-dashboard.sh").read_text()
document = {
    "schemaVersion": "2.2",
    "description": "Apply OpsDeck migrations from an immutable reviewed image and verify runtime database access",
    "parameters": {
        "ImageDigest": {
            "type": "String",
            "allowedPattern": "^sha256:[0-9a-f]{64}$",
            "interpolationType": "ENV_VAR",
        },
        "ReleaseSha": {
            "type": "String",
            "allowedPattern": "^[0-9a-f]{40}$",
            "interpolationType": "ENV_VAR",
        },
    },
    "mainSteps": [
        {
            "action": "aws:runShellScript",
            "name": "migrateDashboard",
            "precondition": {"StringEquals": ["platformType", "Linux"]},
            "inputs": {"timeoutSeconds": "900", "runCommand": [
                "exec /bin/bash -c \"$(cat <<'OPSDECK_SCRIPT'\n" + script + "OPSDECK_SCRIPT\n)\" </dev/null"
            ]},
        }
    ],
}
print(json.dumps(document, indent=2))
