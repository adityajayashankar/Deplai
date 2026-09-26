import base64
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import deployment_run_store


class TerraformRunStoreTests(unittest.TestCase):
    def test_persists_app_tarball_sidecar_and_rehydrates_on_load(self) -> None:
        payload = b"sidecar-app-archive"
        files = [
            {"path": "terraform/main.tf", "content": 'resource "aws_s3_object" "app" { key = "app.tgz" }\n'},
            {
                "path": "terraform/artifacts/app.tgz",
                "content": base64.b64encode(payload).decode("ascii"),
                "encoding": "base64",
            },
        ]
        with tempfile.TemporaryDirectory() as directory:
            with patch.dict(os.environ, {"DEPLAI_TERRAFORM_RUN_ROOT": directory}):
                run_id = deployment_run_store.save_terraform_run(
                    workspace="deploy-demo",
                    files=files,
                    metadata={"deployment_package_id": "demo-pkg"},
                )
                run_dir = Path(directory) / "deploy-demo" / run_id
                self.assertTrue((run_dir / "app.tgz").is_file())
                saved = json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
                self.assertFalse(
                    any(
                        str(item.get("path", "")).endswith("artifacts/app.tgz")
                        for item in saved["files"]
                    )
                )
                loaded = deployment_run_store.load_terraform_run(workspace="deploy-demo", run_id=run_id)
                assert loaded is not None
                artifact = next(
                    item
                    for item in loaded["files"]
                    if str(item.get("path", "")).endswith("artifacts/app.tgz")
                )
                self.assertEqual(base64.b64decode(artifact["content"]), payload)


if __name__ == "__main__":
    unittest.main()
