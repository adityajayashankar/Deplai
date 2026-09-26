"""S3-compatible local object storage preview resource adapter for Phase 7."""
import os
from pathlib import Path
from typing import Dict, Any
import uuid

from resource_adapter import PreviewResourceAdapter
from contracts import PreviewError, integer, identifier


class StorageResourceAdapter(PreviewResourceAdapter):
    @property
    def kind(self) -> str:
        return 's3'

    def __init__(self, storage_root=None):
        self.state = 'STOPPED'
        self.config = {}
        self.host = '127.0.0.1'
        self.port = 9000
        self.bucket = 'preview-bucket'
        self.storage_root = Path(storage_root) if storage_root else None
        self.access_key = 'preview-key-' + uuid.uuid4().hex[:8]
        self.secret_key = 'preview-secret-' + uuid.uuid4().hex[:16]
        self.objects = {}

    def validate_config(self, config: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(config, dict):
            raise PreviewError('CONTRACT_INVALID')
        port = config.get('port', 9000)
        integer(port, 1024, 65535)
        bucket = config.get('bucket', 'preview-bucket')
        identifier(bucket)
        return {
            'port': port,
            'bucket': bucket,
        }

    def provision(self, context: Dict[str, Any]) -> Dict[str, Any]:
        self.config = self.validate_config(context.get('config', {}))
        self.port = self.config['port']
        self.bucket = self.config['bucket']
        self.state = 'RUNNING'
        self.objects.clear()
        if self.storage_root:
            bucket_dir = self.storage_root / self.bucket
            bucket_dir.mkdir(parents=True, exist_ok=True)
        return {
            'status': 'PROVISIONED',
            'kind': self.kind,
            'port': self.port,
            'bucket': self.bucket,
        }

    def health_check(self, context: Dict[str, Any]) -> bool:
        return self.state == 'RUNNING'

    def connection_environment(self, context: Dict[str, Any]) -> Dict[str, str]:
        if self.state != 'RUNNING':
            raise PreviewError('DATABASE_START_FAILED', 'storage_not_running')
        endpoint = f'http://{self.host}:{self.port}'
        return {
            'S3_ENDPOINT_URL': endpoint,
            'AWS_ENDPOINT_URL_S3': endpoint,
            'AWS_ACCESS_KEY_ID': self.access_key,
            'AWS_SECRET_ACCESS_KEY': self.secret_key,
            'AWS_REGION': 'us-east-1',
            'AWS_DEFAULT_REGION': 'us-east-1',
            'S3_BUCKET': self.bucket,
        }

    def put_object(self, key: str, data: bytes) -> bool:
        if self.state != 'RUNNING':
            raise PreviewError('WORKER_FAILED', 'storage_inactive')
        self.objects[key] = bytes(data)
        if self.storage_root:
            target = self.storage_root / self.bucket / key
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        return True

    def get_object(self, key: str) -> bytes:
        if self.state != 'RUNNING' or key not in self.objects:
            raise PreviewError('WORKER_FAILED', 'object_not_found')
        return self.objects[key]

    def metrics_status(self, context: Dict[str, Any]) -> Dict[str, Any]:
        return {
            'kind': self.kind,
            'state': self.state,
            'port': self.port,
            'bucket': self.bucket,
            'object_count': len(self.objects),
        }

    def reset(self, context: Dict[str, Any]) -> bool:
        if self.state != 'RUNNING':
            return False
        self.objects.clear()
        return True

    def stop(self, context: Dict[str, Any]) -> bool:
        self.state = 'STOPPED'
        return True

    def destroy(self, context: Dict[str, Any]) -> bool:
        self.state = 'DESTROYED'
        self.objects.clear()
        return True
