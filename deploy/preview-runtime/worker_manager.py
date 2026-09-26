"""Background worker process manager and lifecycle state machine for Phase 7."""
import time
from typing import Dict, Any, List, Optional
from contracts import PreviewError, identifier, command


WORKER_STATES = frozenset([
    'STARTING',
    'RUNNING',
    'STOPPED',
    'CRASHED',
    'RESTARTING',
    'BLOCKED',
])

SUPPORTED_QUEUE_TYPES = frozenset([
    'bullmq',
    'celery',
    'custom',
])


class WorkerProcess:
    def __init__(self, worker_id: str, cmd: List[str], revision: str, queue_type: Optional[str] = None):
        identifier(worker_id)
        command(cmd)
        self.worker_id = worker_id
        self.command = list(cmd)
        self.revision = revision
        self.queue_type = queue_type if queue_type in SUPPORTED_QUEUE_TYPES else 'custom'
        self.state = 'STARTING'
        self.exit_code = None
        self.restart_count = 0
        self.logs: List[str] = []
        self.last_heartbeat = time.time()
        self.created_at = time.time()

    def to_dict(self) -> Dict[str, Any]:
        return {
            'worker_id': self.worker_id,
            'command': self.command,
            'revision': self.revision,
            'queue_type': self.queue_type,
            'state': self.state,
            'exit_code': self.exit_code,
            'restart_count': self.restart_count,
            'logs': list(self.logs[-50:]),
            'last_heartbeat': self.last_heartbeat,
            'uptime_seconds': round(time.time() - self.created_at, 1),
        }


class WorkerManager:
    def __init__(self):
        self.workers: Dict[str, WorkerProcess] = {}

    def register(self, worker_id: str, cmd: List[str], revision: str, queue_type: Optional[str] = None) -> WorkerProcess:
        if worker_id in self.workers:
            raise PreviewError('CONTRACT_INVALID', 'worker_already_registered')
        worker = WorkerProcess(worker_id, cmd, revision, queue_type)
        self.workers[worker_id] = worker
        return worker

    def start(self, worker_id: str) -> None:
        worker = self._get(worker_id)
        worker.state = 'STARTING'
        worker.last_heartbeat = time.time()
        worker.logs.append(f'[{time.strftime("%X")}] Worker {worker_id} started')
        worker.state = 'RUNNING'

    def stop(self, worker_id: str) -> None:
        worker = self._get(worker_id)
        worker.state = 'STOPPED'
        worker.logs.append(f'[{time.strftime("%X")}] Worker {worker_id} stopped')

    def restart(self, worker_id: str) -> None:
        worker = self._get(worker_id)
        worker.state = 'RESTARTING'
        worker.restart_count += 1
        worker.last_heartbeat = time.time()
        worker.logs.append(f'[{time.strftime("%X")}] Worker {worker_id} restarting (restart #{worker.restart_count})')
        worker.state = 'RUNNING'

    def crash(self, worker_id: str, exit_code: int = 1, error_message: Optional[str] = None) -> None:
        worker = self._get(worker_id)
        worker.state = 'CRASHED'
        worker.exit_code = int(exit_code)
        msg = error_message or f'Process crashed with exit code {exit_code}'
        worker.logs.append(f'[{time.strftime("%X")}] CRASH: {msg}')

    def block(self, worker_id: str, reason: str) -> None:
        worker = self._get(worker_id)
        worker.state = 'BLOCKED'
        worker.logs.append(f'[{time.strftime("%X")}] BLOCKED: {reason}')

    def heartbeat(self, worker_id: str) -> None:
        worker = self._get(worker_id)
        worker.last_heartbeat = time.time()

    def append_log(self, worker_id: str, line: str) -> None:
        worker = self._get(worker_id)
        worker.logs.append(f'[{time.strftime("%X")}] {line}')
        if len(worker.logs) > 200:
            worker.logs = worker.logs[-200:]

    def get_status(self, worker_id: str) -> Dict[str, Any]:
        return self._get(worker_id).to_dict()

    def all_statuses(self) -> Dict[str, Dict[str, Any]]:
        return {wid: w.to_dict() for wid, w in self.workers.items()}

    def _get(self, worker_id: str) -> WorkerProcess:
        if worker_id not in self.workers:
            raise PreviewError('WORKER_FAILED', f'worker_{worker_id}_not_found')
        return self.workers[worker_id]
