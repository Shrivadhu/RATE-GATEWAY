// loadtest/chaos-failover-test.js
//
// Standalone script that produces the exact "recovery time after killing a
// backend mid-test" number. It:
//   1. Confirms baseline: all backends healthy, gateway serving 200s.
//   2. Starts firing continuous requests through the gateway.
//   3. Kills one backend (via its /shutdown endpoint, simulating a crash --
//      swap this for `docker kill <container>` if running under Compose).
//   4. Measures: how many requests failed (if any) during the transition,
//      and how long until the gateway's health check marks it down and
//      stops routing to it.
//   5. Brings the backend back and measures how long until it's back in
//      rotation.
//
// Usage: node chaos-failover-test.js [gatewayUrl] [killUrl]
//   node chaos-failover-test.js http://localhost:3000 http://localhost:4001

const gatewayUrl = process.argv[2] || 'http://localhost:3000';
const killUrl = process.argv[3] || 'http://localhost:4001';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fireRequest() {
  const start = Date.now();
  try {
    const res = await fetch(`${gatewayUrl}/api/work`, { headers: { 'x-api-key': 'chaos-test' } });
    const elapsed = Date.now() - start;
    return { ok: res.status === 200, status: res.status, elapsed };
  } catch (err) {
    return { ok: false, status: 'ERR', elapsed: Date.now() - start, error: err.message };
  }
}

async function continuousTraffic(durationMs, intervalMs, results) {
  const end = Date.now() + durationMs;
  while (Date.now() < end) {
    const r = await fireRequest();
    results.push({ t: Date.now(), ...r });
    await sleep(intervalMs);
  }
}

async function main() {
  console.log(`Gateway: ${gatewayUrl}`);
  console.log(`Target to kill: ${killUrl}\n`);

  const health0 = await fetch(`${gatewayUrl}/gateway/health`).then((r) => r.json());
  console.log('Baseline health:', JSON.stringify(health0.backends));

  const results = [];
  const trafficPromise = continuousTraffic(10000, 50, results); // 10s of traffic, 20 req/sec

  await sleep(2000); // let 2s of clean traffic establish baseline

  console.log(`\n[t+2s] Killing backend at ${killUrl} ...`);
  const killStart = Date.now();
  await fetch(`${killUrl}/shutdown`, { method: 'POST' }).catch(() => {});

  // Poll gateway health in parallel with traffic to find detection time
  let detectedAt = null;
  const pollInterval = setInterval(async () => {
    if (detectedAt) return;
    const h = await fetch(`${gatewayUrl}/gateway/health`).then((r) => r.json()).catch(() => null);
    if (!h) return;
    const target = h.backends.find((b) => killUrl.includes(new URL(b.url).port));
    if (target && !target.healthy && !detectedAt) {
      detectedAt = Date.now();
    }
  }, 50);

  await trafficPromise;
  clearInterval(pollInterval);

  const failuresDuringWindow = results.filter((r) => !r.ok);
  const detectionMs = detectedAt ? detectedAt - killStart : null;

  console.log('\n=== Results ===');
  console.log(`Total requests fired during 10s window: ${results.length}`);
  console.log(`Failed requests (non-200): ${failuresDuringWindow.length}`);
  if (failuresDuringWindow.length > 0) {
    console.log('Failed request details:', failuresDuringWindow.slice(0, 10));
  }
  console.log(`Detection + failover time: ${detectionMs !== null ? detectionMs + 'ms' : 'not detected in window'}`);

  const p99 = (() => {
    const sorted = results.map((r) => r.elapsed).sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * 0.99)];
  })();
  console.log(`p99 request latency during chaos window: ${p99}ms`);

  console.log('\nRecovering backend...');
  await fetch(`${killUrl}/recover`, { method: 'POST' }).catch(() => {});
  await sleep(1500);
  const healthAfter = await fetch(`${gatewayUrl}/gateway/health`).then((r) => r.json());
  console.log('Health after recovery:', JSON.stringify(healthAfter.backends));

  // Write machine-readable result for generate-report.js to pick up.
  const fs = require('fs');
  const path = require('path');
  fs.writeFileSync(
    path.join(__dirname, 'chaos-result.json'),
    JSON.stringify(
      { totalRequests: results.length, failedRequests: failuresDuringWindow.length, detectionMs, p99 },
      null,
      2
    )
  );
  console.log('\nResult written to chaos-result.json (used by generate-report.js)');
}

main().catch((err) => {
  console.error('chaos test failed:', err);
  process.exit(1);
});
