"""Standardized PreviewResourceAdapter contract for Phase 7.

Every preview resource (Redis, MongoDB, S3, Postgres, etc.) implements this uniform
lifecycle interface. Resources are provisioned only when declared in runtime.yaml.
"""
from abc import ABC, abstractmethod
from typing import Dict, Any


class PreviewResourceAdapter(ABC):
    @property
    @abstractmethod
    def kind(self) -> str:
        """Unique kind identifier, e.g. 'redis', 'mongodb', 's3', 'postgres'."""
        pass

    @abstractmethod
    def validate_config(self, config: Dict[str, Any]) -> Dict[str, Any]:
        """Validate resource configuration dictionary against strict schemas."""
        pass

    @abstractmethod
    def provision(self, context: Dict[str, Any]) -> Dict[str, Any]:
        """Provision the resource inside the sandbox/container environment."""
        pass

    @abstractmethod
    def health_check(self, context: Dict[str, Any]) -> bool:
        """Verify the running health of the resource."""
        pass

    @abstractmethod
    def connection_environment(self, context: Dict[str, Any]) -> Dict[str, str]:
        """Expose connection variables only inside the authorized preview environment."""
        pass

    @abstractmethod
    def metrics_status(self, context: Dict[str, Any]) -> Dict[str, Any]:
        """Return current status, uptime, and observed resource metrics."""
        pass

    @abstractmethod
    def reset(self, context: Dict[str, Any]) -> bool:
        """Flush data / reset state between tests without rebuilding containers."""
        pass

    @abstractmethod
    def stop(self, context: Dict[str, Any]) -> bool:
        """Gracefully stop the resource."""
        pass

    @abstractmethod
    def destroy(self, context: Dict[str, Any]) -> bool:
        """Hard destroy the resource and clean up all temporary directories/volumes."""
        pass
