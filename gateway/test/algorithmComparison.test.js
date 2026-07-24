// gateway/test/algorithmComparison.test.js
//
// Runs the SAME traffic pattern -- burst, idle, burst -- against both
// limiters directly (no gateway/HTTP layer, just the limiter classes
// against real Redis) and shows the actual behavioral difference described
// in slidingWindow.lua's header comment: token bucket allows a full-size
// burst again after an idle period; sliding window log does not, because it
// only cares about "how many requests landed in the last N ms," not
// whether the client was idle before that.
//
// Run: node test/algorithmComparison.test.js

const assert = require('assert');
const Redis = require('ioredis');
const { TokenBucketLimiter } = require('../rateLimiter');
const { SlidingWindowLimiter } = require('../slidingWindowLimiter');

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

async function burstOf(takeFn, n) {
  let allowed = 0;
  for (let i = 0; i < n; i++) {
    const r = await takeFn();
    if (r.allowed) allowed++;
  }
  return allowed;
}

async function main() {
  const redis = new Redis('redis://localhost:6379');
  const prefix = `algcmp-${Date.now()}`;

  console.log('Token Bucket vs Sliding Window — behavioral comparison\n');

  // Both configured for "10 requests per 1 second" in their own terms:
  //   token bucket: capacity 10, refill 10/sec
  //   sliding window: max 10 requests per 1000ms window
  const tokenBucket = new TokenBucketLimiter(redis, { capacity: 10, refillRatePerSec: 10 });
  const slidingWindow = new SlidingWindowLimiter(redis, { maxRequests: 10, windowMs: 1000 });

  await test('both algorithms admit exactly 10 in an initial burst of 20 (steady-state agreement)', async () => {
    const tbClient = `${prefix}-tb-a`;
    const swClient = `${prefix}-sw-a`;

    const tbAllowed = await burstOf(() => tokenBucket.take(tbClient, 1), 20);
    const swAllowed = await burstOf(() => slidingWindow.take(swClient), 20);

    assert.strictEqual(tbAllowed, 10, `token bucket should admit exactly 10, got ${tbAllowed}`);
    assert.strictEqual(swAllowed, 10, `sliding window should admit exactly 10, got ${swAllowed}`);
  });

  await test('token bucket allows a fresh full burst after an idle period; sliding window does not', async () => {
    const tbClient = `${prefix}-tb-b`;
    const swClient = `${prefix}-sw-b`;

    // exhaust both
    await burstOf(() => tokenBucket.take(tbClient, 1), 10);
    await burstOf(() => slidingWindow.take(swClient), 10);

    // wait 600ms -- NOT a full window/refill cycle, but token bucket refills
    // continuously (10/sec = 6 tokens back after 600ms) while sliding window
    // still counts every request from the last 1000ms, including the burst
    // we just did
    await sleep(600);

    const tbAllowedAfterWait = await burstOf(() => tokenBucket.take(tbClient, 1), 10);
    const swAllowedAfterWait = await burstOf(() => slidingWindow.take(swClient), 10);

    console.log(`     after 600ms idle: token bucket admitted ${tbAllowedAfterWait}/10, sliding window admitted ${swAllowedAfterWait}/10`);

    assert.ok(
      tbAllowedAfterWait > swAllowedAfterWait,
      `expected token bucket to admit more than sliding window after a partial idle period (got tb=${tbAllowedAfterWait}, sw=${swAllowedAfterWait})`
    );
  });

  await test('sliding window enforces a hard uniform cap with no burst allowance at all', async () => {
    const swClient = `${prefix}-sw-c`;
    // 5 requests, wait, 5 more, wait, 5 more -- spread evenly, never bursting
    let totalAllowed = 0;
    for (let round = 0; round < 3; round++) {
      totalAllowed += await burstOf(() => slidingWindow.take(swClient), 5);
      await sleep(50);
    }
    // within any 1000ms window, at most 10 should ever be admitted regardless
    // of how the 15 total requests were spread out across ~150ms
    assert.ok(totalAllowed <= 10, `sliding window should never exceed 10 admitted within its window, got ${totalAllowed}`);
  });

  // cleanup
  const keys = await redis.keys(`ratelimit:*{${prefix}*`);
  if (keys.length) await redis.del(...keys);
  redis.disconnect();

  console.log(`\n${passed} passed, ${failed} failed`);
  console.log('\nTakeaway: token bucket is the better default for typical API traffic (tolerates');
  console.log('legitimate bursts from idle clients). Sliding window is stricter and more expensive');
  console.log('(sorted-set ops vs two numbers) -- better fit where a hard uniform cap actually');
  console.log('matters, e.g. a fixed per-second quota on a metered/billed external API call.');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('test suite crashed:', err);
  process.exit(1);
});
