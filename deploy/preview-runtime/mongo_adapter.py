"""MongoDB resource adapter for Phase 7 full-stack preview."""
from typing import Dict, Any
from resource_adapter import PreviewResourceAdapter
from contracts import PreviewError, integer, identifier


class MongoResourceAdapter(PreviewResourceAdapter):
    @property
    def kind(self) -> str:
        return 'mongodb'

    def __init__(self):
        self.state = 'STOPPED'
        self.config = {}
        self.host = '127.0.0.1'
        self.port = 27017
        self.database = 'preview'
        self.collections = {}

    def validate_config(self, config: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(config, dict):
            raise PreviewError('CONTRACT_INVALID')
        port = config.get('port', 27017)
        integer(port, 1024, 65535)
        db_name = config.get('database', 'preview')
        identifier(db_name)
        return {
            'port': port,
            'database': db_name,
        }

    def provision(self, context: Dict[str, Any]) -> Dict[str, Any]:
        self.config = self.validate_config(context.get('config', {}))
        self.port = self.config['port']
        self.database = self.config['database']
        self.state = 'RUNNING'
        self.collections.clear()
        return {
            'status': 'PROVISIONED',
            'port': self.port,
            'host': self.host,
            'database': self.database,
            'kind': self.kind,
        }

    def health_check(self, context: Dict[str, Any]) -> bool:
        return self.state == 'RUNNING'

    def connection_environment(self, context: Dict[str, Any]) -> Dict[str, str]:
        if self.state != 'RUNNING':
            raise PreviewError('DATABASE_START_FAILED', 'mongodb_not_running')
        return {
            'MONGODB_URL': f'mongodb://{self.host}:{self.port}/{self.database}',
            'MONGODB_DATABASE': self.database,
        }

    def metrics_status(self, context: Dict[str, Any]) -> Dict[str, Any]:
        return {
            'kind': self.kind,
            'state': self.state,
            'port': self.port,
            'database': self.database,
            'collections_count': len(self.collections),
        }

    def reset(self, context: Dict[str, Any]) -> bool:
        if self.state != 'RUNNING':
            return False
        self.collections.clear()
        return True

    def stop(self, context: Dict[str, Any]) -> bool:
        self.state = 'STOPPED'
        return True

    def destroy(self, context: Dict[str, Any]) -> bool:
        self.state = 'DESTROYED'
        self.collections.clear()
        return True
