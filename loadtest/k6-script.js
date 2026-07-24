// loadtest/k6-script.js
//
// Run with: k6 run loadtest/k6-script.js
// Or with a custom target: k6 run -e TARGET=http://localhost:3000 loadtest/k6-script.js
//
// This ramps concurrent virtual users up in stages to find the point where
// the gateway either (a) throttles correctly (429s appear, no 502/503/timeouts)
// or (b) actually falls over (error rate spikes, latency blows up). Both are
// useful data. The numbers to pull out of the k6 summary at the end:
//   - http_reqs rate (req/sec) during the sustained plateau stage
//   - http_req_duration p(99)
//   - http_req_failed rate (should be ~0% for gateway-level failures; 429s
//     are NOT counted as failures here, they're the rate limiter doing its job)
//
// To test failover mid-run: while this is running, in another terminal:
//   curl -X POST http://localhost:4001/shutdown
// then watch the gateway's /metrics and this script's real-time output for
// the error blip (or lack of one).

import http from 'k6/http';
import { check, Rate } from 'k6';
import { Trend } from 'k6/metrics';

const TARGET = __ENV.TARGET || 'http://localhost:3000';

const rateLimited = new Rate('rate_limited_responses');
const upstreamErrors = new Rate('upstream_errors');
const proxyLatency = new Trend('proxy_latency_ms');

export const options = {
  scenarios: {
    ramp: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '15s', target: 20 },   // warm up
        { duration: '30s', target: 100 },  // moderate load
        { duration: '30s', target: 300 },  // push it
        { duration: '30s', target: 600 },  // find the breaking point
        { duration: '20s', target: 0 },    // cool down
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    // These are intentionally loose since the whole point of the test is to
    // FIND where reality diverges from the target, not to pass/fail blindly.
    http_req_duration: ['p(99)<2000'],
  },
};

export default function () {
  // Spread clients across a pool of simulated API keys so we're testing the
  // gateway's ability to enforce PER-CLIENT limits at scale, not just one
  // client's bucket. Adjust pool size to control how much traffic is
  // legitimately rate-limited vs how much represents genuinely distinct load.
  const clientId = `loadtest-client-${__VU % 50}`;

  const res = http.get(`${TARGET}/api/work`, {
    headers: { 'x-api-key': clientId },
    tags: { name: 'gateway_proxy' },
  });

  rateLimited.add(res.status === 429);
  upstreamErrors.add(res.status === 502 || res.status === 503);

  if (res.status === 200) {
    try {
      const body = JSON.parse(res.body);
      if (body._gateway && body._gateway.elapsedMs) {
        proxyLatency.add(body._gateway.elapsedMs);
      }
    } catch (e) {
      // ignore parse errors on non-200 bodies
    }
  }

  check(res, {
    'status is 200 or 429 (not a crash)': (r) => [200, 429].includes(r.status),
  });
}
