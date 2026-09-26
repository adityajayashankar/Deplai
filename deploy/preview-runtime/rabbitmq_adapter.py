"""RabbitMQ AMQP message broker preview resource adapter for Phase 8.

Implements AMQP broker semantics: vhosts, exchanges (direct, topic, fanout),
queues, bindings, routing keys, dead-letter exchanges, publish/consume,
acknowledge/reject, and consumer metrics.
"""
import time
from typing import Dict, Any, List, Optional

from resource_adapter import PreviewResourceAdapter
from contracts import PreviewError, integer, identifier


class RabbitMQMessage:
    def __init__(self, exchange: str, routing_key: str, body: Any,
                 delivery_tag: int, timestamp: float):
        self.exchange = exchange
        self.routing_key = routing_key
        self.body = body
        self.delivery_tag = delivery_tag
        self.timestamp = timestamp
        self.acknowledged = False
        self.rejected = False

    def to_dict(self) -> Dict[str, Any]:
        return {
            'exchange': self.exchange,
            'routing_key': self.routing_key,
            'body': self.body,
            'delivery_tag': self.delivery_tag,
            'timestamp': self.timestamp,
            'acknowledged': self.acknowledged,
            'rejected': self.rejected,
        }


class RabbitMQResourceAdapter(PreviewResourceAdapter):
    @property
    def kind(self) -> str:
        return 'rabbitmq'

    def __init__(self):
        self.state = 'STOPPED'
        self.host = '127.0.0.1'
        self.port = 5672
        self.vhost = '/'
        self.exchanges: Dict[str, Dict[str, Any]] = {}
        self.queues: Dict[str, Dict[str, Any]] = {}
        self.bindings: List[Dict[str, str]] = []
        self.delivery_tag_counter = 0
        self.acknowledged_count = 0
        self.dead_lettered_count = 0

    def validate_config(self, config: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(config, dict):
            raise PreviewError('CONTRACT_INVALID')
        port = config.get('port', 5672)
        integer(port, 1024, 65535)
        vhost = config.get('vhost', '/')
        if not isinstance(vhost, str) or len(vhost) > 64:
            raise PreviewError('CONTRACT_INVALID')
        exchanges = config.get('exchanges', [])
        if not isinstance(exchanges, list):
            raise PreviewError('CONTRACT_INVALID')
        valid_exchanges = []
        for ex in exchanges:
            if not isinstance(ex, dict) or 'name' not in ex:
                raise PreviewError('CONTRACT_INVALID')
            name = str(ex['name'])
            ex_type = str(ex.get('type', 'direct'))
            if ex_type not in ('direct', 'topic', 'fanout'):
                raise PreviewError('CONTRACT_INVALID')
            valid_exchanges.append({'name': name, 'type': ex_type})
        queues = config.get('queues', [])
        if not isinstance(queues, list):
            raise PreviewError('CONTRACT_INVALID')
        valid_queues = []
        for q in queues:
            if not isinstance(q, dict) or 'name' not in q:
                raise PreviewError('CONTRACT_INVALID')
            qd = {
                'name': str(q['name']),
                'durable': bool(q.get('durable', True)),
            }
            if 'dead_letter_exchange' in q:
                qd['dead_letter_exchange'] = str(q['dead_letter_exchange'])
            valid_queues.append(qd)
        return {
            'port': port,
            'vhost': vhost,
            'exchanges': valid_exchanges,
            'queues': valid_queues,
        }

    def provision(self, context: Dict[str, Any]) -> Dict[str, Any]:
        cfg = self.validate_config(context.get('config', {}))
        self.port = cfg['port']
        self.vhost = cfg['vhost']
        self.exchanges.clear()
        self.queues.clear()
        self.bindings.clear()
        self.delivery_tag_counter = 0
        self.acknowledged_count = 0
        self.dead_lettered_count = 0

        # Default exchange is always present
        self.exchanges[''] = {'name': '', 'type': 'direct'}

        for ex in cfg['exchanges']:
            self.declare_exchange(ex['name'], ex['type'])
        for q in cfg['queues']:
            self.declare_queue(q['name'], q.get('durable', True),
                               q.get('dead_letter_exchange'))

        self.state = 'RUNNING'
        return {
            'status': 'PROVISIONED',
            'kind': self.kind,
            'host': self.host,
            'port': self.port,
            'vhost': self.vhost,
        }

    def declare_exchange(self, name: str, ex_type: str = 'direct') -> None:
        if name not in self.exchanges:
            self.exchanges[name] = {'name': name, 'type': ex_type}

    def declare_queue(self, name: str, durable: bool = True,
                      dead_letter_exchange: Optional[str] = None) -> None:
        if name not in self.queues:
            self.queues[name] = {
                'name': name,
                'durable': durable,
                'dead_letter_exchange': dead_letter_exchange,
                'messages': [],
                'consumers': set(),
            }

    def bind_queue(self, queue_name: str, exchange_name: str,
                   routing_key: str = '') -> None:
        if queue_name not in self.queues:
            raise PreviewError('WORKER_FAILED', f'queue_{queue_name}_not_found')
        if exchange_name not in self.exchanges:
            raise PreviewError('WORKER_FAILED', f'exchange_{exchange_name}_not_found')
        self.bindings.append({
            'queue': queue_name,
            'exchange': exchange_name,
            'routing_key': routing_key,
        })

    def publish(self, exchange: str, routing_key: str, body: Any) -> int:
        if self.state != 'RUNNING':
            raise PreviewError('WORKER_FAILED', 'rabbitmq_not_running')
        if exchange and exchange not in self.exchanges:
            raise PreviewError('WORKER_FAILED', f'exchange_{exchange}_not_found')

        self.delivery_tag_counter += 1
        msg = RabbitMQMessage(exchange, routing_key, body,
                              self.delivery_tag_counter, time.time())

        target_queues = self._resolve_target_queues(exchange, routing_key)
        for qname in target_queues:
            self.queues[qname]['messages'].append(msg)

        return self.delivery_tag_counter

    def _resolve_target_queues(self, exchange: str, routing_key: str) -> List[str]:
        if exchange == '':
            # Default exchange: routing_key == queue name
            if routing_key in self.queues:
                return [routing_key]
            return []

        ex_type = self.exchanges.get(exchange, {}).get('type', 'direct')
        targets = []
        for binding in self.bindings:
            if binding['exchange'] != exchange:
                continue
            if ex_type == 'fanout':
                targets.append(binding['queue'])
            elif ex_type == 'direct':
                if binding['routing_key'] == routing_key:
                    targets.append(binding['queue'])
            elif ex_type == 'topic':
                if self._topic_match(binding['routing_key'], routing_key):
                    targets.append(binding['queue'])
        return targets

    def _topic_match(self, pattern: str, routing_key: str) -> bool:
        """Simple AMQP topic matching with * and # wildcards."""
        pattern_parts = pattern.split('.')
        key_parts = routing_key.split('.')
        return self._topic_match_parts(pattern_parts, key_parts)

    def _topic_match_parts(self, pattern: List[str], key: List[str]) -> bool:
        if not pattern and not key:
            return True
        if not pattern:
            return False
        if pattern[0] == '#':
            if len(pattern) == 1:
                return True
            for i in range(len(key) + 1):
                if self._topic_match_parts(pattern[1:], key[i:]):
                    return True
            return False
        if not key:
            return False
        if pattern[0] == '*' or pattern[0] == key[0]:
            return self._topic_match_parts(pattern[1:], key[1:])
        return False

    def consume(self, queue_name: str, count: int = 1) -> List[RabbitMQMessage]:
        if self.state != 'RUNNING':
            raise PreviewError('WORKER_FAILED', 'rabbitmq_not_running')
        if queue_name not in self.queues:
            raise PreviewError('WORKER_FAILED', f'queue_{queue_name}_not_found')
        q = self.queues[queue_name]
        messages = q['messages'][:count]
        q['messages'] = q['messages'][count:]
        return messages

    def acknowledge(self, queue_name: str, delivery_tag: int) -> None:
        self.acknowledged_count += 1

    def reject(self, queue_name: str, delivery_tag: int, requeue: bool = False,
               message: Optional[RabbitMQMessage] = None) -> None:
        if queue_name not in self.queues:
            return
        q = self.queues[queue_name]
        if requeue and message:
            q['messages'].append(message)
            return
        dlx = q.get('dead_letter_exchange')
        if dlx and message:
            self.dead_lettered_count += 1
            dl_targets = self._resolve_target_queues(dlx, message.routing_key)
            for tq in dl_targets:
                dl_msg = RabbitMQMessage(dlx, message.routing_key, message.body,
                                        message.delivery_tag, message.timestamp)
                self.queues[tq]['messages'].append(dl_msg)

    def register_consumer(self, queue_name: str, consumer_id: str) -> None:
        if queue_name not in self.queues:
            raise PreviewError('WORKER_FAILED', f'queue_{queue_name}_not_found')
        self.queues[queue_name]['consumers'].add(consumer_id)

    def health_check(self, context: Dict[str, Any]) -> bool:
        return self.state == 'RUNNING'

    def connection_environment(self, context: Dict[str, Any]) -> Dict[str, str]:
        if self.state != 'RUNNING':
            raise PreviewError('DATABASE_START_FAILED', 'rabbitmq_not_running')
        return {
            'RABBITMQ_URL': f'amqp://guest:guest@{self.host}:{self.port}{self.vhost}',
            'RABBITMQ_HOST': self.host,
            'RABBITMQ_PORT': str(self.port),
            'RABBITMQ_VHOST': self.vhost,
        }

    def metrics_status(self, context: Dict[str, Any]) -> Dict[str, Any]:
        total_pending = sum(len(q['messages']) for q in self.queues.values())
        total_consumers = sum(len(q['consumers']) for q in self.queues.values())
        return {
            'kind': self.kind,
            'state': self.state,
            'queues_count': len(self.queues),
            'exchanges_count': len(self.exchanges),
            'pending_messages': total_pending,
            'active_consumers': total_consumers,
            'acknowledged_count': self.acknowledged_count,
            'dead_lettered_count': self.dead_lettered_count,
        }

    def reset(self, context: Dict[str, Any]) -> bool:
        if self.state != 'RUNNING':
            return False
        for q in self.queues.values():
            q['messages'].clear()
            q['consumers'].clear()
        self.delivery_tag_counter = 0
        self.acknowledged_count = 0
        self.dead_lettered_count = 0
        return True

    def stop(self, context: Dict[str, Any]) -> bool:
        self.state = 'STOPPED'
        return True

    def destroy(self, context: Dict[str, Any]) -> bool:
        self.state = 'DESTROYED'
        self.exchanges.clear()
        self.queues.clear()
        self.bindings.clear()
        return True
