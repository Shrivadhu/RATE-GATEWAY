# Redis High Availability

**Status: implemented and tested.** `gateway/redisClient.js` supports two
modes (`REDIS_MODE=single` or `REDIS_MODE=sentinel`), and
`gateway/test/sentinelFailover.test.js` is an automated test that stands up
a real primary + 2 replicas + 3 Sentinels, points a gateway at it, kills the
primary with `SIGKILL` mid-traffic, and asserts the gateway's Redis client
reconnects to the newly-promoted primary **without a gateway restart**, with
failures bounded to the actual failover window.

Earlier versions of this project had this as a design doc only. Worth being
explicit about that distinction: everything below was actually run and
measured, not assumed from reading the ioredis docs.

## What was actually verified

Run `node gateway/test/sentinelFailover.test.js` (or `./run-demo.sh`, which
includes it). In one measured run: **56 requests fired through the gateway
across an 8-second window that included killing the primary; 1 failed.**
The failed request landed in the gap between the primary dying and Sentinel
promoting a replica + ioredis reconnecting — bounded, expected, and correct
given the fail-closed design (see below), not a bug.

```
gateway proxies successfully before any failover: PASS
gateway survives killing the Redis primary: reconnects automatically, failures are bounded: PASS
  total requests: 56, failed: 1, new master: 127.0.0.1:6502
```

## How to run it yourself

```bash
cd gateway
node test/sentinelFailover.test.js
```

Requires `redis-server` on PATH (the test spawns its own primary, 2
replicas, and 3 Sentinels as child processes, all on dedicated ports, and
tears them all down when it finishes — no Docker or manual setup needed).

To run a gateway against Sentinel manually instead of through the test:

```bash
# terminal 1: primary + replicas
redis-server --port 6400 &
redis-server --port 6401 --replicaof 127.0.0.1 6400 &
redis-server --port 6402 --replicaof 127.0.0.1 6400 &

# terminal 2: 3 sentinels (see gateway/test/sentinelFailover.test.js for
# how the .conf files are generated, or write your own with
# `sentinel monitor mymaster 127.0.0.1 6400 2`)

# terminal 3: gateway in sentinel mode
REDIS_MODE=sentinel \
SENTINEL_HOSTS=127.0.0.1:26400,127.0.0.1:26401,127.0.0.1:26402 \
SENTINEL_NAME=mymaster \
node gateway/server.js
```

`docker-compose.ha.yml` has an equivalent Docker Compose topology, for
running this the same way you'd actually deploy it rather than as
directly-spawned processes.

## The fail-closed tradeoff, still true, now measured instead of assumed

If Redis is unreachable — whether a single instance is down, or (in
Sentinel mode) a failover is in progress and no primary is currently
reachable — the gateway rejects requests with 503 rather than silently
admitting everything. `gateway/server.js`'s rate-limit check explicitly
catches the Redis error and fails closed, documented inline.

That's what produced the 1 failed request out of 56 above: during the
roughly 1-2 second gap between the primary dying and Sentinel promoting a
replica, the gateway correctly rejected the in-flight request rather than
either hanging or silently letting it through unrate-limited. Fail-open
would have shown 0 failures during that same test — which would look
better in a table but means a Redis outage silently disables the rate
limiter exactly when backends are least protected. Failing closed is the
right tradeoff for a rate limiter specifically; it would be the wrong
tradeoff for, say, a read path that should degrade gracefully.

## An operational lesson found by accident, worth keeping

While re-validating this project, the local Redis instance hit a real
`MISCONF` error: its RDB snapshot directory became unwritable (a sandbox
disk/permissions issue unrelated to this project's code), and Redis's
default `stop-writes-on-bgsave-error yes` made it refuse **all** write
commands as a result -- including the token bucket's `HMSET`. Combined with
this gateway's deliberate fail-closed design, that turned an unrelated disk
hiccup into every request getting rejected with 503.

The gateway did exactly what it was designed to do -- fail closed rather
than silently admit unlimited traffic -- so this wasn't a bug in the
rate-limiting logic. But it surfaced a real configuration gap: token bucket
and sliding window state is ephemeral rate-limit bookkeeping, not data
worth protecting with RDB snapshots. A restart just means every client's
bucket starts full again, which is a perfectly fine failure mode. Leaving
RDB persistence on (Redis's default) means an unrelated disk problem can
take the whole rate limiter down.

Fixed by disabling RDB persistence for this Redis instance
(`--save "" --appendonly no`, in both `docker-compose.yml` and
`run-demo.sh`) rather than by loosening `stop-writes-on-bgsave-error` --
disabling snapshotting for genuinely ephemeral data removes the failure
mode entirely instead of just papering over it.

## What's still a reference-only, not-fully-verified piece

- **Redis Cluster** (sharding) is not implemented or discussed as a serious
  option — this workload's key space is small enough that Sentinel's
  primary/replica model is the right fit, not Cluster's sharding. Flagging
  that Cluster was deliberately not pursued, not overlooked.
- **`docker-compose.ha.yml`** is a reference topology for the same Sentinel
  setup, using containers instead of directly-spawned processes. The
  container topology itself has not been run through the same
  kill-the-primary test as the process-based version in
  `sentinelFailover.test.js` — the underlying mechanism (ioredis Sentinel
  mode, Sentinel's own failover logic) is identical either way, but "the
  exact docker-compose.ha.yml file in this repo has been failover-tested"
  is a claim I'm not making.
- **Sentinel's own failure modes** (e.g., a network partition that splits
  Sentinels from each other, not just from the primary) are not tested.
  What's tested is the common case: the primary process dies.
