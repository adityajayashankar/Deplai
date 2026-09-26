"""Tests for Phase 6.5 governance, quotas, model budget, kill switches, and observability."""
import json
import os
from pathlib import Path
import tempfile
import time
import unittest

from contracts import PreviewError
from governance import (
    validate_quota,
    resolve_tier,
    check_resource_limits,
    ModelBudget,
    KillSwitch,
    TIERS,
)
from observability import ObservabilityCollector, identify_slowest_stage
import importlib.util

gc_path = Path(__file__).resolve().parent / 'gc.py'
spec = importlib.util.spec_from_file_location('local_gc', gc_path)
local_gc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(local_gc)
reap_record = local_gc.reap_record


class GovernanceTests(unittest.TestCase):
    def test_tier_quotas_and_validation(self):
        for tier in ['free', 'pro', 'enterprise']:
            quota = resolve_tier(tier)
            self.assertEqual(validate_quota(quota), quota)
            self.assertGreater(quota['cpu'], 0)
            self.assertGreaterEqual(quota['memory_mb'], 1024)

        self.assertLess(TIERS['free']['cpu'], TIERS['pro']['cpu'])
        self.assertLess(TIERS['pro']['cpu'], TIERS['enterprise']['cpu'])
        self.assertLess(TIERS['free']['model_tokens'], TIERS['enterprise']['model_tokens'])

        # Overrides work within bounds
        custom = resolve_tier('free', dict(cpu=1.5, memory_mb=2048))
        self.assertEqual(custom['cpu'], 1.5)
        self.assertEqual(custom['memory_mb'], 2048)

        # Invalid quota values fail
        with self.assertRaises(PreviewError):
            resolve_tier('free', dict(cpu=16.0))
        with self.assertRaises(PreviewError):
            resolve_tier('free', dict(pids=0))
        with self.assertRaises(PreviewError):
            resolve_tier('free', dict(idle_seconds=999999))

    def test_preview_cpu_and_resource_limits_trigger_controlled_failure(self):
        quota = resolve_tier('free')  # cpu=1.0, memory_mb=1024, pids=64

        # Within limit
        check_resource_limits(quota, dict(cpu=0.8, memory_mb=512, pids=32))

        # CPU exceeded
        with self.assertRaises(PreviewError) as ctx:
            check_resource_limits(quota, dict(cpu=1.5))
        self.assertEqual(ctx.exception.code, 'RESOURCE_LIMIT_EXCEEDED')
        self.assertEqual(ctx.exception.stage, 'cpu')

        # Memory exceeded
        with self.assertRaises(PreviewError) as ctx:
            check_resource_limits(quota, dict(memory_mb=2048))
        self.assertEqual(ctx.exception.code, 'RESOURCE_LIMIT_EXCEEDED')
        self.assertEqual(ctx.exception.stage, 'memory')

        # PIDs exceeded
        with self.assertRaises(PreviewError) as ctx:
            check_resource_limits(quota, dict(pids=128))
        self.assertEqual(ctx.exception.code, 'RESOURCE_LIMIT_EXCEEDED')
        self.assertEqual(ctx.exception.stage, 'pids')

    def test_token_budget_exhaustion_stops_agent_predictably(self):
        budget = ModelBudget(task_id='task-001', max_tokens=1000, max_tool_calls=5)
        self.assertFalse(budget.summary()['exhausted'])

        # Turn 1: 300 input, 200 output = 500 tokens
        budget.record_turn('glm-5.3', 300, 200, tool_calls=2, latency_ms=800)
        self.assertEqual(budget.total_tokens, 500)
        self.assertFalse(budget.summary()['exhausted'])

        # Turn 2: 400 input, 200 output = 600 tokens (Total = 1100 > 1000)
        budget.record_turn('glm-5.3', 400, 200, tool_calls=1, latency_ms=900)
        self.assertEqual(budget.total_tokens, 1100)
        self.assertTrue(budget.summary()['exhausted'])

        # Next turn blocked before model call
        with self.assertRaises(PreviewError) as ctx:
            budget.assert_within_budget()
        self.assertEqual(ctx.exception.code, 'RESOURCE_LIMIT_EXCEEDED')
        self.assertEqual(ctx.exception.stage, 'TOKEN_BUDGET_EXCEEDED')

        # Tool call limit exhaustion
        tool_budget = ModelBudget(task_id='task-tool', max_tokens=10000, max_tool_calls=3)
        tool_budget.record_turn('glm-5.3', 100, 100, tool_calls=3)
        with self.assertRaises(PreviewError) as ctx:
            tool_budget.assert_within_budget()
        self.assertEqual(ctx.exception.code, 'RESOURCE_LIMIT_EXCEEDED')
        self.assertEqual(ctx.exception.stage, 'TOOL_CALL_LIMIT_EXCEEDED')

    def test_idle_preview_reclaims_resources(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            preview_id = '0123456789abcdef0123456789abcdef'
            path = root / f'{preview_id}.preview.json'
            now = 10000.0

            # Active preview that went idle past idle_seconds
            record = dict(
                preview_id=preview_id,
                state='PREVIEW_READY',
                created_at=now - 1200,
                last_activity_at=now - 600,  # 600s idle
                quota=dict(lifetime_seconds=3600, startup_seconds=300, idle_seconds=300),  # max 300s idle
            )
            path.write_text(json.dumps(record))

            # Reap at `now` - must detect expired idle TTL and update state
            original_docker = local_gc.docker
            try:
                local_gc.docker = lambda *args, **kwargs: ""
                reap_record(path, now=now)
            finally:
                local_gc.docker = original_docker
            updated = json.loads(path.read_text())
            self.assertIn(updated['state'], ['STOPPED', 'DESTROYED'])

    def test_kill_switches_and_global_buildsession_cancel(self):
        ks = KillSwitch()
        ks.register_task('sess-1', 'task-plan')
        ks.register_task('sess-1', 'task-code')
        ks.register_task('sess-2', 'task-other')
        ks.register_preview('preview-p1')
        ks.register_preview('preview-p2')

        # 1. Cancel individual task
        self.assertTrue(ks.cancel_task('task-plan'))
        self.assertTrue(ks.is_task_cancelled('task-plan'))
        self.assertFalse(ks.is_task_cancelled('task-code'))

        # 2. Stop preview
        self.assertTrue(ks.stop_preview('preview-p1'))
        self.assertEqual(ks.previews['preview-p1']['state'], 'STOPPED')

        # 3. Disable network egress
        self.assertFalse(ks.is_egress_disabled('preview-p1'))
        ks.disable_egress('preview-p1')
        self.assertTrue(ks.is_egress_disabled('preview-p1'))

        # 4. Hard destroy preview with zero orphans proof
        result = ks.hard_destroy('preview-p1', cleanup_callback=lambda pid: 0)
        self.assertTrue(result['destroyed'])
        self.assertEqual(result['orphans_remaining'], 0)
        self.assertEqual(ks.previews['preview-p1']['state'], 'DESTROYED')

        # Hard destroy with failed orphan cleanup
        result_leak = ks.hard_destroy('preview-leak', cleanup_callback=lambda pid: 1)
        self.assertFalse(result_leak['destroyed'])
        self.assertEqual(result_leak['orphans_remaining'], 1)

        # 5. Global session cancel
        res = ks.cancel_session('sess-1')
        self.assertEqual(res['tasks_cancelled'], 2)  # task-plan, task-code
        self.assertEqual(res['previews_stopped'], 1)  # preview-p2
        self.assertTrue(ks.is_task_cancelled('task-code'))
        self.assertFalse(ks.is_task_cancelled('task-other'))

    def test_metrics_and_traces_identify_slowest_preview_start_stage(self):
        obs = ObservabilityCollector('trace-startup-1')

        # Record stages with different durations
        obs.record_stage('revision', 150)
        obs.record_stage('sandbox', 500)
        obs.record_stage('postgres', 1200)
        obs.record_stage('install', 4500)  # Slowest
        obs.record_stage('secrets', 90)
        obs.record_stage('backend_start', 800)
        obs.record_stage('frontend_start', 1100)
        obs.record_stage('gateway', 300)

        obs.record_tool('git', 50)
        obs.record_tool('git', 70)
        obs.record_tool('docker', 400)

        obs.record_snapshot(cpu_percent=55.0, memory_mb=1200, disk_mb=2400, pids=60)

        slowest = obs.slowest_stage()
        self.assertIsNotNone(slowest['slowest'])
        self.assertEqual(slowest['slowest']['name'], 'install')
        self.assertEqual(slowest['slowest']['duration_ms'], 4500)
        self.assertGreater(slowest['percentage'], 45.0)

        summary = obs.summary()
        self.assertEqual(summary['stage_count'], 8)
        self.assertEqual(summary['tools']['git']['avg_ms'], 60.0)


if __name__ == '__main__':
    unittest.main()
