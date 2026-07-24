// gateway/test/loadBalancer.test.js
//
// Tests LoadBalancer against real, tiny HTTP servers spun up in-process --
// not mocks -- so the actual network health-check code path (timeouts,
// connection refused, status codes) is exercised, not just the decision
// logic around a stubbed response.
//
// Run: node test/loadBalancer.test.js

const assert = require('assert');
const http = require('http');
const { LoadBalancer } = require('../loadBalancer');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${err.message}`);
    failed++;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Spins up a tiny HTTP server whose /health response is controllable at runtime. */
function makeTestServer(port) {
  const state = { healthy: true };
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      if (state.healthy) {
        res.writeHead(200);
        res.end('ok');
      } else {
        res.writeHead(503);
        res.end('down');
      }
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  return new Promise((resolve) => {
    server.listen(port, () => resolve({ server, state, url: `http://localhost:${port}` }));
  });
}

async function main() {
  console.log('Load Balancer — test suite\n');

  const s1 = await makeTestServer(5901);
  const s2 = await makeTestServer(5902);
  const s3 = await makeTestServer(5903);

  await test('round-robins across all healthy backends', async () => {
    const lb = new LoadBalancer([s1.url, s2.url, s3.url], { healthCheckIntervalMs: 100000 }); // don't auto-check during this test
    // manually mark all healthy (constructor already optimistically does this)
    const picks = new Set();
    for (let i = 0; i < 6; i++) picks.add(lb.next().url);
    assert.strictEqual(picks.size, 3, 'should have cycled through all 3 backends');
  });

  await test('pulls an unhealthy backend out of rotation after failureThreshold consecutive failures', async () => {
    const lb = new LoadBalancer([s1.url, s2.url, s3.url], { healthCheckIntervalMs: 100, failureThreshold: 2 });
    s2.state.healthy = false;
    lb.start();
    await sleep(500); // allow a few health check cycles
    lb.stop();

    const status = lb.status();
    const s2Status = status.find((b) => b.url === s2.url);
    assert.strictEqual(s2Status.healthy, false, 's2 should be marked unhealthy');

    // next() should never return the unhealthy backend
    for (let i = 0; i < 10; i++) {
      assert.notStrictEqual(lb.next().url, s2.url, 'unhealthy backend should never be selected');
    }
    s2.state.healthy = true; // reset for next test
  });

  await test('brings a backend back into rotation once it recovers', async () => {
    const lb = new LoadBalancer([s1.url, s2.url, s3.url], { healthCheckIntervalMs: 100, failureThreshold: 2 });
    s3.state.healthy = false;
    lb.start();
    await sleep(400);
    let status = lb.status();
    assert.strictEqual(status.find((b) => b.url === s3.url).healthy, false, 's3 should be down');

    s3.state.healthy = true;
    await sleep(400);
    status = lb.status();
    assert.strictEqual(status.find((b) => b.url === s3.url).healthy, true, 's3 should have recovered');
    lb.stop();
  });

  await test('returns null when every backend is unhealthy', async () => {
    const lb = new LoadBalancer([s1.url], { healthCheckIntervalMs: 100, failureThreshold: 1 });
    s1.state.healthy = false;
    lb.start();
    await sleep(300);
    lb.stop();
    assert.strictEqual(lb.next(), null, 'should return null with zero healthy backends');
    s1.state.healthy = true; // reset
  });

  await test('handles a backend that is completely unreachable (connection refused), not just a 503', async () => {
    const deadUrl = 'http://localhost:5999'; // nothing listening here
    const lb = new LoadBalancer([s1.url, deadUrl], { healthCheckIntervalMs: 100, failureThreshold: 2, healthCheckTimeoutMs: 200 });
    lb.start();
    await sleep(500);
    lb.stop();
    const status = lb.status();
    assert.strictEqual(status.find((b) => b.url === deadUrl).healthy, false, 'unreachable backend should be marked unhealthy, not crash the checker');
    assert.strictEqual(status.find((b) => b.url === s1.url).healthy, true, 'the reachable backend should be unaffected');
  });

  s1.server.close();
  s2.server.close();
  s3.server.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('test suite crashed:', err);
  process.exit(1);
});
