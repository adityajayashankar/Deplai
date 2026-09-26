"""Vector store preview resource adapter for Phase 8.

Supports pgvector extension for PostgreSQL and a generic standalone vector store.
Implements collection creation with dimension/distance-metric validation,
vector embedding upsert with payload metadata, and top-K nearest-neighbor
similarity search via cosine, L2, or inner-product distance.
"""
import math
from typing import Dict, Any, List, Optional, Tuple

from resource_adapter import PreviewResourceAdapter
from contracts import PreviewError, integer


VALID_BACKENDS = ('pgvector', 'standalone')
VALID_DISTANCE_METRICS = ('cosine', 'l2', 'ip')
MAX_DIMENSION = 8192


class VectorEntry:
    def __init__(self, vector_id: str, embedding: List[float],
                 payload: Dict[str, Any]):
        self.id = vector_id
        self.embedding = embedding
        self.payload = payload

    def to_dict(self) -> Dict[str, Any]:
        return {
            'id': self.id,
            'embedding': self.embedding,
            'payload': self.payload,
        }


class VectorCollection:
    def __init__(self, name: str, dimension: int, distance_metric: str):
        self.name = name
        self.dimension = dimension
        self.distance_metric = distance_metric
        self.vectors: Dict[str, VectorEntry] = {}

    def upsert(self, vector_id: str, embedding: List[float],
               payload: Optional[Dict[str, Any]] = None) -> str:
        if len(embedding) != self.dimension:
            raise PreviewError(
                'CONTRACT_INVALID',
                f'embedding_dimension_mismatch_expected_{self.dimension}_got_{len(embedding)}'
            )
        self.vectors[vector_id] = VectorEntry(vector_id, embedding, payload or {})
        return vector_id

    def delete(self, vector_id: str) -> bool:
        if vector_id in self.vectors:
            del self.vectors[vector_id]
            return True
        return False

    def similarity_search(self, query_embedding: List[float], top_k: int = 5,
                          filter_payload: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
        if len(query_embedding) != self.dimension:
            raise PreviewError(
                'CONTRACT_INVALID',
                f'query_dimension_mismatch_expected_{self.dimension}_got_{len(query_embedding)}'
            )
        scored: List[Tuple[float, VectorEntry]] = []
        for entry in self.vectors.values():
            if filter_payload:
                match = True
                for fk, fv in filter_payload.items():
                    if entry.payload.get(fk) != fv:
                        match = False
                        break
                if not match:
                    continue
            dist = self._compute_distance(query_embedding, entry.embedding)
            scored.append((dist, entry))

        # For cosine and ip, higher is better (similarity); for l2, lower is better
        if self.distance_metric == 'l2':
            scored.sort(key=lambda x: x[0])
        else:
            scored.sort(key=lambda x: -x[0])

        results = []
        for score, entry in scored[:top_k]:
            results.append({
                'id': entry.id,
                'score': score,
                'payload': entry.payload,
            })
        return results

    def _compute_distance(self, a: List[float], b: List[float]) -> float:
        if self.distance_metric == 'cosine':
            return self._cosine_similarity(a, b)
        elif self.distance_metric == 'l2':
            return self._euclidean_distance(a, b)
        elif self.distance_metric == 'ip':
            return self._inner_product(a, b)
        raise PreviewError('CONTRACT_INVALID', f'unknown_metric_{self.distance_metric}')

    @staticmethod
    def _cosine_similarity(a: List[float], b: List[float]) -> float:
        dot = sum(x * y for x, y in zip(a, b))
        norm_a = math.sqrt(sum(x * x for x in a))
        norm_b = math.sqrt(sum(x * x for x in b))
        if norm_a == 0.0 or norm_b == 0.0:
            return 0.0
        return dot / (norm_a * norm_b)

    @staticmethod
    def _euclidean_distance(a: List[float], b: List[float]) -> float:
        return math.sqrt(sum((x - y) ** 2 for x, y in zip(a, b)))

    @staticmethod
    def _inner_product(a: List[float], b: List[float]) -> float:
        return sum(x * y for x, y in zip(a, b))


class VectorResourceAdapter(PreviewResourceAdapter):
    @property
    def kind(self) -> str:
        return 'vector'

    def __init__(self):
        self.state = 'STOPPED'
        self.host = '127.0.0.1'
        self.port = 6333
        self.backend = 'standalone'
        self.pgvector_enabled = False
        self.collections: Dict[str, VectorCollection] = {}

    def validate_config(self, config: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(config, dict):
            raise PreviewError('CONTRACT_INVALID')
        backend = config.get('backend', 'standalone')
        if backend not in VALID_BACKENDS:
            raise PreviewError('CONTRACT_INVALID')
        dimension = config.get('dimension', 384)
        integer(dimension, 1, MAX_DIMENSION)
        distance_metric = config.get('distance_metric', 'cosine')
        if distance_metric not in VALID_DISTANCE_METRICS:
            raise PreviewError('CONTRACT_INVALID')
        port = config.get('port', 6333)
        integer(port, 1024, 65535)
        collections = config.get('collections', [])
        if not isinstance(collections, list):
            raise PreviewError('CONTRACT_INVALID')
        valid_collections = []
        for c in collections:
            if isinstance(c, str):
                valid_collections.append({
                    'name': c,
                    'dimension': dimension,
                    'distance_metric': distance_metric,
                })
            elif isinstance(c, dict) and 'name' in c:
                valid_collections.append({
                    'name': str(c['name']),
                    'dimension': int(c.get('dimension', dimension)),
                    'distance_metric': str(c.get('distance_metric', distance_metric)),
                })
            else:
                raise PreviewError('CONTRACT_INVALID')
        return {
            'backend': backend,
            'dimension': dimension,
            'distance_metric': distance_metric,
            'port': port,
            'collections': valid_collections,
        }

    def provision(self, context: Dict[str, Any]) -> Dict[str, Any]:
        cfg = self.validate_config(context.get('config', {}))
        self.backend = cfg['backend']
        self.pgvector_enabled = (cfg['backend'] == 'pgvector')
        self.port = cfg['port']
        self.collections.clear()

        for c in cfg['collections']:
            self.create_collection(c['name'], c['dimension'], c['distance_metric'])

        self.state = 'RUNNING'
        return {
            'status': 'PROVISIONED',
            'kind': self.kind,
            'backend': self.backend,
            'pgvector_enabled': self.pgvector_enabled,
            'port': self.port,
            'collections': list(self.collections.keys()),
        }

    def create_collection(self, name: str, dimension: int = 384,
                          distance_metric: str = 'cosine') -> None:
        if name not in self.collections:
            self.collections[name] = VectorCollection(name, dimension, distance_metric)

    def upsert_vectors(self, collection_name: str, vectors: List[Dict[str, Any]]) -> List[str]:
        if self.state != 'RUNNING':
            raise PreviewError('WORKER_FAILED', 'vector_not_running')
        if collection_name not in self.collections:
            raise PreviewError('WORKER_FAILED', f'collection_{collection_name}_not_found')
        col = self.collections[collection_name]
        ids = []
        for v in vectors:
            vid = str(v.get('id', ''))
            embedding = v.get('embedding', [])
            payload = v.get('payload', {})
            if not vid:
                raise PreviewError('WORKER_FAILED', 'vector_missing_id')
            ids.append(col.upsert(vid, embedding, payload))
        return ids

    def similarity_search(self, collection_name: str, query_embedding: List[float],
                          top_k: int = 5,
                          filter_payload: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
        if self.state != 'RUNNING':
            raise PreviewError('WORKER_FAILED', 'vector_not_running')
        if collection_name not in self.collections:
            raise PreviewError('WORKER_FAILED', f'collection_{collection_name}_not_found')
        return self.collections[collection_name].similarity_search(
            query_embedding, top_k, filter_payload
        )

    def health_check(self, context: Dict[str, Any]) -> bool:
        return self.state == 'RUNNING'

    def connection_environment(self, context: Dict[str, Any]) -> Dict[str, str]:
        if self.state != 'RUNNING':
            raise PreviewError('DATABASE_START_FAILED', 'vector_not_running')
        env = {
            'VECTOR_STORE_URL': f'http://{self.host}:{self.port}',
            'VECTOR_STORE_HOST': self.host,
            'VECTOR_STORE_PORT': str(self.port),
        }
        if self.pgvector_enabled:
            env['PGVECTOR_ENABLED'] = 'true'
        return env

    def metrics_status(self, context: Dict[str, Any]) -> Dict[str, Any]:
        total_vectors = sum(len(c.vectors) for c in self.collections.values())
        cols_info = {}
        for name, col in self.collections.items():
            cols_info[name] = {
                'dimension': col.dimension,
                'distance_metric': col.distance_metric,
                'vectors_count': len(col.vectors),
            }
        return {
            'kind': self.kind,
            'state': self.state,
            'backend': self.backend,
            'collections_count': len(self.collections),
            'total_vectors': total_vectors,
            'collections': cols_info,
        }

    def reset(self, context: Dict[str, Any]) -> bool:
        if self.state != 'RUNNING':
            return False
        for col in self.collections.values():
            col.vectors.clear()
        return True

    def stop(self, context: Dict[str, Any]) -> bool:
        self.state = 'STOPPED'
        return True

    def destroy(self, context: Dict[str, Any]) -> bool:
        self.state = 'DESTROYED'
        self.collections.clear()
        return True
