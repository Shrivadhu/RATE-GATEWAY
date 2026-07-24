#!/usr/bin/env bash
# run-demo.sh
#
# One command, full proof. Starts Redis (if not running) + 3 backends +
# gateway, runs the load test, the chaos/failover test, and the distributed
# rate-limit proof, then generates report.html with real charts from this
# run. Kills everything cleanly on exit.
#
# Usage: ./run-demo.sh
# Requires: node, npm, redis-server on PATH.

set -e
cd "$(dirname "$0")"

PIDS=()
cleanup() {
  echo ""
  echo "Cleaning up background processes..."
  for pid in "${PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT

echo "== 1. Redis =="
if ! redis-cli ping >/dev/null 2>&1; then
  # --save "" disables RDB snapshotting: token bucket state is ephemeral
  # rate-limit bookkeeping, not data worth protecting across a restart, and
  # leaving snapshotting on with Redis's default stop-writes-on-bgsave-error
  # means a disk hiccup blocks ALL writes -- which, combined with this
  # gateway's deliberate fail-closed design, would take the rate limiter
  # down over an unrelated disk issue.
  redis-server --daemonize yes --save "" --appendonly no
  sleep 1
fi
echo "Redis OK"

echo ""
echo "== 2. Installing dependencies (first run only) =="
(cd backend && [ -d node_modules ] || npm install --silent)
(cd gateway && [ -d node_modules ] || npm install --silent)
(cd loadtest && [ -d node_modules ] || npm install --silent)

echo ""
echo "== 3. Unit tests =="
(cd gateway && node test/rateLimiter.test.js)
(cd gateway && node test/loadBalancer.test.js)
(cd gateway && node test/algorithmComparison.test.js)
echo ""
echo "== 3b. Redis Sentinel failover test (spawns its own primary/replica/sentinel cluster, ~15s) =="
(cd gateway && node test/sentinelFailover.test.js)

echo ""
echo "== 4. Starting backend replicas + gateway =="
INSTANCE_ID=backend-1 PORT=4001 node backend/server.js > /tmp/demo-b1.log 2>&1 &
PIDS+=($!)
INSTANCE_ID=backend-2 PORT=4002 node backend/server.js > /tmp/demo-b2.log 2>&1 &
PIDS+=($!)
INSTANCE_ID=backend-3 PORT=4003 node backend/server.js > /tmp/demo-b3.log 2>&1 &
PIDS+=($!)
PORT=3000 RATE_LIMIT_CAPACITY=5000 RATE_LIMIT_REFILL_PER_SEC=2000 node gateway/server.js > /tmp/demo-gw.log 2>&1 &
PIDS+=($!)
sleep 2
curl -sf http://localhost:3000/gateway/health > /dev/null && echo "Gateway + 3 backends healthy"

echo ""
echo "== 5. Load test (staged ramp: 5, 20, 50, 100 concurrent connections) =="
(cd loadtest && node autocannon-run.js --stages 5,20,50,100 --duration 6)

echo ""
echo "== 6. Chaos test: killing backend-1 mid-traffic, measuring failover (token bucket) =="
(cd loadtest && node chaos-failover-test.js http://localhost:3000 http://localhost:4001)

echo ""
echo "== 6b. Chaos test again under sliding_window (spawns its own dedicated gateway) =="
(cd loadtest && node chaos-failover-sliding-window.test.js)

echo ""
echo "== 7. Distributed rate-limit proof: token bucket =="
(cd loadtest && node distributed-limit-test.js token_bucket)

echo ""
echo "== 7b. Distributed rate-limit proof: sliding window =="
(cd loadtest && node distributed-limit-test.js sliding_window)

echo ""
echo "== 8. Generating report =="
(cd loadtest && node generate-report.js)

echo ""
echo "=================================================="
echo "Done. Open loadtest/report.html in a browser."
echo "=================================================="
