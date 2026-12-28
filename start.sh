#!/bin/sh
set -eu

# Start the private .NET worker first. It listens only on container loopback.
dotnet /app/worker/KyoshinPrivateWorker.dll &
WORKER_PID=$!

shutdown() {
  kill "$WORKER_PID" 2>/dev/null || true
}
trap shutdown INT TERM EXIT

# Give the worker a moment to initialize, then start the public Node API.
sleep 2
node /app/server.js &
NODE_PID=$!

wait "$NODE_PID"
