"""Scheduler and cron process manager for Phase 7 preview runtime."""
import time
from typing import Dict, Any, List, Optional
from contracts import PreviewError, identifier, command


class ScheduledJob:
    def __init__(self, job_id: str, schedule: str, cmd: List[str], interval_seconds: int = 60):
        identifier(job_id)
        command(cmd)
        if not isinstance(schedule, str) or not schedule.strip():
            raise PreviewError('CONTRACT_INVALID', 'invalid_schedule')
        self.job_id = job_id
        self.schedule = schedule.strip()
        self.command = list(cmd)
        self.interval_seconds = max(1, int(interval_seconds))
        self.last_run: Optional[float] = None
        self.next_run = time.time() + self.interval_seconds
        self.last_status = 'PENDING'
        self.run_count = 0
        self.last_error: Optional[str] = None

    def trigger(self, success: bool = True, error: Optional[str] = None) -> Dict[str, Any]:
        now = time.time()
        self.last_run = now
        self.next_run = now + self.interval_seconds
        self.run_count += 1
        self.last_status = 'SUCCESS' if success else 'FAILED'
        self.last_error = error
        return self.to_dict()

    def to_dict(self) -> Dict[str, Any]:
        return {
            'job_id': self.job_id,
            'schedule': self.schedule,
            'command': self.command,
            'last_run': self.last_run,
            'next_run': self.next_run,
            'last_status': self.last_status,
            'run_count': self.run_count,
            'last_error': self.last_error,
        }


class SchedulerManager:
    def __init__(self):
        self.jobs: Dict[str, ScheduledJob] = {}

    def register(self, job_id: str, schedule: str, cmd: List[str], interval_seconds: int = 60) -> ScheduledJob:
        if job_id in self.jobs:
            raise PreviewError('CONTRACT_INVALID', 'job_already_registered')
        job = ScheduledJob(job_id, schedule, cmd, interval_seconds)
        self.jobs[job_id] = job
        return job

    def trigger(self, job_id: str, success: bool = True, error: Optional[str] = None) -> Dict[str, Any]:
        job = self._get(job_id)
        return job.trigger(success, error)

    def get_status(self, job_id: str) -> Dict[str, Any]:
        return self._get(job_id).to_dict()

    def all_statuses(self) -> Dict[str, Dict[str, Any]]:
        return {jid: j.to_dict() for jid, j in self.jobs.items()}

    def _get(self, job_id: str) -> ScheduledJob:
        if job_id not in self.jobs:
            raise PreviewError('WORKER_FAILED', f'job_{job_id}_not_found')
        return self.jobs[job_id]
