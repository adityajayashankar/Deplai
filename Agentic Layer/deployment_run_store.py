from __future__ import annotations

import base64
import json
import os
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def _default_store_root() -> Path:
    configured = str(os.environ.get("DEPLAI_TERRAFORM_RUN_ROOT") or "").strip()
    if configured:
        return Path(configured)
    runtime_root = Path("/workspace/runtime")
    if runtime_root.is_dir():
        return runtime_root / "terraform_runs"
    return Path(__file__).resolve().parent / ".deplai_runtime" / "terraform_runs"


def terraform_run_store_root() -> Path:
    """Resolve the durable Terraform run directory on each call."""
    return _default_store_root()


def _safe_slug(value: str, fallback: str = "default") -> str:
    slug = re.sub(r"[^a-zA-Z0-9_.-]+", "-", str(value or "").strip())
    slug = re.sub(r"-{2,}", "-", slug).strip("-._")
    return slug[:80] or fallback


def _artifact_path(run_dir: Path) -> Path:
    return run_dir / "app.tgz"


def _extract_app_tarball_bytes(files: list[dict[str, Any]]) -> bytes | None:
    for item in files:
        path = str(item.get("path", "")).replace("\\", "/").rstrip("/")
        if not path.endswith("artifacts/app.tgz"):
            continue
        content = item.get("content", "")
        encoding = str(item.get("encoding") or "").strip().lower()
        raw = str(content or "")
        if not raw:
            continue
        if encoding == "base64":
            try:
                return base64.b64decode(raw.encode("ascii"), validate=True)
            except Exception:
                continue
        try:
            return base64.b64decode(raw.encode("ascii"), validate=True)
        except Exception:
            return raw.encode("utf-8", errors="replace")

    for item in files:
        path = str(item.get("path", "")).replace("\\", "/").lower()
        if not path.endswith(".tfvars"):
            continue
        text = str(item.get("content") or "")
        if str(item.get("encoding") or "").strip().lower() == "base64":
            try:
                text = base64.b64decode(text.encode("ascii"), validate=True).decode("utf-8", errors="replace")
            except Exception:
                continue
        match = re.search(
            r'(?m)^\s*app_archive_base64\s*=\s*("(?:\\.|[^"\\])*")\s*$',
            text,
        )
        if not match:
            continue
        try:
            encoded = str(json.loads(match.group(1)) or "").strip()
        except json.JSONDecodeError:
            continue
        if not encoded:
            continue
        try:
            return base64.b64decode(encoded.encode("ascii"), validate=True)
        except Exception:
            continue
    return None


def _files_without_embedded_tarball(files: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Keep run.json small; the binary sidecar is the durable app archive."""
    return [
        item
        for item in files
        if not str(item.get("path", "")).replace("\\", "/").rstrip("/").endswith("artifacts/app.tgz")
    ]


def _attach_sidecar_tarball(files: list[dict[str, Any]], payload: bytes) -> list[dict[str, Any]]:
    if not payload:
        return files
    if any(
        str(item.get("path", "")).replace("\\", "/").rstrip("/").endswith("artifacts/app.tgz")
        for item in files
    ):
        return files
    updated = list(files)
    updated.append(
        {
            "path": "terraform/artifacts/app.tgz",
            "content": base64.b64encode(payload).decode("ascii"),
            "encoding": "base64",
        }
    )
    return updated


def save_terraform_run(
    *,
    workspace: str,
    files: list[dict[str, Any]],
    metadata: dict[str, Any] | None = None,
) -> str:
    run_id = f"tf_{uuid.uuid4().hex}"
    safe_workspace = _safe_slug(workspace)
    run_dir = terraform_run_store_root() / safe_workspace / run_id
    run_dir.mkdir(parents=True, exist_ok=False)

    tarball = _extract_app_tarball_bytes(files)
    if tarball:
        _artifact_path(run_dir).write_bytes(tarball)

    payload = {
        "run_id": run_id,
        "workspace": safe_workspace,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "files": _files_without_embedded_tarball(files),
        "metadata": metadata or {},
        "has_app_artifact": bool(tarball),
    }
    (run_dir / "run.json").write_text(json.dumps(payload, indent=2, sort_keys=True), encoding="utf-8")
    return run_id


def load_terraform_run(*, workspace: str, run_id: str) -> dict[str, Any] | None:
    safe_workspace = _safe_slug(workspace)
    safe_run_id = _safe_slug(run_id)
    if safe_run_id != str(run_id or "").strip():
        return None
    root = terraform_run_store_root()
    path = root / safe_workspace / safe_run_id / "run.json"
    if not path.exists() or not path.is_file():
        # Legacy container-local location before durable runtime mounts.
        legacy = Path(__file__).resolve().parent / ".deplai_runtime" / "terraform_runs"
        legacy_path = legacy / safe_workspace / safe_run_id / "run.json"
        if legacy_path.exists() and legacy_path.is_file():
            path = legacy_path
        else:
            return None
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        return None
    files = payload.get("files")
    if not isinstance(files, list):
        return payload
    sidecar = _artifact_path(path.parent)
    if sidecar.is_file():
        payload["files"] = _attach_sidecar_tarball(
            [item for item in files if isinstance(item, dict)],
            sidecar.read_bytes(),
        )
    return payload
