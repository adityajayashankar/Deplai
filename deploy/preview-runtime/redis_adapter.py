"""Redis resource adapter for Phase 7 full-stack preview."""
from typing import Dict, Any
from resource_adapter import PreviewResourceAdapter
from contracts import PreviewError, integer, identifier


class RedisResourceAdapter(PreviewResourceAdapter):
    @property
    def kind(self) -> str:
        return 'redis'

    def __init__(self):
        self.state = 'STOPPED'
        self.config = {}
        self.host = '127.0.0.1'
        self.port = 6379
        self.store = {}

    def validate_config(self, config: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(config, dict):
            raise PreviewError('CONTRACT_INVALID')
        port = config.get('port', 6379)
        integer(port, 1024, 65535)
        max_mem = config.get('maxmemory_mb', 128)
        integer(max_mem, 16, 2048)
        return {
            'port': port,
            'maxmemory_mb': max_mem,
            'persistence': bool(config.get('persistence', False)),
        }

    def provision(self, context: Dict[str, Any]) -> Dict[str, Any]:
        self.config = self.validate_config(context.get('config', {}))
        self.port = self.config['port']
        self.state = 'RUNNING'
        self.store.clear()
        return {
            'status': 'PROVISIONED',
            'port': self.port,
            'host': self.host,
            'kind': self.kind,
        }

    def health_check(self, context: Dict[str, Any]) -> bool:
        return self.state == 'RUNNING'

    def connection_environment(self, context: Dict[str, Any]) -> Dict[str, str]:
        if self.state != 'RUNNING':
            raise PreviewError('DATABASE_START_FAILED', 'redis_not_running')
        return {
            'REDIS_URL': f'redis://{self.host}:{self.port}',
            'REDIS_HOST': self.host,
            'REDIS_PORT': str(self.port),
        }

    def metrics_status(self, context: Dict[str, Any]) -> Dict[str, Any]:
        return {
            'kind': self.kind,
            'state': self.state,
            'port': self.port,
            'keys_count': len(self.store),
            'maxmemory_mb': self.config.get('maxmemory_mb', 128),
        }

    def reset(self, context: Dict[str, Any]) -> bool:
        if self.state != 'RUNNING':
            return False
        self.store.clear()
        return True

    def stop(self, context: Dict[str, Any]) -> bool:
        self.state = 'STOPPED'
        return True

    def destroy(self, context: Dict[str, Any]) -> bool:
        self.state = 'DESTROYED'
        self.store.clear()
        return True
