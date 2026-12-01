#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
IMAGE_NAME="meteor-wallet-claimer"
CONTAINER_NAME="meteor-wallet-claimer"

if [ "${1:-}" = "--build" ]; then
    echo "🔨 Building Docker image..."
    docker build -t "$IMAGE_NAME" .
fi

if [ -n "$(docker ps -aq -f "name=^${CONTAINER_NAME}$")" ]; then
    echo "🛑 Replacing the existing container..."
    docker stop -t 30 "$CONTAINER_NAME" >/dev/null || true
    docker rm "$CONTAINER_NAME" >/dev/null
fi

echo "🚀 Starting bot container..."
docker run -d \
  --name "$CONTAINER_NAME" \
  --restart always \
  --init \
  --pids-limit 2048 \
  --log-opt max-size=20m --log-opt max-file=3 \
  -v "$(pwd):/app" \
  "$IMAGE_NAME" >/dev/null

echo "✅ Bot started. Logs: docker logs -f $CONTAINER_NAME"
