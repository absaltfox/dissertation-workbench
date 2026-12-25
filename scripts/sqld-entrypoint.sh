#!/bin/bash
# Fail-closed startup guard for self-hosted libsql-server (sqld).
# Refuses to start without JWT authentication configured or with unauthenticated
# gRPC replication enabled accidentally on Fly's org-wide private network.
set -Eeuo pipefail

if [[ -z "${SQLD_AUTH_JWT_KEY:-}" ]]; then
  if [[ -z "${SQLD_AUTH_JWT_KEY_FILE:-}" || ! -s "${SQLD_AUTH_JWT_KEY_FILE}" ]]; then
    echo "FATAL: SQLD_AUTH_JWT_KEY (or a non-empty SQLD_AUTH_JWT_KEY_FILE) must be set. Refusing to start sqld without authentication." >&2
    exit 1
  fi
fi

node_mode="${SQLD_NODE:-primary}"
if [[ "${node_mode}" != "standalone" && "${SQLD_ALLOW_REPLICATION:-0}" != "1" ]]; then
  echo "FATAL: SQLD_NODE='${node_mode}' exposes the unauthenticated gRPC replication port (:5001). Set SQLD_NODE=standalone (recommended for single-node Fly) or SQLD_ALLOW_REPLICATION=1 if you intentionally configure gRPC TLS replication." >&2
  exit 1
fi

exec /usr/local/bin/docker-wrapper.sh "$@"
