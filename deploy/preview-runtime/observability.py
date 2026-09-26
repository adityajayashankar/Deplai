"""Structured telemetry, stage timing and bottleneck identification for preview runtime."""
import time


def identify_slowest_stage(stages):
    if not stages:
        return dict(slowest=None, total_duration_ms=0, percentage=0.0)
    total = sum(max(0, s.get('duration_ms', 0)) for s in stages)
    slowest = max(stages, key=lambda s: s.get('duration_ms', 0))
    percentage = round((slowest.get('duration_ms', 0) / total) * 100, 1) if total > 0 else 0.0
    return dict(slowest=slowest, total_duration_ms=total, percentage=percentage)


class ObservabilityCollector:
    def __init__(self, trace_id):
        self.trace_id = trace_id
        self.stages = []
        self.tools = {}
        self.resource_snapshots = []
        self.created_at = time.time()

    def record_stage(self, name, duration_ms, outcome='COMPLETED', **kwargs):
        entry = dict(
            name=name,
            duration_ms=int(duration_ms),
            outcome=outcome,
            timestamp=time.time(),
            **kwargs
        )
        self.stages.append(entry)
        return entry

    def record_tool(self, tool_name, duration_ms):
        stat = self.tools.setdefault(tool_name, dict(count=0, total_ms=0, avg_ms=0))
        stat['count'] += 1
        stat['total_ms'] += int(duration_ms)
        stat['avg_ms'] = round(stat['total_ms'] / stat['count'], 1)

    def record_snapshot(self, cpu_percent, memory_mb, disk_mb, pids):
        self.resource_snapshots.append(dict(
            cpu_percent=float(cpu_percent),
            memory_mb=int(memory_mb),
            disk_mb=int(disk_mb),
            pids=int(pids),
            timestamp=time.time(),
        ))

    def slowest_stage(self):
        return identify_slowest_stage(self.stages)

    def summary(self):
        return dict(
            trace_id=self.trace_id,
            stage_count=len(self.stages),
            slowest_stage=self.slowest_stage(),
            tools=self.tools,
            snapshots=len(self.resource_snapshots),
        )
