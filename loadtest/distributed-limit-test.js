// loadtest/distributed-limit-test.js
//
// THIS IS THE SCRIPT THAT JUSTIFIES USING REDIS AT ALL.
//
// A naive rate limiter keeps token counts in a JS variable in each gateway
// process. That works fine with one gateway instance. The moment you put a
// load balancer in front of TWO gateway instances (which is the whole
// reason you'd deploy more than one), a client can get 2x their limit for
// free by having their requests spread across both -- each process thinks
// it's seeing half the traffic and never fills its own bucket.
//
// This script starts two gateway processes pointed at the SAME Redis, fires
// a single client's requests split across both, and proves the combined
// total obeyed one shared limit -- not two.
//
// Usage: node distributed-limit-test.js [token_bucket|sliding_window]
// (spawns its own gateway instances on dedicated ports :3010 and :3011 --
//  deliberately NOT :3000/:3001, so this can run alongside the main demo
//  gateway without a port collision -- assumes backends are already running
//  on :4001-4003 and Redis on :6379)

const { spawn } = require('child_process');
const path = require('path');

const GATEWAY_DIR = path.join(__dirname, '..', 'gateway');
const ALGORITHM = process.argv[2] || 'token_bucket';
const CAPACITY = 20; // token bucket capacity, or sliding window maxRequests
const REFILL_PER_SEC = 5; // token bucket only: slow refill so a fast burst clearly exceeds it
const WINDOW_MS = 4000; // sliding window only: same order of magnitude as capacity/refill above (20 tokens / 5 per sec = 4s to refill)

function startGateway(port) {
  return spawn('node', ['server.js'], {
    cwd: GATEWAY_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      REDIS_URL: 'redis://localhost:6379',
      BACKENDS: 'http://localhost:4001,http://localhost:4002,http://localhost:4003',
      RATE_LIMIT_ALGORITHM: ALGORITHM,
      RATE_LIMIT_CAPACITY: String(CAPACITY),
      RATE_LIMIT_REFILL_PER_SEC: String(REFILL_PER_SEC),
      RATE_LIMIT_WINDOW_MS: String(WINDOW_MS),
    },
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://localhost:${port}/gateway/health`);
      if (res.ok) return true;
    } catch (e) {
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error(`gateway on :${port} did not become healthy in time`);
}

async function fireBurst(port, count, clientId) {
  const promises = [];
  for (let i = 0; i < count; i++) {
    promises.push(
      fetch(`http://localhost:${port}/api/work`, { headers: { 'x-api-key': clientId } })
        .then((r) => r.status)
        .catch(() => 'ERR')
    );
  }
  return Promise.all(promises);
}

async function main() {
  console.log(`Algorithm under test: ${ALGORITHM}`);
  console.log(`Starting 2 gateway instances (capacity=${CAPACITY}${ALGORITHM === 'sliding_window' ? `, window=${WINDOW_MS}ms` : `, refill=${REFILL_PER_SEC}/sec`}) sharing one Redis...\n`);
  const gw1 = startGateway(3010);
  const gw2 = startGateway(3011);

  gw1.stderr.on('data', (d) => process.stderr.write(`[gw1] ${d}`));
  gw2.stderr.on('data', (d) => process.stderr.write(`[gw2] ${d}`));

  try {
    await Promise.all([waitForHealth(3010), waitForHealth(3011)]);
    console.log('Both gateways healthy.\n');

    const clientId = 'distributed-test-client';

    console.log(`Firing 40 concurrent requests split 20/20 across gw1 (:3010) and gw2 (:3011),`);
    console.log(`same client, capacity=${CAPACITY} shared bucket...\n`);

    const [results1, results2] = await Promise.all([
      fireBurst(3010, 20, clientId),
      fireBurst(3011, 20, clientId),
    ]);

    const count = (arr, status) => arr.filter((s) => s === status).length;
    const allowed1 = count(results1, 200);
    const allowed2 = count(results2, 200);
    const limited1 = count(results1, 429);
    const limited2 = count(results2, 429);

    console.log(`gw1 (:3010): ${allowed1} allowed, ${limited1} rate-limited`);
    console.log(`gw2 (:3011): ${allowed2} allowed, ${limited2} rate-limited`);
    console.log(`\nCombined total allowed: ${allowed1 + allowed2} (bucket capacity was ${CAPACITY})`);

    const totalAllowed = allowed1 + allowed2;
    if (totalAllowed <= CAPACITY + 2) {
      // small tolerance for the tiny refill that happens during the concurrent burst
      console.log('\n✅ PASS: shared Redis state enforced ONE limit across both gateway instances.');
      console.log('   A per-process (in-memory) limiter would have allowed close to 40.');
    } else {
      console.log('\n❌ FAIL: combined allowed requests exceeded the shared bucket capacity.');
      process.exitCode = 1;
    }

    const fs = require('fs');
    fs.writeFileSync(
      path.join(__dirname, `distributed-result${ALGORITHM === 'sliding_window' ? '-sliding-window' : ''}.json`),
      JSON.stringify(
        { algorithm: ALGORITHM, capacity: CAPACITY, gw1Allowed: allowed1, gw1Limited: limited1, gw2Allowed: allowed2, gw2Limited: limited2, totalAllowed },
        null,
        2
      )
    );
    console.log(`Result written to distributed-result${ALGORITHM === 'sliding_window' ? '-sliding-window' : ''}.json`);
  } finally {
    gw1.kill();
    gw2.kill();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
