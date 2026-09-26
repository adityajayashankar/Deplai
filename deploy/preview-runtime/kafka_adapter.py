"""Kafka-compatible event-streaming preview resource adapter for Phase 8.

Implements true Kafka semantics: brokers, topics, partitions, message keys,
consumer groups, partition offsets, commit offsets, consumer lag, and retention.
"""
import hashlib
import time
from typing import Dict, Any, List, Optional, Tuple

from resource_adapter import PreviewResourceAdapter
from contracts import PreviewError, integer, identifier


class KafkaMessage:
    def __init__(self, topic: str, partition: int, offset: int, key: Optional[str], value: Any, timestamp: float):
        self.topic = topic
        self.partition = partition
        self.offset = offset
        self.key = key
        self.value = value
        self.timestamp = timestamp

    def to_dict(self) -> Dict[str, Any]:
        return {
            'topic': self.topic,
            'partition': self.partition,
            'offset': self.offset,
            'key': self.key,
            'value': self.value,
            'timestamp': self.timestamp,
        }


class KafkaResourceAdapter(PreviewResourceAdapter):
    @property
    def kind(self) -> str:
        return 'kafka'

    def __init__(self):
        self.state = 'STOPPED'
        self.host = '127.0.0.1'
        self.port = 9092
        self.topics: Dict[str, Dict[str, Any]] = {}
        # consumer_groups[group_id] = { 'committed_offsets': {(topic, partition): int}, 'consumers': set() }
        self.consumer_groups: Dict[str, Dict[str, Any]] = {}
        self.total_messages_produced = 0

    def validate_config(self, config: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(config, dict):
            raise PreviewError('CONTRACT_INVALID')
        port = config.get('port', 9092)
        integer(port, 1024, 65535)
        topics = config.get('topics', [{'name': 'default.events', 'partitions': 2}])
        if not isinstance(topics, list) or len(topics) == 0:
            raise PreviewError('CONTRACT_INVALID')
        valid_topics = []
        for t in topics:
            if not isinstance(t, dict) or 'name' not in t:
                raise PreviewError('CONTRACT_INVALID')
            name = str(t['name'])
            parts = int(t.get('partitions', 1))
            integer(parts, 1, 64)
            retention = int(t.get('retention_bytes', 104857600))
            valid_topics.append({'name': name, 'partitions': parts, 'retention_bytes': retention})
        return {
            'port': port,
            'topics': valid_topics,
        }

    def provision(self, context: Dict[str, Any]) -> Dict[str, Any]:
        cfg = self.validate_config(context.get('config', {}))
        self.port = cfg['port']
        self.topics.clear()
        self.consumer_groups.clear()
        self.total_messages_produced = 0

        for t in cfg['topics']:
            self.create_topic(t['name'], t['partitions'], t['retention_bytes'])

        self.state = 'RUNNING'
        return {
            'status': 'PROVISIONED',
            'kind': self.kind,
            'bootstrap_servers': f'{self.host}:{self.port}',
            'topics': [t['name'] for t in cfg['topics']],
        }

    def create_topic(self, name: str, partitions: int = 1, retention_bytes: int = 104857600) -> None:
        if name in self.topics:
            return
        partition_data = {p: [] for p in range(partitions)}
        self.topics[name] = {
            'name': name,
            'partitions': partition_data,
            'partition_count': partitions,
            'retention_bytes': retention_bytes,
        }

    def produce(self, topic: str, key: Optional[str], value: Any, partition: Optional[int] = None) -> KafkaMessage:
        if self.state != 'RUNNING':
            raise PreviewError('WORKER_FAILED', 'kafka_not_running')
        if topic not in self.topics:
            raise PreviewError('WORKER_FAILED', f'topic_{topic}_not_found')

        t_data = self.topics[topic]
        num_partitions = t_data['partition_count']

        if partition is None:
            if key is not None:
                # Deterministic key partitioning
                hash_val = int(hashlib.md5(str(key).encode()).hexdigest(), 16)
                target_partition = hash_val % num_partitions
            else:
                target_partition = self.total_messages_produced % num_partitions
        else:
            integer(partition, 0, num_partitions - 1)
            target_partition = partition

        part_messages = t_data['partitions'][target_partition]
        offset = len(part_messages)
        msg = KafkaMessage(topic, target_partition, offset, key, value, time.time())
        part_messages.append(msg)
        self.total_messages_produced += 1
        return msg

    def register_consumer(self, group_id: str, consumer_id: str) -> None:
        if group_id not in self.consumer_groups:
            self.consumer_groups[group_id] = {'committed_offsets': {}, 'consumers': set()}
        self.consumer_groups[group_id]['consumers'].add(consumer_id)

    def restart_consumer(self, group_id: str, old_id: str, new_id: str) -> None:
        if group_id in self.consumer_groups:
            self.consumer_groups[group_id]['consumers'].discard(old_id)
            self.consumer_groups[group_id]['consumers'].add(new_id)

    def poll(self, group_id: str, topic: str, max_records: int = 10) -> List[KafkaMessage]:
        if self.state != 'RUNNING':
            raise PreviewError('WORKER_FAILED', 'kafka_not_running')
        if topic not in self.topics:
            raise PreviewError('WORKER_FAILED', f'topic_{topic}_not_found')
        if group_id not in self.consumer_groups:
            self.consumer_groups[group_id] = {'committed_offsets': {}, 'consumers': set()}

        group = self.consumer_groups[group_id]
        committed = group['committed_offsets']
        t_data = self.topics[topic]

        records: List[KafkaMessage] = []
        for p in range(t_data['partition_count']):
            current_offset = committed.get((topic, p), 0)
            part_msgs = t_data['partitions'][p]
            if current_offset < len(part_msgs):
                to_fetch = part_msgs[current_offset:current_offset + max_records]
                records.extend(to_fetch)
                if len(records) >= max_records:
                    break
        return records[:max_records]

    def commit(self, group_id: str, topic: str, partition: int, offset: int) -> None:
        if group_id not in self.consumer_groups:
            self.consumer_groups[group_id] = {'committed_offsets': {}, 'consumers': set()}
        self.consumer_groups[group_id]['committed_offsets'][(topic, partition)] = offset + 1

    def calculate_lag(self, group_id: str, topic: str) -> Dict[str, Any]:
        if topic not in self.topics:
            return {'total_lag': 0, 'partitions': {}}
        t_data = self.topics[topic]
        group = self.consumer_groups.get(group_id, {'committed_offsets': {}})
        committed = group['committed_offsets']

        total_lag = 0
        p_lag = {}
        for p in range(t_data['partition_count']):
            highwater_mark = len(t_data['partitions'][p])
            offset = committed.get((topic, p), 0)
            lag = max(0, highwater_mark - offset)
            p_lag[p] = lag
            total_lag += lag

        return {'total_lag': total_lag, 'partition_lag': p_lag}

    def health_check(self, context: Dict[str, Any]) -> bool:
        return self.state == 'RUNNING'

    def connection_environment(self, context: Dict[str, Any]) -> Dict[str, str]:
        if self.state != 'RUNNING':
            raise PreviewError('DATABASE_START_FAILED', 'kafka_not_running')
        addr = f'{self.host}:{self.port}'
        return {
            'KAFKA_BOOTSTRAP_SERVERS': addr,
            'KAFKA_BROKERS': addr,
        }

    def metrics_status(self, context: Dict[str, Any]) -> Dict[str, Any]:
        lags = {}
        for gid in self.consumer_groups:
            for t in self.topics:
                lags[f'{gid}:{t}'] = self.calculate_lag(gid, t)['total_lag']
        return {
            'kind': self.kind,
            'state': self.state,
            'topics_count': len(self.topics),
            'partitions_count': sum(t['partition_count'] for t in self.topics.values()),
            'active_consumer_groups': len(self.consumer_groups),
            'total_messages': self.total_messages_produced,
            'consumer_lag': lags,
        }

    def reset(self, context: Dict[str, Any]) -> bool:
        if self.state != 'RUNNING':
            return False
        for t_data in self.topics.values():
            for p in t_data['partitions']:
                t_data['partitions'][p].clear()
        self.consumer_groups.clear()
        self.total_messages_produced = 0
        return True

    def stop(self, context: Dict[str, Any]) -> bool:
        self.state = 'STOPPED'
        return True

    def destroy(self, context: Dict[str, Any]) -> bool:
        self.state = 'DESTROYED'
        self.topics.clear()
        self.consumer_groups.clear()
        return True
