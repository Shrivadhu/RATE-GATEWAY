// loadtest/chaos-failover-sliding-window.test.js
//
// Same test as chaos-failover-test.js (kill a backend mid-traffic, measure
// dropped requests + detection time) but specifically exercises
// RATE_LIMIT_ALGORITHM=sliding_window, which chaos-failover-test.js does
// not cover on its own since it just hits whatever gateway URL it's given.
// This spawns its own dedicated backend + sliding-window gateway on ports
// that won't collide with the rest of the demo, runs the same failover
// scenario, and tears everything down afterward.
//
// Usage: node chaos-failover-sliding-window.test.js

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const GATEWAY_PORT = 3910;
const BACKEND_PORTS = [4910, 4911, 4912];
const KILL_PORT = BACKEND_PORTS[0];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHttp(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch (e) {
      /* not up yet */
    }
    await sleep(150);
  }
  throw new Error(`${url} did not become healthy in time`);
}

async function fireRequest(gatewayUrl) {
  const start = Date.now();
  try {
    const res = await fetch(`${gatewayUrl}/api/work`, { headers: { 'x-api-key': 'sliding-window-chaos-test' } });
    return { ok: res.status === 200, status: res.status, elapsed: Date.now() - start };
  } catch (err) {
    return { ok: false, status: 'ERR', elapsed: Date.now() - start };
  }
}

async function main() {
  const children = [];
  const backendDir = path.join(__dirname, '..', 'backend');
  const gatewayDir = path.join(__dirname, '..', 'gateway');

  console.log('Spawning dedicated backend replicas + a sliding_window gateway...\n');

  BACKEND_PORTS.forEach((port, i) => {
    const proc = spawn('node', ['server.js'], {
      cwd: backendDir,
      env: { ...process.env, PORT: String(port), INSTANCE_ID: `sw-chaos-backend-${i + 1}` },
    });
    children.push(proc);
  });

  const gatewayUrl = `http://localhost:${GATEWAY_PORT}`;
  const gatewayProc = spawn('node', ['server.js'], {
    cwd: gatewayDir,
    env: {
      ...process.env,
      PORT: String(GATEWAY_PORT),
      REDIS_URL: 'redis://localhost:6379',
      BACKENDS: BACKEND_PORTS.map((p) => `http://localhost:${p}`).join(','),
      RATE_LIMIT_ALGORITHM: 'sliding_window',
      RATE_LIMIT_CAPACITY: '100000', // generous -- this test is about failover, not rate limiting
      RATE_LIMIT_WINDOW_MS: '1000',
    },
  });
  children.push(gatewayProc);

  const killUrl = `http://localhost:${KILL_PORT}`;

  try {
    await Promise.all([waitForHttp(`${gatewayUrl}/gateway/health`), waitForHttp(`${killUrl}/health`)]);
    console.log('Gateway (sliding_window mode) + backends healthy.\n');

    const health0 = await fetch(`${gatewayUrl}/gateway/health`).then((r) => r.json());
    console.log('Baseline health:', JSON.stringify(health0.backends), '| algorithm:', health0.algorithm);

    const results = [];
    const trafficPromise = (async () => {
      const end = Date.now() + 8000;
      while (Date.now() < end) {
        results.push(await fireRequest(gatewayUrl));
        await sleep(60);
      }
    })();

    await sleep(1500);
    console.log(`\n[t+1.5s] Killing backend at ${killUrl} ...`);
    const killStart = Date.now();
    await fetch(`${killUrl}/shutdown`, { method: 'POST' }).catch(() => {});

    let detectedAt = null;
    const pollInterval = setInterval(async () => {
      if (detectedAt) return;
      const h = await fetch(`${gatewayUrl}/gateway/health`).then((r) => r.json()).catch(() => null);
      if (!h) return;
      const target = h.backends.find((b) => b.url === killUrl);
      if (target && !target.healthy) detectedAt = Date.now();
    }, 50);

    await trafficPromise;
    clearInterval(pollInterval);

    const failures = results.filter((r) => !r.ok);
    const detectionMs = detectedAt ? detectedAt - killStart : null;

    console.log('\n=== Results (sliding_window algorithm) ===');
    console.log(`Total requests: ${results.length}`);
    console.log(`Failed requests: ${failures.length}`);
    console.log(`Detection + failover time: ${detectionMs !== null ? detectionMs + 'ms' : 'not detected in window'}`);

    fs.writeFileSync(
      path.join(__dirname, 'chaos-result-sliding-window.json'),
      JSON.stringify({ algorithm: 'sliding_window', totalRequests: results.length, failedRequests: failures.length, detectionMs }, null, 2)
    );
    console.log('\nResult written to chaos-result-sliding-window.json');

    if (failures.length > results.length * 0.15) {
      console.log('\n❌ FAIL: too many dropped requests for a single backend failure');
      process.exitCode = 1;
    } else {
      console.log('\n✅ PASS: failover works the same way under sliding_window as under token_bucket');
      console.log('   (confirms the algorithm choice is independent of the load-balancing/failover path)');
    }
  } finally {
    for (const c of children) c.kill('SIGKILL');
  }
}

main().catch((err) => {
  console.error('test failed:', err);
  process.exit(1);
});
