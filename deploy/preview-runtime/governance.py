"""Deterministic resource, quota, model budget, and kill-switch governance for preview runtime."""
import json
import os
from pathlib import Path
import re
import time

from contracts import PreviewError, identifier, integer


MAXIMA = dict(
    cpu=8.0,
    memory_mb=32768,
    disk_mb=65536,
    pids=1024,
    lifetime_seconds=86400,
    idle_seconds=14400,
    startup_seconds=1800,
    concurrent_previews=16,
    browser_sessions=8,
    agent_sessions=16,
    model_tokens=10000000,
    tool_calls=10000,
    execution_seconds=7200,
    repair_loops=10,
    runtime_resources=32,
)

TIERS = {
    'free': dict(
        cpu=1.0, memory_mb=1024, disk_mb=2048, pids=64,
        lifetime_seconds=1800, idle_seconds=300, startup_seconds=300,
        concurrent_previews=1, browser_sessions=1, agent_sessions=1,
        model_tokens=50000, tool_calls=50, execution_seconds=180,
        repair_loops=1, runtime_resources=2,
    ),
    'pro': dict(
        cpu=2.0, memory_mb=4096, disk_mb=8192, pids=256,
        lifetime_seconds=7200, idle_seconds=1800, startup_seconds=600,
        concurrent_previews=2, browser_sessions=2, agent_sessions=4,
        model_tokens=250000, tool_calls=200, execution_seconds=600,
        repair_loops=3, runtime_resources=6,
    ),
    'enterprise': dict(
        cpu=4.0, memory_mb=16384, disk_mb=32768, pids=512,
        lifetime_seconds=14400, idle_seconds=3600, startup_seconds=900,
        concurrent_previews=4, browser_sessions=4, agent_sessions=8,
        model_tokens=1000000, tool_calls=1000, execution_seconds=1800,
        repair_loops=5, runtime_resources=16,
    ),
}


def validate_quota(quota):
    if not isinstance(quota, dict) or set(quota) != set(MAXIMA):
        raise PreviewError('CONTRACT_INVALID')
    for key, maximum in MAXIMA.items():
        val = quota[key]
        if key == 'cpu':
            if type(val) not in (int, float) or not 0.5 <= val <= maximum:
                raise PreviewError('CONTRACT_INVALID')
        else:
            integer(val, 1, maximum)
    if quota['idle_seconds'] > quota['lifetime_seconds'] or quota['startup_seconds'] > quota['lifetime_seconds']:
        raise PreviewError('CONTRACT_INVALID')
    return quota


def resolve_tier(name='free', overrides=None):
    base = dict(TIERS.get(name, TIERS['free']))
    if overrides:
        base.update(overrides)
    return validate_quota(base)


def check_resource_limits(quota, current):
    for key, val in current.items():
        if key not in quota:
            continue
        limit = quota[key]
        if val > limit:
            if key == 'cpu':
                raise PreviewError('RESOURCE_LIMIT_EXCEEDED', 'cpu')
            elif key == 'memory_mb':
                raise PreviewError('RESOURCE_LIMIT_EXCEEDED', 'memory')
            elif key == 'disk_mb':
                raise PreviewError('RESOURCE_LIMIT_EXCEEDED', 'disk')
            elif key == 'pids':
                raise PreviewError('RESOURCE_LIMIT_EXCEEDED', 'pids')
            raise PreviewError('RESOURCE_LIMIT_EXCEEDED', key)


class ModelBudget:
    """Enforces token and tool budgets for an agent task, tracking each turn."""
    def __init__(self, task_id, max_tokens, max_tool_calls):
        identifier(task_id)
        self.task_id = task_id
        self.max_tokens = int(max_tokens)
        self.max_tool_calls = int(max_tool_calls)
        self.invocations = []
        self.total_input = 0
        self.total_output = 0
        self.total_tools = 0
        self.total_latency_ms = 0

    @property
    def total_tokens(self):
        return self.total_input + self.total_output

    def assert_within_budget(self, next_estimated=0):
        if self.total_tokens + next_estimated > self.max_tokens:
            raise PreviewError('RESOURCE_LIMIT_EXCEEDED', 'TOKEN_BUDGET_EXCEEDED')
        if self.total_tools >= self.max_tool_calls:
            raise PreviewError('RESOURCE_LIMIT_EXCEEDED', 'TOOL_CALL_LIMIT_EXCEEDED')

    def record_turn(self, model, input_tokens, output_tokens, *, tool_calls=0, latency_ms=0, cached_tokens=0):
        self.assert_within_budget()
        record = dict(
            model=model,
            input_tokens=int(input_tokens),
            output_tokens=int(output_tokens),
            tool_calls=int(tool_calls),
            latency_ms=int(latency_ms),
            cached_tokens=int(cached_tokens),
            timestamp=time.time(),
        )
        self.total_input += record['input_tokens']
        self.total_output += record['output_tokens']
        self.total_tools += record['tool_calls']
        self.total_latency_ms += record['latency_ms']
        self.invocations.append(record)

    def summary(self):
        return dict(
            task_id=self.task_id,
            total_tokens=self.total_tokens,
            total_tools=self.total_tools,
            remaining_tokens=max(0, self.max_tokens - self.total_tokens),
            remaining_tools=max(0, self.max_tool_calls - self.total_tools),
            exhausted=self.total_tokens >= self.max_tokens or self.total_tools >= self.max_tool_calls,
            turns=len(self.invocations),
        )


class KillSwitch:
    """Manages active cancellations across tasks, previews, egress and sessions."""
    def __init__(self):
        self.tasks = {}
        self.previews = {}
        self.egress_disabled = set()
        self.sessions = {}

    def register_task(self, session_id, task_id):
        self.tasks[task_id] = dict(session_id=session_id, cancelled=False)

    def register_preview(self, preview_id):
        self.previews[preview_id] = dict(state='RUNNING')

    def cancel_task(self, task_id):
        if task_id in self.tasks:
            self.tasks[task_id]['cancelled'] = True
            return True
        return False

    def is_task_cancelled(self, task_id):
        return self.tasks.get(task_id, {}).get('cancelled', False)

    def stop_preview(self, preview_id):
        if preview_id in self.previews:
            self.previews[preview_id]['state'] = 'STOPPED'
            return True
        return False

    def disable_egress(self, preview_id):
        self.egress_disabled.add(preview_id)
        return True

    def is_egress_disabled(self, preview_id):
        return preview_id in self.egress_disabled

    def hard_destroy(self, preview_id, cleanup_callback=None):
        orphans = 0
        if cleanup_callback:
            orphans = cleanup_callback(preview_id)
        if preview_id in self.previews:
            self.previews[preview_id]['state'] = 'DESTROYED'
        self.egress_disabled.add(preview_id)
        return dict(destroyed=(orphans == 0), orphans_remaining=orphans)

    def cancel_session(self, session_id):
        cancelled_tasks = 0
        for task in self.tasks.values():
            if task['session_id'] == session_id:
                task['cancelled'] = True
                cancelled_tasks += 1
        stopped_previews = 0
        for pid, preview in self.previews.items():
            if preview['state'] == 'RUNNING':
                preview['state'] = 'STOPPED'
                self.egress_disabled.add(pid)
                stopped_previews += 1
        return dict(session_id=session_id, tasks_cancelled=cancelled_tasks, previews_stopped=stopped_previews)
