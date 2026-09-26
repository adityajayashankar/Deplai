"""Comprehensive acceptance and unit tests for Phase 8 complex preview resources.

Tests RabbitMQ, Kafka, Search, and Vector adapters, including:
- Lifecycle management (provision, health, stop, destroy)
- Domain-specific operations (publish/consume, produce/poll, index/search, upsert/query)
- Dead-letter routing, consumer group lag, full-text search, cosine similarity
- Acceptance benchmark: Kafka end-to-end consumer group workflow
"""
import math
import unittest

from contracts import PreviewError, validate
from kafka_adapter import KafkaResourceAdapter
from rabbitmq_adapter import RabbitMQResourceAdapter
from search_adapter import SearchResourceAdapter
from vector_adapter import VectorResourceAdapter


class TestKafkaAdapter(unittest.TestCase):
    def setUp(self):
        self.adapter = KafkaResourceAdapter()

    def test_lifecycle_provision_health_stop_destroy(self):
        self.assertEqual(self.adapter.kind, 'kafka')
        self.assertFalse(self.adapter.health_check({}))

        result = self.adapter.provision({'config': {
            'port': 9092,
            'topics': [{'name': 'orders', 'partitions': 3}],
        }})
        self.assertEqual(result['status'], 'PROVISIONED')
        self.assertIn('orders', result['topics'])
        self.assertTrue(self.adapter.health_check({}))

        env = self.adapter.connection_environment({})
        self.assertEqual(env['KAFKA_BOOTSTRAP_SERVERS'], '127.0.0.1:9092')

        self.assertTrue(self.adapter.stop({}))
        self.assertFalse(self.adapter.health_check({}))
        self.assertTrue(self.adapter.destroy({}))

    def test_produce_key_partitioning(self):
        self.adapter.provision({'config': {
            'topics': [{'name': 'events', 'partitions': 4}],
        }})
        # Same key always goes to same partition
        msg1 = self.adapter.produce('events', 'user-42', {'action': 'login'})
        msg2 = self.adapter.produce('events', 'user-42', {'action': 'logout'})
        self.assertEqual(msg1.partition, msg2.partition)

    def test_consumer_group_poll_and_commit(self):
        self.adapter.provision({'config': {
            'topics': [{'name': 'tasks', 'partitions': 2}],
        }})
        self.adapter.register_consumer('group-A', 'consumer-1')

        # Produce messages
        for i in range(5):
            self.adapter.produce('tasks', None, f'task-{i}')

        # Poll without commit
        records = self.adapter.poll('group-A', 'tasks', max_records=3)
        self.assertEqual(len(records), 3)

        # Commit offsets for consumed records
        for rec in records:
            self.adapter.commit('group-A', 'tasks', rec.partition, rec.offset)

        # Second poll should get remaining records
        records2 = self.adapter.poll('group-A', 'tasks', max_records=10)
        self.assertEqual(len(records2), 2)

    def test_consumer_group_lag_calculation(self):
        self.adapter.provision({'config': {
            'topics': [{'name': 'log', 'partitions': 2}],
        }})
        self.adapter.register_consumer('lag-group', 'c1')

        # Produce 6 messages (3 per partition expected with round-robin)
        for i in range(6):
            self.adapter.produce('log', None, f'msg-{i}')

        lag_before = self.adapter.calculate_lag('lag-group', 'log')
        self.assertEqual(lag_before['total_lag'], 6)

        # Consume and commit some
        records = self.adapter.poll('lag-group', 'log', max_records=4)
        for rec in records:
            self.adapter.commit('lag-group', 'log', rec.partition, rec.offset)

        lag_after = self.adapter.calculate_lag('lag-group', 'log')
        self.assertLess(lag_after['total_lag'], lag_before['total_lag'])

    def test_consumer_restart_preserves_offset(self):
        self.adapter.provision({'config': {
            'topics': [{'name': 'stream', 'partitions': 1}],
        }})
        self.adapter.register_consumer('restart-group', 'old-consumer')

        self.adapter.produce('stream', None, 'msg-A')
        self.adapter.produce('stream', None, 'msg-B')

        records = self.adapter.poll('restart-group', 'stream', max_records=1)
        self.assertEqual(len(records), 1)
        self.adapter.commit('restart-group', 'stream', records[0].partition, records[0].offset)

        # Restart consumer
        self.adapter.restart_consumer('restart-group', 'old-consumer', 'new-consumer')

        # After restart, only uncommitted messages should be returned
        remaining = self.adapter.poll('restart-group', 'stream', max_records=10)
        self.assertEqual(len(remaining), 1)
        self.assertEqual(remaining[0].value, 'msg-B')

    def test_multi_consumer_group_independence(self):
        self.adapter.provision({'config': {
            'topics': [{'name': 'shared', 'partitions': 1}],
        }})
        self.adapter.register_consumer('group-X', 'cx1')
        self.adapter.register_consumer('group-Y', 'cy1')

        self.adapter.produce('shared', None, 'event-1')
        self.adapter.produce('shared', None, 'event-2')

        # group-X consumes 1
        rx = self.adapter.poll('group-X', 'shared', max_records=1)
        self.adapter.commit('group-X', 'shared', rx[0].partition, rx[0].offset)

        # group-Y sees all 2 (independent offsets)
        ry = self.adapter.poll('group-Y', 'shared', max_records=10)
        self.assertEqual(len(ry), 2)

    def test_reset_clears_messages_and_groups(self):
        self.adapter.provision({'config': {
            'topics': [{'name': 't1', 'partitions': 1}],
        }})
        self.adapter.produce('t1', None, 'data')
        self.adapter.register_consumer('g1', 'c1')
        self.assertTrue(self.adapter.reset({}))
        metrics = self.adapter.metrics_status({})
        self.assertEqual(metrics['total_messages'], 0)
        self.assertEqual(metrics['active_consumer_groups'], 0)

    def test_metrics_status(self):
        self.adapter.provision({'config': {
            'topics': [
                {'name': 'alpha', 'partitions': 2},
                {'name': 'beta', 'partitions': 3},
            ],
        }})
        metrics = self.adapter.metrics_status({})
        self.assertEqual(metrics['topics_count'], 2)
        self.assertEqual(metrics['partitions_count'], 5)


class TestRabbitMQAdapter(unittest.TestCase):
    def setUp(self):
        self.adapter = RabbitMQResourceAdapter()

    def test_lifecycle_provision_health_stop_destroy(self):
        self.assertEqual(self.adapter.kind, 'rabbitmq')
        self.assertFalse(self.adapter.health_check({}))

        result = self.adapter.provision({'config': {
            'port': 5672,
            'vhost': '/preview',
            'exchanges': [{'name': 'orders.topic', 'type': 'topic'}],
            'queues': [{'name': 'order-queue', 'durable': True}],
        }})
        self.assertEqual(result['status'], 'PROVISIONED')
        self.assertTrue(self.adapter.health_check({}))

        env = self.adapter.connection_environment({})
        self.assertIn('amqp://', env['RABBITMQ_URL'])
        self.assertEqual(env['RABBITMQ_VHOST'], '/preview')

        self.assertTrue(self.adapter.stop({}))
        self.assertTrue(self.adapter.destroy({}))

    def test_publish_consume_direct_exchange(self):
        self.adapter.provision({'config': {
            'exchanges': [{'name': 'tasks', 'type': 'direct'}],
            'queues': [{'name': 'task-queue'}],
        }})
        self.adapter.bind_queue('task-queue', 'tasks', routing_key='process')

        self.adapter.publish('tasks', 'process', {'job': 'generate_report'})
        self.adapter.publish('tasks', 'process', {'job': 'send_email'})

        msgs = self.adapter.consume('task-queue', count=2)
        self.assertEqual(len(msgs), 2)
        self.assertEqual(msgs[0].body, {'job': 'generate_report'})
        self.assertEqual(msgs[1].body, {'job': 'send_email'})

    def test_fanout_exchange_broadcasts_to_all(self):
        self.adapter.provision({'config': {
            'exchanges': [{'name': 'events', 'type': 'fanout'}],
            'queues': [{'name': 'q1'}, {'name': 'q2'}],
        }})
        self.adapter.bind_queue('q1', 'events')
        self.adapter.bind_queue('q2', 'events')

        self.adapter.publish('events', '', {'event': 'user.registered'})

        msgs_q1 = self.adapter.consume('q1')
        msgs_q2 = self.adapter.consume('q2')
        self.assertEqual(len(msgs_q1), 1)
        self.assertEqual(len(msgs_q2), 1)
        self.assertEqual(msgs_q1[0].body, msgs_q2[0].body)

    def test_topic_exchange_routing(self):
        self.adapter.provision({'config': {
            'exchanges': [{'name': 'logs', 'type': 'topic'}],
            'queues': [{'name': 'all-errors'}, {'name': 'kern-all'}],
        }})
        self.adapter.bind_queue('all-errors', 'logs', routing_key='*.error')
        self.adapter.bind_queue('kern-all', 'logs', routing_key='kern.*')

        self.adapter.publish('logs', 'kern.error', 'kernel panic')
        self.adapter.publish('logs', 'kern.info', 'kernel info')
        self.adapter.publish('logs', 'app.error', 'app crash')

        errors = self.adapter.consume('all-errors', count=10)
        kern = self.adapter.consume('kern-all', count=10)

        error_bodies = [m.body for m in errors]
        kern_bodies = [m.body for m in kern]

        self.assertIn('kernel panic', error_bodies)
        self.assertIn('app crash', error_bodies)
        self.assertIn('kernel panic', kern_bodies)
        self.assertIn('kernel info', kern_bodies)

    def test_dead_letter_exchange_routing(self):
        self.adapter.provision({'config': {
            'exchanges': [
                {'name': 'main', 'type': 'direct'},
                {'name': 'dlx', 'type': 'fanout'},
            ],
            'queues': [
                {'name': 'work', 'dead_letter_exchange': 'dlx'},
                {'name': 'dead-letters'},
            ],
        }})
        self.adapter.bind_queue('work', 'main', routing_key='job')
        self.adapter.bind_queue('dead-letters', 'dlx')

        self.adapter.publish('main', 'job', {'task': 'process'})
        msgs = self.adapter.consume('work', count=1)
        self.assertEqual(len(msgs), 1)

        # Reject message -> dead letter
        self.adapter.reject('work', msgs[0].delivery_tag, requeue=False, message=msgs[0])

        dl_msgs = self.adapter.consume('dead-letters', count=1)
        self.assertEqual(len(dl_msgs), 1)
        self.assertEqual(dl_msgs[0].body, {'task': 'process'})

        metrics = self.adapter.metrics_status({})
        self.assertEqual(metrics['dead_lettered_count'], 1)

    def test_acknowledge_count(self):
        self.adapter.provision({'config': {
            'queues': [{'name': 'ack-queue'}],
        }})
        # Publish via default exchange
        self.adapter.publish('', 'ack-queue', 'msg-1')
        msgs = self.adapter.consume('ack-queue', count=1)
        self.adapter.acknowledge('ack-queue', msgs[0].delivery_tag)

        metrics = self.adapter.metrics_status({})
        self.assertEqual(metrics['acknowledged_count'], 1)

    def test_requeue_on_reject(self):
        self.adapter.provision({'config': {
            'queues': [{'name': 'requeue-q'}],
        }})
        self.adapter.publish('', 'requeue-q', 'retry-me')
        msgs = self.adapter.consume('requeue-q', count=1)
        self.assertEqual(len(msgs), 1)

        # Reject with requeue=True
        self.adapter.reject('requeue-q', msgs[0].delivery_tag, requeue=True, message=msgs[0])

        # Should be back in queue
        msgs2 = self.adapter.consume('requeue-q', count=1)
        self.assertEqual(len(msgs2), 1)
        self.assertEqual(msgs2[0].body, 'retry-me')

    def test_metrics_and_reset(self):
        self.adapter.provision({'config': {
            'exchanges': [{'name': 'ex1', 'type': 'direct'}],
            'queues': [{'name': 'q1'}],
        }})
        self.adapter.bind_queue('q1', 'ex1', routing_key='key')
        self.adapter.publish('ex1', 'key', 'data')

        metrics = self.adapter.metrics_status({})
        self.assertEqual(metrics['pending_messages'], 1)

        self.assertTrue(self.adapter.reset({}))
        metrics_after = self.adapter.metrics_status({})
        self.assertEqual(metrics_after['pending_messages'], 0)


class TestSearchAdapter(unittest.TestCase):
    def setUp(self):
        self.adapter = SearchResourceAdapter()

    def test_lifecycle_provision_health_stop_destroy(self):
        self.assertEqual(self.adapter.kind, 'search')
        self.assertFalse(self.adapter.health_check({}))

        result = self.adapter.provision({'config': {
            'port': 7700,
            'indexes': [{'name': 'products', 'primary_key': 'id',
                         'searchable_attributes': ['title', 'description'],
                         'filterable_attributes': ['category', 'price']}],
        }})
        self.assertEqual(result['status'], 'PROVISIONED')
        self.assertIn('products', result['indexes'])
        self.assertTrue(self.adapter.health_check({}))

        env = self.adapter.connection_environment({})
        self.assertEqual(env['SEARCH_URL'], 'http://127.0.0.1:7700')
        self.assertEqual(env['SEARCH_API_KEY'], 'preview-search-key')

        self.assertTrue(self.adapter.stop({}))
        self.assertTrue(self.adapter.destroy({}))

    def test_document_indexing_and_full_text_search(self):
        self.adapter.provision({'config': {
            'indexes': [{'name': 'articles', 'primary_key': 'id',
                         'searchable_attributes': ['title', 'body']}],
        }})
        self.adapter.add_documents('articles', [
            {'id': '1', 'title': 'Introduction to Python', 'body': 'Learn the basics of Python programming.', 'category': 'tutorial'},
            {'id': '2', 'title': 'JavaScript Guide', 'body': 'Master modern JavaScript features.', 'category': 'tutorial'},
            {'id': '3', 'title': 'Deploying with Docker', 'body': 'Container best practices for production.', 'category': 'devops'},
        ])

        # Full-text search
        results = self.adapter.search('articles', text='Python')
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]['id'], '1')

        # Case-insensitive
        results2 = self.adapter.search('articles', text='javascript')
        self.assertEqual(len(results2), 1)
        self.assertEqual(results2[0]['id'], '2')

    def test_filtered_search(self):
        self.adapter.provision({'config': {
            'indexes': [{'name': 'items', 'primary_key': 'id',
                         'filterable_attributes': ['category']}],
        }})
        self.adapter.add_documents('items', [
            {'id': 'a', 'title': 'Widget Alpha', 'category': 'hardware'},
            {'id': 'b', 'title': 'Widget Beta', 'category': 'software'},
            {'id': 'c', 'title': 'Widget Gamma', 'category': 'hardware'},
        ])

        # Filter by category
        results = self.adapter.search('items', filters={'category': 'hardware'})
        self.assertEqual(len(results), 2)
        ids = {r['id'] for r in results}
        self.assertEqual(ids, {'a', 'c'})

    def test_combined_text_and_filter(self):
        self.adapter.provision({'config': {
            'indexes': [{'name': 'docs', 'primary_key': 'id',
                         'searchable_attributes': ['content'],
                         'filterable_attributes': ['type']}],
        }})
        self.adapter.add_documents('docs', [
            {'id': '1', 'content': 'Security vulnerability found', 'type': 'alert'},
            {'id': '2', 'content': 'Security best practices', 'type': 'guide'},
            {'id': '3', 'content': 'Performance optimization', 'type': 'guide'},
        ])

        results = self.adapter.search('docs', text='Security', filters={'type': 'guide'})
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]['id'], '2')

    def test_document_delete_and_update(self):
        self.adapter.provision({'config': {
            'indexes': [{'name': 'notes', 'primary_key': 'id'}],
        }})
        self.adapter.add_documents('notes', [
            {'id': 'n1', 'text': 'Original note'},
        ])

        # Delete
        self.assertTrue(self.adapter.delete_document('notes', 'n1'))
        results = self.adapter.search('notes', text='Original')
        self.assertEqual(len(results), 0)

        # Re-add and search
        self.adapter.add_documents('notes', [
            {'id': 'n2', 'text': 'New note content'},
        ])
        results = self.adapter.search('notes', text='New')
        self.assertEqual(len(results), 1)

    def test_metrics_and_reset(self):
        self.adapter.provision({'config': {
            'indexes': [{'name': 'idx1'}],
        }})
        self.adapter.add_documents('idx1', [
            {'id': 'a', 'title': 'A'}, {'id': 'b', 'title': 'B'},
        ])
        metrics = self.adapter.metrics_status({})
        self.assertEqual(metrics['indexes_count'], 1)
        self.assertEqual(metrics['documents_count'], 2)

        self.assertTrue(self.adapter.reset({}))
        metrics2 = self.adapter.metrics_status({})
        self.assertEqual(metrics2['documents_count'], 0)


class TestVectorAdapter(unittest.TestCase):
    def setUp(self):
        self.adapter = VectorResourceAdapter()

    def test_lifecycle_provision_health_stop_destroy(self):
        self.assertEqual(self.adapter.kind, 'vector')
        self.assertFalse(self.adapter.health_check({}))

        result = self.adapter.provision({'config': {
            'backend': 'pgvector',
            'dimension': 4,
            'distance_metric': 'cosine',
            'collections': ['embeddings'],
            'port': 6333,
        }})
        self.assertEqual(result['status'], 'PROVISIONED')
        self.assertTrue(result['pgvector_enabled'])
        self.assertIn('embeddings', result['collections'])
        self.assertTrue(self.adapter.health_check({}))

        env = self.adapter.connection_environment({})
        self.assertEqual(env['PGVECTOR_ENABLED'], 'true')
        self.assertIn('6333', env['VECTOR_STORE_URL'])

        self.assertTrue(self.adapter.stop({}))
        self.assertTrue(self.adapter.destroy({}))

    def test_standalone_backend_no_pgvector(self):
        result = self.adapter.provision({'config': {
            'backend': 'standalone',
            'dimension': 384,
            'distance_metric': 'l2',
        }})
        self.assertFalse(result['pgvector_enabled'])
        env = self.adapter.connection_environment({})
        self.assertNotIn('PGVECTOR_ENABLED', env)

    def test_upsert_and_cosine_similarity_search(self):
        self.adapter.provision({'config': {
            'backend': 'standalone',
            'dimension': 3,
            'distance_metric': 'cosine',
            'collections': ['docs'],
        }})
        self.adapter.upsert_vectors('docs', [
            {'id': 'v1', 'embedding': [1.0, 0.0, 0.0], 'payload': {'label': 'x-axis'}},
            {'id': 'v2', 'embedding': [0.0, 1.0, 0.0], 'payload': {'label': 'y-axis'}},
            {'id': 'v3', 'embedding': [0.707, 0.707, 0.0], 'payload': {'label': 'diagonal'}},
        ])

        # Query close to x-axis
        results = self.adapter.similarity_search('docs', [0.9, 0.1, 0.0], top_k=2)
        self.assertEqual(len(results), 2)
        # v1 (x-axis) should be most similar
        self.assertEqual(results[0]['id'], 'v1')

    def test_l2_distance_search(self):
        self.adapter.provision({'config': {
            'backend': 'standalone',
            'dimension': 2,
            'distance_metric': 'l2',
            'collections': ['points'],
        }})
        self.adapter.upsert_vectors('points', [
            {'id': 'p1', 'embedding': [0.0, 0.0], 'payload': {'name': 'origin'}},
            {'id': 'p2', 'embedding': [3.0, 4.0], 'payload': {'name': 'far'}},
            {'id': 'p3', 'embedding': [1.0, 1.0], 'payload': {'name': 'near'}},
        ])

        # Query from [0.5, 0.5] — nearest should be origin and near
        results = self.adapter.similarity_search('points', [0.5, 0.5], top_k=2)
        self.assertEqual(len(results), 2)
        # For L2, lower distance = more similar, so p3 at (1,1) and p1 at (0,0) are closest
        result_ids = [r['id'] for r in results]
        self.assertIn('p3', result_ids)
        self.assertIn('p1', result_ids)
        # p2 at (3,4) should not be in top 2
        self.assertNotIn('p2', result_ids)

    def test_inner_product_search(self):
        self.adapter.provision({'config': {
            'backend': 'standalone',
            'dimension': 3,
            'distance_metric': 'ip',
            'collections': ['ip_col'],
        }})
        self.adapter.upsert_vectors('ip_col', [
            {'id': 'a', 'embedding': [1.0, 2.0, 3.0]},
            {'id': 'b', 'embedding': [0.0, 0.0, 1.0]},
        ])

        results = self.adapter.similarity_search('ip_col', [1.0, 1.0, 1.0], top_k=2)
        # ip of a with query = 1+2+3=6, ip of b with query = 1
        self.assertEqual(results[0]['id'], 'a')

    def test_dimension_mismatch_rejected(self):
        self.adapter.provision({'config': {
            'backend': 'standalone',
            'dimension': 4,
            'distance_metric': 'cosine',
            'collections': ['strict'],
        }})
        # Wrong dimension on upsert
        with self.assertRaises(PreviewError):
            self.adapter.upsert_vectors('strict', [
                {'id': 'bad', 'embedding': [1.0, 2.0]},
            ])

        # Wrong dimension on query
        self.adapter.upsert_vectors('strict', [
            {'id': 'ok', 'embedding': [1.0, 0.0, 0.0, 0.0]},
        ])
        with self.assertRaises(PreviewError):
            self.adapter.similarity_search('strict', [1.0, 0.0])

    def test_payload_filter_in_search(self):
        self.adapter.provision({'config': {
            'backend': 'standalone',
            'dimension': 2,
            'distance_metric': 'cosine',
            'collections': ['filtered'],
        }})
        self.adapter.upsert_vectors('filtered', [
            {'id': 'v1', 'embedding': [1.0, 0.0], 'payload': {'type': 'code'}},
            {'id': 'v2', 'embedding': [0.9, 0.1], 'payload': {'type': 'docs'}},
            {'id': 'v3', 'embedding': [0.8, 0.2], 'payload': {'type': 'code'}},
        ])

        results = self.adapter.similarity_search(
            'filtered', [1.0, 0.0], top_k=5,
            filter_payload={'type': 'code'}
        )
        result_ids = {r['id'] for r in results}
        self.assertEqual(result_ids, {'v1', 'v3'})

    def test_upsert_overwrites_existing(self):
        self.adapter.provision({'config': {
            'backend': 'standalone',
            'dimension': 2,
            'distance_metric': 'cosine',
            'collections': ['upsert_test'],
        }})
        self.adapter.upsert_vectors('upsert_test', [
            {'id': 'x', 'embedding': [1.0, 0.0], 'payload': {'v': 1}},
        ])
        self.adapter.upsert_vectors('upsert_test', [
            {'id': 'x', 'embedding': [0.0, 1.0], 'payload': {'v': 2}},
        ])
        metrics = self.adapter.metrics_status({})
        self.assertEqual(metrics['total_vectors'], 1)

        results = self.adapter.similarity_search('upsert_test', [0.0, 1.0], top_k=1)
        self.assertEqual(results[0]['payload']['v'], 2)

    def test_metrics_and_reset(self):
        self.adapter.provision({'config': {
            'backend': 'standalone',
            'dimension': 3,
            'distance_metric': 'cosine',
            'collections': ['m1'],
        }})
        self.adapter.upsert_vectors('m1', [
            {'id': 'v1', 'embedding': [1, 0, 0]},
            {'id': 'v2', 'embedding': [0, 1, 0]},
        ])
        metrics = self.adapter.metrics_status({})
        self.assertEqual(metrics['total_vectors'], 2)
        self.assertEqual(metrics['collections_count'], 1)

        self.assertTrue(self.adapter.reset({}))
        metrics2 = self.adapter.metrics_status({})
        self.assertEqual(metrics2['total_vectors'], 0)


class TestContractsComplexResources(unittest.TestCase):
    """Verify that contracts.py now accepts complex resource kinds."""

    def _base_manifest(self, resources=None):
        return {
            'schema_version': 1,
            'scope': {
                'owner_user_id': 'user1',
                'organization_id': 'org1',
                'project_id': 'proj1',
                'session_id': 'sess1',
            },
            'revision': 'a' * 40,
            'worktree_id': 'wt1',
            'runtime_manifest_sha256': 'b' * 64,
            'preview_manifest_sha256': 'c' * 64,
            'services': [{
                'id': 'web', 'role': 'frontend', 'framework': 'react-vite',
                'directory': '.', 'install': ['npm', 'install'],
                'start': ['npm', 'run', 'dev'], 'migration': None,
                'port': 3000, 'health_path': '/health',
                'environment_keys': [],
            }],
            'resources': resources or [],
            'quota': {
                'cpu': 2, 'memory_mb': 2048, 'disk_mb': 4096, 'pids': 256,
                'idle_seconds': 1800, 'lifetime_seconds': 7200,
                'startup_seconds': 300, 'runtime_resources': 8,
                'concurrent_previews': 2,
            },
        }

    def test_complex_resource_kinds_accepted(self):
        for kind in ('rabbitmq', 'kafka', 'search', 'vector'):
            manifest = self._base_manifest([{'id': f'res-{kind}', 'kind': kind}])
            result = validate(manifest)
            self.assertEqual(result['resources'][0]['kind'], kind)

    def test_base_resource_kinds_still_accepted(self):
        for kind in ('postgres', 'redis', 'mongodb', 's3'):
            manifest = self._base_manifest([{'id': f'res-{kind}', 'kind': kind}])
            result = validate(manifest)
            self.assertEqual(result['resources'][0]['kind'], kind)

    def test_invalid_resource_kind_rejected(self):
        manifest = self._base_manifest([{'id': 'bad', 'kind': 'memcached'}])
        with self.assertRaises(Exception):
            validate(manifest)


class TestAcceptanceBenchmarkKafkaEndToEnd(unittest.TestCase):
    """Full Kafka end-to-end scenario:
    API -> produce to topic -> consumer group poll -> DB update ->
    frontend state reflect -> consumer restart with committed offset replay.
    """

    def test_kafka_e2e_consumer_group_workflow(self):
        # 1. Provision Kafka
        kafka = KafkaResourceAdapter()
        kafka.provision({'config': {
            'topics': [{'name': 'orders.events', 'partitions': 2}],
        }})
        self.assertTrue(kafka.health_check({}))

        # 2. Register consumer group for order processing
        kafka.register_consumer('order-processing', 'worker-1')

        # 3. API produces order events
        mock_db = []
        for i in range(4):
            kafka.produce('orders.events', f'order-{i}', {
                'order_id': f'order-{i}',
                'action': 'created',
                'amount': 100 + i * 25,
            })

        # 4. Consumer polls and processes
        records = kafka.poll('order-processing', 'orders.events', max_records=3)
        self.assertGreaterEqual(len(records), 1)

        for rec in records:
            mock_db.append({
                'order_id': rec.value['order_id'],
                'status': 'PROCESSED',
                'amount': rec.value['amount'],
            })
            kafka.commit('order-processing', 'orders.events', rec.partition, rec.offset)

        # 5. Verify lag reduced
        lag = kafka.calculate_lag('order-processing', 'orders.events')
        self.assertLess(lag['total_lag'], 4)

        # 6. Simulate consumer crash and restart
        kafka.restart_consumer('order-processing', 'worker-1', 'worker-2')

        # 7. New consumer polls remaining (uncommitted) records
        remaining = kafka.poll('order-processing', 'orders.events', max_records=10)
        for rec in remaining:
            mock_db.append({
                'order_id': rec.value['order_id'],
                'status': 'PROCESSED',
                'amount': rec.value['amount'],
            })
            kafka.commit('order-processing', 'orders.events', rec.partition, rec.offset)

        # 8. All messages processed
        final_lag = kafka.calculate_lag('order-processing', 'orders.events')
        self.assertEqual(final_lag['total_lag'], 0)

        # 9. Frontend state reflects all orders
        self.assertEqual(len(mock_db), 4)
        order_ids = {r['order_id'] for r in mock_db}
        self.assertEqual(order_ids, {'order-0', 'order-1', 'order-2', 'order-3'})

        # 10. Cleanup
        kafka.stop({})
        kafka.destroy({})


if __name__ == '__main__':
    unittest.main()
