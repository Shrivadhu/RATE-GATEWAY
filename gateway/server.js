// gateway/server.js
//
// The gateway itself. Sits in front of N backend replicas.
//   1. Identify the client (by API key header, falling back to IP) and its
//      tier (server-decided, from the API key -- never trust a client claim).
//   2. Ask Redis (via the token bucket Lua script) whether this client has
//      a token available. Reject with 429 + Retry-After if not.
//   3. Pick a healthy backend via the load balancer.
//   4. Proxy the request. On failure (network error OR upstream 5xx), retry
//      against a different healthy backend (bounded retries) -- this is what
//      gives clean failover instead of a spike of errors when a replica dies.
//   5. Track metrics in-process, periodically snapshot them to Redis so a
//      restart doesn't lose history, and expose them at /metrics,
//      /metrics/prometheus, and /dashboard (live view).
//
// Env vars:
//   PORT                       - gateway port (default 3000)
//   REDIS_MODE                 - "single" (default) or "sentinel"
//   REDIS_URL                  - used when REDIS_MODE=single (default redis://localhost:6379)
//   SENTINEL_HOSTS, SENTINEL_NAME - used when REDIS_MODE=sentinel (see redisClient.js)
//   BACKENDS                   - comma-separated backend URLs
//   RATE_LIMIT_CAPACITY        - default tier bucket size / burst allowance (default 20)
//   RATE_LIMIT_REFILL_PER_SEC  - default tier sustained requests/sec per client (default 10)
//   MAX_PROXY_RETRIES          - default 2
//   UPSTREAM_TIMEOUT_MS        - default 3000

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { TokenBucketLimiter } = require('./rateLimiter');
const { SlidingWindowLimiter } = require('./slidingWindowLimiter');
const { LoadBalancer } = require('./loadBalancer');
const { buildRedisClient } = require('./redisClient');
const createLogger = require('./logger');

const logger = createLogger('gateway');

const DASHBOARD_HTML = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8');
const TIER_CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'tiers.json'), 'utf8'));

const PORT = process.env.PORT || 3000;
const BACKENDS = (process.env.BACKENDS || 'http://localhost:4001,http://localhost:4002,http://localhost:4003')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const RATE_LIMIT_CAPACITY = Number(process.env.RATE_LIMIT_CAPACITY || 20);
const RATE_LIMIT_REFILL_PER_SEC = Number(process.env.RATE_LIMIT_REFILL_PER_SEC || 10);
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 5000);
const ALGORITHM = process.env.RATE_LIMIT_ALGORITHM || 'token_bucket'; // 'token_bucket' | 'sliding_window'
const MAX_PROXY_RETRIES = Number(process.env.MAX_PROXY_RETRIES || 2);
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 3000);
const METRICS_KEY = 'gateway:metrics:snapshot';
const METRICS_SNAPSHOT_INTERVAL_MS = 2000;

// The env-configured RATE_LIMIT_CAPACITY/RATE_LIMIT_REFILL_PER_SEC (or, for
// sliding window, RATE_LIMIT_CAPACITY-as-maxRequests/RATE_LIMIT_WINDOW_MS)
// remain the single source of truth for the default tier -- tiers.json's
// entry for the default tier is a fallback/documentation. Named tiers
// (pro/enterprise) come from tiers.json on top, with fields for both
// algorithms so switching RATE_LIMIT_ALGORITHM doesn't require reconfiguring
// tiers.json.
TIER_CONFIG.tiers[TIER_CONFIG.defaultTier] = {
  capacity: RATE_LIMIT_CAPACITY,
  refillRatePerSec: RATE_LIMIT_REFILL_PER_SEC,
  maxRequests: RATE_LIMIT_CAPACITY,
  windowMs: RATE_LIMIT_WINDOW_MS,
};

const redis = buildRedisClient(logger);
const limiter =
  ALGORITHM === 'sliding_window'
    ? new SlidingWindowLimiter(redis, { maxRequests: RATE_LIMIT_CAPACITY, windowMs: RATE_LIMIT_WINDOW_MS })
    : new TokenBucketLimiter(redis, { capacity: RATE_LIMIT_CAPACITY, refillRatePerSec: RATE_LIMIT_REFILL_PER_SEC });
const lb = new LoadBalancer(BACKENDS, { healthCheckIntervalMs: 500, failureThreshold: 2 });
lb.start();

// In-process counters for zero-latency increments on the hot path, with a
// periodic snapshot to Redis so a gateway restart doesn't lose history --
// a full "increment Redis on every request" approach would add a network
// round trip to every request just for bookkeeping, which isn't worth it
// for counters that only need to survive at ~2-second granularity.
const metrics = {
  totalRequests: 0,
  allowed: 0,
  rateLimited: 0,
  upstreamErrors: 0,
  proxied: 0,
  latenciesMs: [], // rolling window for percentile calc (not persisted -- see README)
};
const MAX_LATENCY_SAMPLES = 5000;

async function restoreMetricsFromRedis() {
  try {
    const snapshot = await redis.get(METRICS_KEY);
    if (snapshot) {
      const parsed = JSON.parse(snapshot);
      metrics.totalRequests = parsed.totalRequests || 0;
      metrics.allowed = parsed.allowed || 0;
      metrics.rateLimited = parsed.rateLimited || 0;
      metrics.upstreamErrors = parsed.upstreamErrors || 0;
      metrics.proxied = parsed.proxied || 0;
      logger.info('restored metrics counters from redis snapshot', { totalRequests: metrics.totalRequests });
    }
  } catch (err) {
    logger.warn('could not restore metrics snapshot (starting from zero)', { error: err.message });
  }
}

const snapshotTimer = setInterval(() => {
  redis
    .set(
      METRICS_KEY,
      JSON.stringify({
        totalRequests: metrics.totalRequests,
        allowed: metrics.allowed,
        rateLimited: metrics.rateLimited,
        upstreamErrors: metrics.upstreamErrors,
        proxied: metrics.proxied,
      })
    )
    .catch((err) => logger.warn('metrics snapshot failed', { error: err.message }));
}, METRICS_SNAPSHOT_INTERVAL_MS);
snapshotTimer.unref?.();

function recordLatency(ms) {
  metrics.latenciesMs.push(ms);
  if (metrics.latenciesMs.length > MAX_LATENCY_SAMPLES) {
    metrics.latenciesMs.shift();
  }
}

function percentile(arr, p) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

const app = express();
app.use(express.json());

// Correlation ID: accept an inbound X-Request-Id (so a client or an
// upstream proxy can supply one for end-to-end tracing) or generate one.
// Every structured log line for this request includes it, and it's
// forwarded to the backend and returned to the client -- the minimum
// viable version of "you can trace one request through the whole system,"
// short of standing up a full OpenTelemetry collector.
app.use((req, res, next) => {
  req.requestId = req.header('x-request-id') || crypto.randomUUID();
  res.set('X-Request-Id', req.requestId);
  next();
});

function clientIdFor(req) {
  return req.header('x-api-key') || req.ip || 'anonymous';
}

function tierFor(req) {
  const apiKey = req.header('x-api-key');
  const tierName = (apiKey && TIER_CONFIG.apiKeyTiers[apiKey]) || TIER_CONFIG.defaultTier;
  return { name: tierName, ...TIER_CONFIG.tiers[tierName] };
}

app.get('/gateway/health', (req, res) => {
  res.json({ status: 'ok', backends: lb.status(), redisMode: process.env.REDIS_MODE || 'single', algorithm: ALGORITHM });
});

app.get('/metrics', (req, res) => {
  res.json({
    totalRequests: metrics.totalRequests,
    allowed: metrics.allowed,
    rateLimited: metrics.rateLimited,
    upstreamErrors: metrics.upstreamErrors,
    proxied: metrics.proxied,
    p50LatencyMs: percentile(metrics.latenciesMs, 50),
    p95LatencyMs: percentile(metrics.latenciesMs, 95),
    p99LatencyMs: percentile(metrics.latenciesMs, 99),
    maxLatencyMs: metrics.latenciesMs.length ? Math.max(...metrics.latenciesMs) : 0,
    sampleCount: metrics.latenciesMs.length,
    backends: lb.status(),
  });
});

app.get('/metrics/prometheus', (req, res) => {
  const lines = [
    '# HELP gateway_requests_total Total requests received by the gateway',
    '# TYPE gateway_requests_total counter',
    `gateway_requests_total ${metrics.totalRequests}`,
    '# HELP gateway_requests_allowed_total Requests admitted by the rate limiter',
    '# TYPE gateway_requests_allowed_total counter',
    `gateway_requests_allowed_total ${metrics.allowed}`,
    '# HELP gateway_requests_rate_limited_total Requests rejected with 429',
    '# TYPE gateway_requests_rate_limited_total counter',
    `gateway_requests_rate_limited_total ${metrics.rateLimited}`,
    '# HELP gateway_upstream_errors_total Requests that failed after all proxy retries',
    '# TYPE gateway_upstream_errors_total counter',
    `gateway_upstream_errors_total ${metrics.upstreamErrors}`,
    '# HELP gateway_proxied_total Requests successfully proxied to a backend',
    '# TYPE gateway_proxied_total counter',
    `gateway_proxied_total ${metrics.proxied}`,
    '# HELP gateway_latency_ms Proxy latency in milliseconds (percentiles from rolling window)',
    '# TYPE gateway_latency_ms summary',
    `gateway_latency_ms{quantile="0.5"} ${percentile(metrics.latenciesMs, 50)}`,
    `gateway_latency_ms{quantile="0.95"} ${percentile(metrics.latenciesMs, 95)}`,
    `gateway_latency_ms{quantile="0.99"} ${percentile(metrics.latenciesMs, 99)}`,
    '# HELP gateway_backend_healthy Whether a backend is currently healthy (1) or not (0)',
    '# TYPE gateway_backend_healthy gauge',
    ...lb.status().map((b) => `gateway_backend_healthy{backend="${b.url}"} ${b.healthy ? 1 : 0}`),
  ];
  res.set('Content-Type', 'text/plain; version=0.0.4');
  res.send(lines.join('\n') + '\n');
});

app.get('/dashboard', (req, res) => {
  res.set('Content-Type', 'text/html');
  res.send(DASHBOARD_HTML);
});

app.post('/metrics/reset', async (req, res) => {
  metrics.totalRequests = 0;
  metrics.allowed = 0;
  metrics.rateLimited = 0;
  metrics.upstreamErrors = 0;
  metrics.proxied = 0;
  metrics.latenciesMs = [];
  await redis.del(METRICS_KEY).catch(() => {});
  res.json({ status: 'reset' });
});

// Catch-all proxy route. Everything under /api/* is rate limited and
// forwarded to a backend replica.
app.all('/api/*', async (req, res) => {
  const start = process.hrtime.bigint();
  metrics.totalRequests++;

  const clientId = clientIdFor(req);
  const tier = tierFor(req);
  let limitResult;
  try {
    limitResult =
      ALGORITHM === 'sliding_window'
        ? await limiter.take(clientId, { maxRequests: tier.maxRequests, windowMs: tier.windowMs })
        : await limiter.take(clientId, 1, { capacity: tier.capacity, refillRatePerSec: tier.refillRatePerSec });
  } catch (err) {
    // Redis is down: fail open or closed is a real design decision.
    // We fail CLOSED (reject) here because an unbounded fail-open under a
    // Redis outage would let a stress test silently defeat the rate
    // limiter -- documented further in docs/HA-DESIGN.md.
    logger.error('redis error during rate limit check', { requestId: req.requestId, error: err.message });
    return res.status(503).json({ error: 'rate limiter unavailable', requestId: req.requestId });
  }

  if (!limitResult.allowed) {
    metrics.rateLimited++;
    res.set('Retry-After', Math.ceil(limitResult.retryAfterMs / 1000).toString());
    res.set('X-RateLimit-Remaining', Math.floor(limitResult.tokensRemaining).toString());
    res.set('X-RateLimit-Tier', tier.name);
    return res.status(429).json({
      error: 'rate limit exceeded',
      tier: tier.name,
      retryAfterMs: limitResult.retryAfterMs,
      requestId: req.requestId,
    });
  }
  metrics.allowed++;
  res.set('X-RateLimit-Tier', tier.name);
  res.set('X-RateLimit-Remaining', Math.floor(limitResult.tokensRemaining).toString());

  const upstreamPath = req.originalUrl.replace(/^\/api/, '') || '/work';
  let lastErr = null;

  for (let attempt = 0; attempt <= MAX_PROXY_RETRIES; attempt++) {
    const backend = lb.next();
    if (!backend) {
      metrics.upstreamErrors++;
      logger.error('no healthy backends available', { requestId: req.requestId });
      return res.status(503).json({ error: 'no healthy backends available', requestId: req.requestId });
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
      const upstreamRes = await fetch(`${backend.url}${upstreamPath}`, {
        method: req.method,
        headers: { 'content-type': 'application/json', 'x-request-id': req.requestId },
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body || {}),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      // A dying backend often answers fast with a 5xx (e.g. mid-shutdown)
      // before the health checker's next poll catches it as unhealthy.
      // Treat that the same as a connection failure: retry on a different
      // backend instead of passing the 5xx straight through to the client.
      if (upstreamRes.status >= 500 && attempt < MAX_PROXY_RETRIES) {
        logger.warn('upstream returned 5xx, retrying on a different backend', {
          requestId: req.requestId,
          backend: backend.url,
          attempt,
          status: upstreamRes.status,
        });
        continue;
      }

      const body = await upstreamRes.json().catch(() => ({}));
      const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
      recordLatency(elapsedMs);
      metrics.proxied++;

      return res.status(upstreamRes.status).json({
        ...body,
        _gateway: { routedTo: backend.url, attempt, elapsedMs: Math.round(elapsedMs), requestId: req.requestId },
      });
    } catch (err) {
      lastErr = err;
      logger.warn('proxy attempt failed', { requestId: req.requestId, backend: backend.url, attempt, error: err.message });
      // loop retries against next healthy backend
    }
  }

  metrics.upstreamErrors++;
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  recordLatency(elapsedMs);
  logger.error('all upstream attempts failed', { requestId: req.requestId, error: lastErr?.message });
  res.status(502).json({ error: 'all upstream attempts failed', detail: lastErr?.message, requestId: req.requestId });
});

restoreMetricsFromRedis().finally(() => {
  app.listen(PORT, () => {
    logger.info('gateway listening', {
      port: PORT,
      backends: BACKENDS,
      algorithm: ALGORITHM,
      redisMode: process.env.REDIS_MODE || 'single',
      defaultTierCapacity: RATE_LIMIT_CAPACITY,
      defaultTierRefillPerSec: RATE_LIMIT_REFILL_PER_SEC,
    });
  });
});

process.on('SIGTERM', () => {
  lb.stop();
  clearInterval(snapshotTimer);
  redis.disconnect();
  process.exit(0);
});
