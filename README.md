# Rate Limiter / API Gateway

[![CI](https://github.com/USERNAME/rate-limiter-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/USERNAME/rate-limiter-gateway/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](package.json)

A distributed, tiered, dual-algorithm rate limiter and API gateway, built to
be **load tested, chaos tested, and verified — not just described**. Every
claim below has a script that proves it.

> Replace `USERNAME` in the badge URL above with your GitHub username/org
> after pushing, so the CI badge points at your own repo.

<p align="center">
  <img src="loadtest/sample-report-screenshot.png" width="600" alt="Load test report" />
</p>

## Table of contents

- [What this is](#what-this-is)
- [Why it's more than a rate limiter](#why-its-more-than-a-rate-limiter)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Testing](#testing)
- [Benchmarks](#benchmarks)
- [Live dashboard](#live-dashboard)
- [Project structure](#project-structure)
- [Known limitations](#known-limitations)
- [License](#license)

## What this is

A gateway that sits in front of N backend replicas and enforces per-client
rate limits using a **token bucket** or **sliding window log** algorithm
(your choice), backed by Redis so the limit holds globally across every
gateway instance — not per-process. It includes:

- Round-robin load balancing with active health checks and automatic
  failover (retries on both network errors and upstream 5xx)
- Server-decided rate limit tiers (free / pro / enterprise) resolved from
  the API key, never trusted from the client
- Redis Sentinel support for HA, with an automated test that kills a real
  primary mid-traffic and confirms recovery
- Structured JSON logging with request correlation IDs
- Prometheus metrics, a JSON metrics API, and a live-updating dashboard
- A full load-testing and chaos-testing toolkit that generates a
  self-contained HTML report with real charts

## Why it's more than a rate limiter

Most rate-limiter projects stop at "it returns 429 sometimes." Four things
here go further, each backed by an automated script rather than a claim:

**The limit is provably shared across gateway instances, not per-process.**
`loadtest/distributed-limit-test.js` spins up two independent gateway
processes on one Redis, fires 40 concurrent requests split 20/20 across
them from the same client, and confirms the combined total admitted stays
capped at the shared bucket capacity — the actual reason to use Redis
instead of an in-memory `Map`.

**Failover is tested by actually killing things, at both layers.**
`loadtest/chaos-failover-test.js` kills a **backend** mid-traffic;
`gateway/test/sentinelFailover.test.js` spins up a real Redis primary + 2
replicas + 3 Sentinels and kills the **primary** mid-traffic. Both measure
real numbers: dropped requests, detection time, recovery time.

**Two algorithms, with a measured behavioral difference.** Token bucket
(default) and sliding window log are both atomic Redis Lua scripts.
`gateway/test/algorithmComparison.test.js` runs identical traffic against
both and measures the real gap: after a 600ms idle period, token bucket
re-admits 6/10 requests in a fresh burst; sliding window admits 0/10,
because it has no concept of "idle."

**The saturation point was actually found**, not assumed. Load was pushed
from 50 to 1300 concurrent connections; throughput plateaus and then
*degrades* past a certain point while p99 latency crosses into the
multi-second range — see [Benchmarks](#benchmarks) for the methodology and
honest caveats about the numbers.

## Architecture

```
                     ┌─────────────┐
  client ──────────▶ │   Gateway   │──┐
                     │  (Express)  │  │  round-robin,
                     └──────┬──────┘  │  health-checked,
                            │         │  retries on 5xx/timeout
                     ┌──────▼──────┐  ├──▶ backend-1
                     │ Redis (or   │  ├──▶ backend-2
                     │  Sentinel)  │  └──▶ backend-3
                     │ token bucket /
                     │ sliding window (Lua, atomic)
                     └─────────────┘
```

Rate limiting happens as a single Redis Lua script per algorithm
(`gateway/tokenBucket.lua`, `gateway/slidingWindow.lua`) — atomic
read-refill-decide-write, so there's no race between concurrent requests
for one client, or between multiple gateway processes sharing the same
Redis.

If Redis is unreachable — a single instance down, or a Sentinel failover in
progress — the gateway **fails closed** (rejects with 503) rather than
silently disabling the rate limiter. That trade-off is deliberate and
documented in [`docs/HA-DESIGN.md`](docs/HA-DESIGN.md).

## Quick start

```bash
git clone <this-repo>
cd rate-limiter-gateway
./run-demo.sh
```

This single command: installs dependencies, runs all unit test suites
(including spinning up a real Sentinel cluster and killing the primary),
runs a staged load test, runs chaos/failover tests under both rate-limiting
algorithms, runs the distributed rate-limit proof, and generates
`loadtest/report.html` — open it in a browser for the full report with
charts.

### Docker Compose

```bash
docker compose up --build
```

Starts Redis, 3 backend replicas, and the gateway on a Docker network. The
gateway listens on `http://localhost:3000`.

### Manual / step by step

```bash
redis-server &

cd backend && npm install
INSTANCE_ID=backend-1 PORT=4001 node server.js &
INSTANCE_ID=backend-2 PORT=4002 node server.js &
INSTANCE_ID=backend-3 PORT=4003 node server.js &

cd ../gateway && npm install
node server.js
```

### Try it

```bash
curl http://localhost:3000/gateway/health
curl -H "x-api-key: me" http://localhost:3000/api/work
curl http://localhost:3000/metrics

# tiered limits: free tier (unknown key) exhausts fast, pro tier doesn't
for i in $(seq 1 15); do curl -s -o /dev/null -w "%{http_code} " http://localhost:3000/api/work; done
for i in $(seq 1 15); do curl -s -o /dev/null -w "%{http_code} " -H "x-api-key: demo-pro-key" http://localhost:3000/api/work; done
```

## Configuration

All configuration is via environment variables on the gateway process.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Gateway listen port |
| `BACKENDS` | `http://localhost:4001,...:4002,...:4003` | Comma-separated backend URLs |
| `RATE_LIMIT_ALGORITHM` | `token_bucket` | `token_bucket` or `sliding_window` |
| `RATE_LIMIT_CAPACITY` | `20` | Default tier: bucket size (token bucket) or max requests (sliding window) |
| `RATE_LIMIT_REFILL_PER_SEC` | `10` | Default tier: token bucket refill rate |
| `RATE_LIMIT_WINDOW_MS` | `5000` | Default tier: sliding window size |
| `MAX_PROXY_RETRIES` | `2` | Retries against a different backend on failure |
| `UPSTREAM_TIMEOUT_MS` | `3000` | Per-attempt upstream timeout |
| `REDIS_MODE` | `single` | `single` or `sentinel` |
| `REDIS_URL` | `redis://localhost:6379` | Used when `REDIS_MODE=single` |
| `SENTINEL_HOSTS` | `127.0.0.1:26400,...` | Used when `REDIS_MODE=sentinel` |
| `SENTINEL_NAME` | `mymaster` | Sentinel master group name |

Named tiers (`pro`, `enterprise`) and their API key mappings live in
[`gateway/tiers.json`](gateway/tiers.json) — the default tier always
follows the env vars above, so existing deployments keep working unchanged
if you add named tiers on top.

## Testing

```bash
cd gateway
node test/rateLimiter.test.js          # 7 tests: correctness, atomicity, tiering
node test/loadBalancer.test.js         # 5 tests: round robin, health checks, recovery
node test/algorithmComparison.test.js  # 3 tests: measures the real algorithm behavior gap
node test/sentinelFailover.test.js     # spins up + kills a real Sentinel cluster
```

```bash
cd loadtest
node distributed-limit-test.js token_bucket     # or: sliding_window
node chaos-failover-test.js http://localhost:3000 http://localhost:4001
node chaos-failover-sliding-window.test.js      # dedicated sliding_window variant
```

CI (`.github/workflows/ci.yml`) runs all of the above on every push,
including installing `redis-server` specifically for the Sentinel test.

## Benchmarks

Run your own with:

```bash
cd loadtest
node autocannon-run.js --stages 5,20,50,100,300,600 --duration 6
```

or the k6 equivalent:

```bash
k6 run loadtest/k6-script.js
```

**Methodology note, stated up front:** load numbers are highly hardware
dependent. Three repeated trials at identical load on one test machine
measured 472, 658, and 788 req/sec — a real spread, not noise to be
averaged away. Report a range from your own repeated trials, not a single
run, and don't reuse numbers from someone else's machine (including any
numbers previously recorded from this repo's own development).

What generalizes across hardware is the *shape* of the curve: throughput
rises with concurrency, plateaus, and then degrades past a saturation
point while p99 latency climbs into the seconds — and under sustained
heavy load, a single-process gateway's health checker can itself start
false-positive-flagging healthy backends due to event-loop contention. Push
your own load until you observe that inflection point; that's the number
worth reporting, not a cherry-picked "requests/sec" figure from one run.

## Live dashboard

```
http://localhost:3000/dashboard
```

<p align="center">
  <img src="loadtest/sample-dashboard-screenshot.png" width="600" alt="Live dashboard" />
</p>

Polls `/metrics` every second — leave it open in a browser tab while a load
test runs to watch throughput, p99 latency, and backend health change live.
Prometheus-format metrics are also available at `/metrics/prometheus`.

## Project structure

```
gateway/
  server.js                    - request handling: rate limit -> load balance -> proxy
  rateLimiter.js                 - token bucket wrapper (per-call tier override)
  tokenBucket.lua                  - atomic token bucket (Lua)
  slidingWindowLimiter.js            - sliding window wrapper (per-call tier override)
  slidingWindow.lua                    - atomic sliding window log (Lua)
  redisClient.js                         - single-instance OR Sentinel client factory
  logger.js                                - structured JSON logger
  loadBalancer.js                            - round robin + active health checking
  tiers.json                                   - tier definitions + API key mapping
  dashboard.html                                 - live view served at /dashboard
  test/                                            - unit + integration test suites
backend/
  server.js                    - dummy backend replica (/work, /health, /shutdown, /recover)
loadtest/
  k6-script.js, autocannon-run.js        - staged load tests
  chaos-failover-test.js                   - kills a backend mid-traffic
  chaos-failover-sliding-window.test.js      - same, dedicated sliding_window gateway
  distributed-limit-test.js                    - proves the limit is shared (both algorithms)
  generate-report.js, report-template.html       - builds the HTML report
docs/
  HA-DESIGN.md                 - Sentinel HA: what's tested vs. reference-only
  DEVLOG.md                      - detailed process writeup, bugs found and fixed
.github/workflows/ci.yml         - full test matrix on every push
docker-compose.yml                 - Redis + 3 backends + gateway
docker-compose.ha.yml                - reference Sentinel topology (see docs/HA-DESIGN.md)
run-demo.sh                            - one command: everything
```

## Known limitations

Stated directly rather than left for someone else to find:

- **`docker-compose.ha.yml` is a reference config, not deploy-tested.**
  The Sentinel failover *mechanism* is tested (`gateway/test/sentinelFailover.test.js`
  spins up and kills a real cluster), but using directly-spawned processes,
  not this specific Compose file. See [`docs/HA-DESIGN.md`](docs/HA-DESIGN.md).
- **In-memory metrics with periodic Redis snapshotting**, not
  per-request-durable. A hard crash can lose up to ~2 seconds of counts.
- **No distributed tracing beyond request correlation IDs.** Every log line
  carries an `X-Request-Id`, but there's no OpenTelemetry collector or
  trace visualization.
- **Redis Cluster (sharding) isn't implemented or needed** at this
  project's scale — Sentinel's primary/replica model is the right fit for
  a key space this small. Flagged as deliberately out of scope, not missed.

## License

MIT — see [LICENSE](LICENSE).
