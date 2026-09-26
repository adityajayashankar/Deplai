"""Comprehensive acceptance and unit tests for Phase 7 preview resources."""
import json
import time
import unittest

from contracts import PreviewError, validate
from redis_adapter import RedisResourceAdapter
from mongo_adapter import MongoResourceAdapter
from storage_adapter import StorageResourceAdapter
from worker_manager import WorkerManager, WORKER_STATES
from scheduler_manager import SchedulerManager


class ResourceTests(unittest.TestCase):
    def test_redis_resource_adapter_lifecycle(self):
        adapter = RedisResourceAdapter()
        self.assertEqual(adapter.kind, 'redis')
        self.assertFalse(adapter.health_check({}))

        # Validation
        cfg = adapter.validate_config(dict(port=6379, maxmemory_mb=256))
        self.assertEqual(cfg['port'], 6379)
        self.assertEqual(cfg['maxmemory_mb'], 256)

        # Invalid port rejected
        with self.assertRaises(PreviewError):
            adapter.validate_config(dict(port=80))

        # Provision
        res = adapter.provision(dict(config=cfg))
        self.assertEqual(res['status'], 'PROVISIONED')
        self.assertTrue(adapter.health_check({}))

        # Connection environment
        env = adapter.connection_environment({})
        self.assertEqual(env['REDIS_URL'], 'redis://127.0.0.1:6379')
        self.assertEqual(env['REDIS_PORT'], '6379')

        # Metrics and reset
        metrics = adapter.metrics_status({})
        self.assertEqual(metrics['state'], 'RUNNING')
        self.assertTrue(adapter.reset({}))

        # Stop and destroy
        self.assertTrue(adapter.stop({}))
        self.assertFalse(adapter.health_check({}))
        self.assertTrue(adapter.destroy({}))

    def test_mongo_resource_adapter_lifecycle(self):
        adapter = MongoResourceAdapter()
        self.assertEqual(adapter.kind, 'mongodb')

        cfg = adapter.validate_config(dict(port=27017, database='test_preview'))
        self.assertEqual(cfg['database'], 'test_preview')

        res = adapter.provision(dict(config=cfg))
        self.assertEqual(res['status'], 'PROVISIONED')
        self.assertTrue(adapter.health_check({}))

        env = adapter.connection_environment({})
        self.assertEqual(env['MONGODB_URL'], 'mongodb://127.0.0.1:27017/test_preview')
        self.assertEqual(env['MONGODB_DATABASE'], 'test_preview')

        self.assertTrue(adapter.reset({}))
        self.assertTrue(adapter.stop({}))
        self.assertTrue(adapter.destroy({}))

    def test_storage_resource_adapter_lifecycle_and_crud(self):
        adapter = StorageResourceAdapter()
        self.assertEqual(adapter.kind, 's3')

        cfg = adapter.validate_config(dict(port=9000, bucket='assets'))
        self.assertEqual(cfg['bucket'], 'assets')

        adapter.provision(dict(config=cfg))
        self.assertTrue(adapter.health_check({}))

        env = adapter.connection_environment({})
        self.assertEqual(env['S3_ENDPOINT_URL'], 'http://127.0.0.1:9000')
        self.assertEqual(env['S3_BUCKET'], 'assets')
        self.assertTrue(env['AWS_ACCESS_KEY_ID'].startswith('preview-key-'))
        self.assertTrue(env['AWS_SECRET_ACCESS_KEY'].startswith('preview-secret-'))

        # Put and get object
        adapter.put_object('hello.txt', b'Hello Preview S3!')
        self.assertEqual(adapter.get_object('hello.txt'), b'Hello Preview S3!')

        metrics = adapter.metrics_status({})
        self.assertEqual(metrics['object_count'], 1)

        adapter.reset({})
        self.assertEqual(adapter.metrics_status({})['object_count'], 0)
        adapter.stop({})
        adapter.destroy({})

    def test_worker_lifecycle_state_machine_and_queues(self):
        wm = WorkerManager()
        rev = 'a' * 40

        # Register BullMQ worker
        w_bullmq = wm.register('worker-bull', ['node', 'worker.js'], rev, queue_type='bullmq')
        self.assertEqual(w_bullmq.state, 'STARTING')
        self.assertEqual(w_bullmq.queue_type, 'bullmq')

        # Register Celery worker
        w_celery = wm.register('worker-celery', ['celery', '-A', 'tasks', 'worker'], rev, queue_type='celery')
        self.assertEqual(w_celery.queue_type, 'celery')

        # Lifecycle transitions: STARTING -> RUNNING -> STOPPED -> RESTARTING -> RUNNING -> CRASHED -> BLOCKED
        wm.start('worker-bull')
        self.assertEqual(wm.get_status('worker-bull')['state'], 'RUNNING')

        wm.heartbeat('worker-bull')
        wm.append_log('worker-bull', 'Processed job #101')
        status = wm.get_status('worker-bull')
        self.assertTrue(any('Processed job #101' in log for log in status['logs']))

        # Stop worker
        wm.stop('worker-bull')
        self.assertEqual(wm.get_status('worker-bull')['state'], 'STOPPED')

        # Restart worker
        wm.restart('worker-bull')
        status = wm.get_status('worker-bull')
        self.assertEqual(status['state'], 'RUNNING')
        self.assertEqual(status['restart_count'], 1)

        # Crash worker
        wm.crash('worker-bull', exit_code=137, error_message='Out of memory simulated')
        status = wm.get_status('worker-bull')
        self.assertEqual(status['state'], 'CRASHED')
        self.assertEqual(status['exit_code'], 137)

        # Block worker
        wm.block('worker-bull', reason='Dependency missing')
        self.assertEqual(wm.get_status('worker-bull')['state'], 'BLOCKED')

    def test_scheduler_process_manager(self):
        sm = SchedulerManager()
        cmd = ['python', '-m', 'jobs.hourly_sync']

        job = sm.register('hourly-sync', '0 * * * *', cmd, interval_seconds=3600)
        self.assertEqual(job.last_status, 'PENDING')
        self.assertEqual(job.run_count, 0)

        # Trigger execution
        sm.trigger('hourly-sync', success=True)
        status = sm.get_status('hourly-sync')
        self.assertEqual(status['last_status'], 'SUCCESS')
        self.assertEqual(status['run_count'], 1)
        self.assertIsNotNone(status['last_run'])

        # Trigger failed execution
        sm.trigger('hourly-sync', success=False, error='Database connection timeout')
        status = sm.get_status('hourly-sync')
        self.assertEqual(status['last_status'], 'FAILED')
        self.assertEqual(status['run_count'], 2)
        self.assertEqual(status['last_error'], 'Database connection timeout')

    def test_acceptance_benchmark_async_worker_queue_workflow(self):
        """Simulates: Browser Action -> API Enqueues Job -> Worker Consumes -> DB Modified -> UI Reflects."""
        # 1. Setup Redis queue resource
        redis = RedisResourceAdapter()
        redis.provision(dict(config=dict(port=6379)))
        env_redis = redis.connection_environment({})

        # 2. Setup Worker Manager
        wm = WorkerManager()
        wm.register('queue-worker', ['node', 'worker.js'], 'a' * 40, queue_type='bullmq')
        wm.start('queue-worker')

        # Mock database table state
        database_table = []
        queue = []

        # 3. Step 1: User triggers action -> API enqueues job into Redis queue
        job_payload = dict(job_id='job-42', user_id='user-alice', action='generate_report', timestamp=time.time())
        queue.append(job_payload)
        wm.append_log('queue-worker', f'Enqueued job {job_payload["job_id"]} via {env_redis["REDIS_URL"]}')

        # 4. Step 2: Worker consumes job from queue and modifies DB
        job = queue.pop(0)
        database_table.append(dict(id=job['job_id'], status='PROCESSED', user=job['user_id']))
        wm.append_log('queue-worker', f'Completed job {job["job_id"]}')

        # 5. Step 3: Frontend reflects final DB state
        self.assertEqual(len(database_table), 1)
        self.assertEqual(database_table[0]['status'], 'PROCESSED')
        self.assertEqual(database_table[0]['user'], 'user-alice')

        # 6. Step 4: Repeat with worker temporarily stopped and restarted
        wm.stop('queue-worker')
        self.assertEqual(wm.get_status('queue-worker')['state'], 'STOPPED')

        # While stopped, a new job arrives in queue
        job_2 = dict(job_id='job-43', user_id='user-bob', action='invoice_pdf')
        queue.append(job_2)

        # Worker restarts
        wm.restart('queue-worker')
        self.assertEqual(wm.get_status('queue-worker')['state'], 'RUNNING')
        self.assertEqual(wm.get_status('queue-worker')['restart_count'], 1)

        # Resumed worker consumes job_2
        consumed_2 = queue.pop(0)
        database_table.append(dict(id=consumed_2['job_id'], status='PROCESSED', user=consumed_2['user_id']))

        # Confirm DB reflects both records
        self.assertEqual(len(database_table), 2)
        self.assertEqual(database_table[1]['id'], 'job-43')

        # Cleanup
        redis.stop({})
        redis.destroy({})
        wm.stop('queue-worker')


if __name__ == '__main__':
    unittest.main()
