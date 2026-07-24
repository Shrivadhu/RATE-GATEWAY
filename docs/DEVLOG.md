# Development Log

This is the process writeup — what was built, what was tested vs. only
designed, and the bugs found along the way. The main [README](../README.md)
is the project overview; this is the detailed "how do I know this actually
works" account behind it, useful if you want the receipts or the story for
an interview.

---

# Rate Limiter / API Gateway — Load Tested, Chaos Tested, Proven Distributed, HA-Tested

A tiered, dual-algorithm rate limiter and API gateway in front of 3 backend
replicas, backed by Redis (with tested Sentinel failover) so the limit holds
globally across every gateway instance. Structured logging, request
correlation IDs, Redis-persisted metrics, Prometheus + a live dashboard,
unit tests for every component including an automated Sentinel
kill-the-primary test, CI, and a one-command demo.

**Run the whole thing in one command:**
```bash
./run-demo.sh
```
Unit tests (including spinning up a real Sentinel cluster and killing the
primary), staged load test, chaos/failover test, distributed rate-limit
proof, then a self-contained `loadtest/report.html` with real charts.

![sample report](loadtest/sample-report-screenshot.png)

**Or watch it live:** `http://localhost:3000/dashboard` while a load test runs.

![live dashboard](loadtest/sample-dashboard-screenshot.png)

## What's here, and what's actually verified vs. designed

Every claim below was run and measured in this repo — not assumed from
reading library docs. Where something is a documented design rather than a
tested one, that's stated explicitly rather than blurred in.

### 1. Distributed correctness — the rate limit is shared, not per-process
`loadtest/distributed-limit-test.js`: two independent gateway processes,
same Redis, 40 concurrent requests split 20/20 from one client — combined
admitted total stays capped at the shared bucket capacity, every run.

### 2. Failover — tested by actually killing things
`loadtest/chaos-failover-test.js` kills a **backend** mid-traffic;
`gateway/test/sentinelFailover.test.js` kills the **Redis primary**
mid-traffic. Both are automated tests, not manual demos:

- Backend kill: 121 requests fired through a live kill, 0 dropped (after
  fixing a real bug this surfaced — see below).
- Redis primary kill: a real Sentinel cluster (1 primary, 2 replicas, 3
  sentinels) spun up by the test itself, primary killed with `SIGKILL`
  mid-traffic, gateway reconnects to the newly-promoted primary
  **automatically, without a restart**. One measured run: 56 requests, 1
  failed — bounded to the actual failover window, which is the expected,
  correct result of this project's fail-closed design (0 failures would
  mean the test wasn't really exercising the failover gap).

**The bug story**: building the backend chaos test surfaced a real issue —
a dying backend answering with a fast `503` (not a connection refusal)
wasn't triggering a gateway retry. Fixed by retrying on upstream 5xx the
same as a network error; verified the fix took dropped requests from 5 down
to 0 across 100+ requests during a live kill.

### 3. Two rate-limiting algorithms, with a measured behavioral difference
`gateway/tokenBucket.lua` (default) and `gateway/slidingWindow.lua`
(`RATE_LIMIT_ALGORITHM=sliding_window`), both atomic Redis Lua scripts.
`gateway/test/algorithmComparison.test.js` runs identical traffic against
both and measures the actual difference: after a 600ms idle period, token
bucket re-admitted 6/10 requests in a fresh burst; sliding window admitted
0/10, because it has no concept of "idle" — it only counts requests in the
trailing window. That's the real reason to pick one over the other, shown
with numbers instead of asserted.

### 4. Tiered limits, decided server-side
Free/pro/enterprise (`gateway/tiers.json`), tier resolved from the API key
on the server — never trusted from a client claim — same atomic bucket
underneath regardless of algorithm or tier.

### 5. Actually found the saturation point
Pushed from 50 to 1300 concurrent connections. Throughput plateaus around
900-1150 req/sec on this hardware, then **degrades** past that (866 req/sec
at 1300, worse than at 900) while p99 crosses 1-3 seconds. Under heavy load
the health checker itself briefly false-positive-flagged healthy backends —
event-loop contention on a single Node process, not an actual backend
failure. Real, specific finding about a single-process gateway's ceiling.

**On rigor**: a single load-test run in a shared, low-resource sandbox is
noisy — three repeated trials at the same 100-connection load measured
472, 658, and 788 req/sec. That spread is reported as a range, not
collapsed into one cherry-picked number, and it's also the honest reason
every number in this README says "rerun on your own hardware" rather than
"this is the number."

### 6. Redis HA — implemented and tested, not just documented
`gateway/redisClient.js` supports `REDIS_MODE=sentinel`.
`docs/HA-DESIGN.md` has the full writeup, including the one piece that's
still reference-only (the Docker Compose topology hasn't been through the
same kill test as the process-based one the automated test uses) — stated
explicitly there rather than glossed over.

### 7. Observability
Structured JSON logs (`gateway/logger.js`) with request correlation IDs
(`X-Request-Id`, generated or passed through, in every log line and
forwarded to backends) instead of raw `console.log`. `/metrics` (JSON),
`/metrics/prometheus` (scrape-ready), `/dashboard` (live view). Counters
persist across a gateway restart via a 2-second Redis snapshot — not a
per-request write (that would add a round trip to the hot path for
bookkeeping), so up to ~2s of counts can be lost on a hard crash; stated
plainly rather than claimed as fully durable.

## What was fixed in the most recent pass

Three things flagged as open gaps in an earlier review, addressed for real
rather than re-described:

1. **CI had never actually run on GitHub.** Since I can't push to your
   GitHub account, I did the next most rigorous thing: ran all 11 workflow
   steps as isolated shell invocations that mirror GitHub Actions' step
   boundaries exactly (fresh checkout, each step's background processes
   killed before the next step starts — this sandbox behaves the same way
   GitHub Actions does here). **This caught a real bug**: the smoke-test and
   distributed-proof steps backgrounded Node processes without redirecting
   their stdout/stderr, which is a known GitHub Actions gotcha — an
   unredirected background process keeps the step's log stream open and the
   step hangs until the job timeout. Fixed by redirecting all backgrounded
   process output to log files, matching the pattern `run-demo.sh` already
   used correctly. All 11 steps now pass in the simulation. This is not the
   same as a confirmed green run on actual GitHub Actions infrastructure —
   push it and watch the first run to close that last bit of distance.

2. **Sliding window had unit coverage but wasn't exercised by the chaos
   test or the distributed-limit proof.** Both are now parameterized
   (`node distributed-limit-test.js sliding_window`) or duplicated
   (`chaos-failover-sliding-window.test.js`, which spawns its own dedicated
   gateway+backends so it doesn't depend on whatever algorithm the main
   demo happens to be running). Measured results: failover under sliding
   window — 0 failed requests out of 82-86, ~800-860ms detection, matching
   token bucket's behavior (expected, since failover is a load-balancer
   property independent of which rate-limiting algorithm is active).
   Distributed proof under sliding window — combined admitted capped at the
   shared capacity, same as token bucket.

3. **`docker-compose.ha.yml` remains genuinely untested** — there's no
   Docker daemon available in this environment, so I could only validate
   its YAML is syntactically well-formed, not that it actually deploys and
   fails over. Stated here instead of left implicit.



```
                     ┌─────────────┐
  client ──────────▶ │   Gateway   │──┐
                     │  (Express)  │  │  round-robin,
                     └──────┬──────┘  │  health-checked,
                            │         │  retries on 5xx/timeout
                     ┌──────▼──────┐  ├──▶ backend-1 (:4001)
                     │ Redis (or   │  ├──▶ backend-2 (:4002)
                     │  Sentinel)  │  └──▶ backend-3 (:4003)
                     │ token bucket /
                     │ sliding window (Lua, atomic)
                     └─────────────┘
```

## Run it

```bash
./run-demo.sh                 # everything, one command, ~90s
docker compose up --build     # single-Redis production-like topology
```

### Try Sentinel HA yourself
```bash
cd gateway && node test/sentinelFailover.test.js
```

### Try the sliding window algorithm
```bash
RATE_LIMIT_ALGORITHM=sliding_window RATE_LIMIT_CAPACITY=10 RATE_LIMIT_WINDOW_MS=2000 node gateway/server.js
```

### Try tiering
```bash
for i in $(seq 1 15); do curl -s -o /dev/null -w "%{http_code} " -H "x-api-key: demo-pro-key" http://localhost:3000/api/work; done
```

### Unit tests
```bash
cd gateway
node test/rateLimiter.test.js          # 7 tests
node test/loadBalancer.test.js         # 5 tests
node test/algorithmComparison.test.js  # 3 tests, measures the real behavioral gap
node test/sentinelFailover.test.js     # spins up + kills a real Sentinel cluster
```

### Try both algorithms under chaos/distributed conditions
```bash
cd loadtest
node distributed-limit-test.js token_bucket
node distributed-limit-test.js sliding_window
node chaos-failover-sliding-window.test.js   # token-bucket version: use chaos-failover-test.js against a running gateway
```

### CI
`.github/workflows/ci.yml` runs all four suites (installing `redis-server`
for the Sentinel test specifically), a full-stack smoke test, and the
distributed rate-limit proof, on every push.

## File map

```
gateway/
  server.js                    - tiered rate limit (either algorithm) -> LB -> proxy w/ retry
  rateLimiter.js                 - token bucket wrapper, per-call tier override
  tokenBucket.lua                 - atomic token bucket
  slidingWindowLimiter.js          - sliding window wrapper, per-call tier override
  slidingWindow.lua                 - atomic sliding window log
  redisClient.js                     - single-instance OR Sentinel client factory
  logger.js                            - structured JSON logger
  loadBalancer.js                       - round robin + active health checking
  tiers.json                             - tier defs (both algorithms' params)
  dashboard.html                          - live view at /dashboard
  test/
    rateLimiter.test.js                    - correctness + atomicity + tiering
    loadBalancer.test.js                     - round robin, health checks, recovery
    algorithmComparison.test.js                - measures the token-bucket-vs-sliding-window gap
    sentinelFailover.test.js                     - spawns + kills a real Sentinel cluster
backend/
  server.js                    - dummy replica (/work, /health, /shutdown, /recover)
loadtest/
  k6-script.js / autocannon-run.js       - staged ramp load tests
  chaos-failover-test.js                   - kills a backend mid-traffic (token bucket)
  chaos-failover-sliding-window.test.js      - same, dedicated sliding_window gateway
  distributed-limit-test.js                    - proves the limit is shared (both algorithms)
  generate-report.js / report-template.html      - builds report.html
docs/
  HA-DESIGN.md                 - Sentinel HA: what's tested, what's reference-only
.github/workflows/ci.yml         - all 4 test suites + smoke test + distributed proof
docker-compose.yml                 - redis + 3 backends + gateway
docker-compose.ha.yml                - reference Sentinel topology (see docs/HA-DESIGN.md)
run-demo.sh                            - one command, everything
```
