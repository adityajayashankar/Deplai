"""Local search engine preview resource adapter for Phase 8.

Implements search index management, document indexing with searchable and
filterable attributes, full-text querying, and attribute filtering.
"""
import time
from typing import Dict, Any, List, Optional, Set

from resource_adapter import PreviewResourceAdapter
from contracts import PreviewError, integer, identifier


class SearchDocument:
    def __init__(self, doc_id: str, fields: Dict[str, Any], indexed_at: float):
        self.id = doc_id
        self.fields = fields
        self.indexed_at = indexed_at

    def to_dict(self) -> Dict[str, Any]:
        return {'id': self.id, **self.fields, '_indexed_at': self.indexed_at}


class SearchIndex:
    def __init__(self, name: str, primary_key: str = 'id',
                 searchable_attributes: Optional[List[str]] = None,
                 filterable_attributes: Optional[List[str]] = None):
        self.name = name
        self.primary_key = primary_key
        self.searchable_attributes: List[str] = searchable_attributes or []
        self.filterable_attributes: List[str] = filterable_attributes or []
        self.documents: Dict[str, SearchDocument] = {}

    def add_document(self, doc: Dict[str, Any]) -> str:
        pk = str(doc.get(self.primary_key, ''))
        if not pk:
            raise PreviewError('WORKER_FAILED', 'document_missing_primary_key')
        self.documents[pk] = SearchDocument(pk, dict(doc), time.time())
        return pk

    def delete_document(self, doc_id: str) -> bool:
        if doc_id in self.documents:
            del self.documents[doc_id]
            return True
        return False

    def update_document(self, doc: Dict[str, Any]) -> str:
        pk = str(doc.get(self.primary_key, ''))
        if not pk or pk not in self.documents:
            raise PreviewError('WORKER_FAILED', 'document_not_found')
        existing = self.documents[pk].fields.copy()
        existing.update(doc)
        self.documents[pk] = SearchDocument(pk, existing, time.time())
        return pk

    def query(self, text: str = '', filters: Optional[Dict[str, Any]] = None,
              limit: int = 20) -> List[Dict[str, Any]]:
        results = []
        for doc in self.documents.values():
            if text:
                matched = False
                search_fields = self.searchable_attributes or list(doc.fields.keys())
                for field in search_fields:
                    val = doc.fields.get(field, '')
                    if isinstance(val, str) and text.lower() in val.lower():
                        matched = True
                        break
                if not matched:
                    continue

            if filters:
                filter_pass = True
                for fk, fv in filters.items():
                    doc_val = doc.fields.get(fk)
                    if isinstance(fv, list):
                        if doc_val not in fv:
                            filter_pass = False
                            break
                    else:
                        if doc_val != fv:
                            filter_pass = False
                            break
                if not filter_pass:
                    continue

            results.append(doc.to_dict())
            if len(results) >= limit:
                break
        return results


class SearchResourceAdapter(PreviewResourceAdapter):
    @property
    def kind(self) -> str:
        return 'search'

    def __init__(self):
        self.state = 'STOPPED'
        self.host = '127.0.0.1'
        self.port = 7700
        self.api_key = 'preview-search-key'
        self.indexes: Dict[str, SearchIndex] = {}

    def validate_config(self, config: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(config, dict):
            raise PreviewError('CONTRACT_INVALID')
        port = config.get('port', 7700)
        integer(port, 1024, 65535)
        indexes = config.get('indexes', [])
        if not isinstance(indexes, list):
            raise PreviewError('CONTRACT_INVALID')
        valid_indexes = []
        for idx in indexes:
            if not isinstance(idx, dict) or 'name' not in idx:
                raise PreviewError('CONTRACT_INVALID')
            valid_indexes.append({
                'name': str(idx['name']),
                'primary_key': str(idx.get('primary_key', 'id')),
                'searchable_attributes': list(idx.get('searchable_attributes', [])),
                'filterable_attributes': list(idx.get('filterable_attributes', [])),
            })
        return {
            'port': port,
            'indexes': valid_indexes,
        }

    def provision(self, context: Dict[str, Any]) -> Dict[str, Any]:
        cfg = self.validate_config(context.get('config', {}))
        self.port = cfg['port']
        self.indexes.clear()

        for idx_cfg in cfg['indexes']:
            self.create_index(
                idx_cfg['name'],
                idx_cfg.get('primary_key', 'id'),
                idx_cfg.get('searchable_attributes'),
                idx_cfg.get('filterable_attributes'),
            )

        self.state = 'RUNNING'
        return {
            'status': 'PROVISIONED',
            'kind': self.kind,
            'host': self.host,
            'port': self.port,
            'indexes': list(self.indexes.keys()),
        }

    def create_index(self, name: str, primary_key: str = 'id',
                     searchable_attributes: Optional[List[str]] = None,
                     filterable_attributes: Optional[List[str]] = None) -> None:
        if name not in self.indexes:
            self.indexes[name] = SearchIndex(
                name, primary_key, searchable_attributes, filterable_attributes
            )

    def add_documents(self, index_name: str,
                      documents: List[Dict[str, Any]]) -> List[str]:
        if self.state != 'RUNNING':
            raise PreviewError('WORKER_FAILED', 'search_not_running')
        if index_name not in self.indexes:
            raise PreviewError('WORKER_FAILED', f'index_{index_name}_not_found')
        idx = self.indexes[index_name]
        ids = []
        for doc in documents:
            ids.append(idx.add_document(doc))
        return ids

    def delete_document(self, index_name: str, doc_id: str) -> bool:
        if self.state != 'RUNNING':
            raise PreviewError('WORKER_FAILED', 'search_not_running')
        if index_name not in self.indexes:
            raise PreviewError('WORKER_FAILED', f'index_{index_name}_not_found')
        return self.indexes[index_name].delete_document(doc_id)

    def search(self, index_name: str, text: str = '',
               filters: Optional[Dict[str, Any]] = None,
               limit: int = 20) -> List[Dict[str, Any]]:
        if self.state != 'RUNNING':
            raise PreviewError('WORKER_FAILED', 'search_not_running')
        if index_name not in self.indexes:
            raise PreviewError('WORKER_FAILED', f'index_{index_name}_not_found')
        return self.indexes[index_name].query(text, filters, limit)

    def health_check(self, context: Dict[str, Any]) -> bool:
        return self.state == 'RUNNING'

    def connection_environment(self, context: Dict[str, Any]) -> Dict[str, str]:
        if self.state != 'RUNNING':
            raise PreviewError('DATABASE_START_FAILED', 'search_not_running')
        return {
            'SEARCH_URL': f'http://{self.host}:{self.port}',
            'SEARCH_HOST': self.host,
            'SEARCH_PORT': str(self.port),
            'SEARCH_API_KEY': self.api_key,
        }

    def metrics_status(self, context: Dict[str, Any]) -> Dict[str, Any]:
        total_docs = sum(len(idx.documents) for idx in self.indexes.values())
        return {
            'kind': self.kind,
            'state': self.state,
            'indexes_count': len(self.indexes),
            'documents_count': total_docs,
        }

    def reset(self, context: Dict[str, Any]) -> bool:
        if self.state != 'RUNNING':
            return False
        for idx in self.indexes.values():
            idx.documents.clear()
        return True

    def stop(self, context: Dict[str, Any]) -> bool:
        self.state = 'STOPPED'
        return True

    def destroy(self, context: Dict[str, Any]) -> bool:
        self.state = 'DESTROYED'
        self.indexes.clear()
        return True
