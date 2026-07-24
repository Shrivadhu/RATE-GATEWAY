// gateway/test/rateLimiter.test.js
//
// Tests the token bucket against a REAL Redis instance (not a mock) —
// the whole point of this component is atomicity under concurrency, and a
// mock can't catch a race condition that only exists in the real Lua/Redis
// interaction. Requires Redis running on localhost:6379.
//
// Run: node test/rateLimiter.test.js
// (No test framework dependency — assert + process exit code, so it's
//  trivial to wire into CI without extra install weight.)

const assert = require('assert');
const Redis = require('ioredis');
const { TokenBucketLimiter } = require('../rateLimiter');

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

async function main() {
  const redis = new Redis('redis://localhost:6379');
  // isolate test keys with a unique prefix wiped at the end
  const testPrefix = `test-${Date.now()}`;

  console.log('Token Bucket Rate Limiter — test suite\n');

  await test('allows requests up to capacity', async () => {
    const limiter = new TokenBucketLimiter(redis, { capacity: 5, refillRatePerSec: 1 });
    const client = `${testPrefix}-a`;
    for (let i = 0; i < 5; i++) {
      const r = await limiter.take(client, 1);
      assert.strictEqual(r.allowed, true, `request ${i + 1} should be allowed`);
    }
  });

  await test('rejects the request that exceeds capacity', async () => {
    const limiter = new TokenBucketLimiter(redis, { capacity: 3, refillRatePerSec: 0.001 });
    const client = `${testPrefix}-b`;
    for (let i = 0; i < 3; i++) await limiter.take(client, 1);
    const r = await limiter.take(client, 1);
    assert.strictEqual(r.allowed, false, 'the 4th request should be rejected');
    assert.ok(r.retryAfterMs > 0, 'should report a retry-after time');
  });

  await test('refills over time', async () => {
    const limiter = new TokenBucketLimiter(redis, { capacity: 2, refillRatePerSec: 10 }); // 1 token/100ms
    const client = `${testPrefix}-c`;
    await limiter.take(client, 1);
    await limiter.take(client, 1);
    let r = await limiter.take(client, 1);
    assert.strictEqual(r.allowed, false, 'bucket should be empty');

    await new Promise((res) => setTimeout(res, 150)); // wait > 1 refill interval
    r = await limiter.take(client, 1);
    assert.strictEqual(r.allowed, true, 'should have refilled at least one token after waiting');
  });

  await test('never exceeds capacity even after a long idle period', async () => {
    const limiter = new TokenBucketLimiter(redis, { capacity: 3, refillRatePerSec: 1000 });
    const client = `${testPrefix}-d`;
    await limiter.take(client, 1); // touch the bucket once to create it
    await new Promise((res) => setTimeout(res, 300)); // way more idle time than needed to "overfill"
    const r = await limiter.take(client, 1);
    // tokensRemaining is reported AFTER this take() consumed 1, so it should
    // be capacity - 1 at most, never capacity + accumulated-overflow
    assert.ok(
      r.tokensRemaining <= 3 - 1 + 0.01, // small float tolerance
      `expected tokensRemaining capped at capacity-1 (2), got ${r.tokensRemaining} — refill is not being clamped to capacity`
    );
  });

  await test('separate clients have independent buckets', async () => {
    const limiter = new TokenBucketLimiter(redis, { capacity: 2, refillRatePerSec: 0.001 });
    const clientA = `${testPrefix}-e-a`;
    const clientB = `${testPrefix}-e-b`;
    await limiter.take(clientA, 1);
    await limiter.take(clientA, 1);
    const rA = await limiter.take(clientA, 1);
    assert.strictEqual(rA.allowed, false, 'client A should be exhausted');

    const rB = await limiter.take(clientB, 1);
    assert.strictEqual(rB.allowed, true, "client B's bucket should be unaffected by client A");
  });

  await test('concurrent requests for the same client are handled atomically (no over-admit)', async () => {
    const limiter = new TokenBucketLimiter(redis, { capacity: 10, refillRatePerSec: 0.001 });
    const client = `${testPrefix}-f`;
    // fire 30 concurrent take() calls against a 10-token bucket
    const results = await Promise.all(Array.from({ length: 30 }, () => limiter.take(client, 1)));
    const allowedCount = results.filter((r) => r.allowed).length;
    assert.strictEqual(
      allowedCount,
      10,
      `expected exactly 10 requests admitted under concurrency, got ${allowedCount} — a race condition would over-admit`
    );
  });

  await test('per-call capacity/refill override enables tiered limits on one limiter instance', async () => {
    const limiter = new TokenBucketLimiter(redis, { capacity: 5, refillRatePerSec: 1 }); // default/free tier
    const freeClient = `${testPrefix}-g-free`;
    const proClient = `${testPrefix}-g-pro`;

    // free tier client uses the constructor defaults (capacity 5)
    for (let i = 0; i < 5; i++) await limiter.take(freeClient, 1);
    const freeExhausted = await limiter.take(freeClient, 1);
    assert.strictEqual(freeExhausted.allowed, false, 'free tier should be exhausted after 5');

    // pro tier client overrides to a much larger bucket on the SAME limiter instance
    let proAllowedCount = 0;
    for (let i = 0; i < 20; i++) {
      const r = await limiter.take(proClient, 1, { capacity: 50, refillRatePerSec: 0.001 });
      if (r.allowed) proAllowedCount++;
    }
    assert.strictEqual(proAllowedCount, 20, 'pro tier override should admit all 20 (well under its 50 capacity)');
  });

  // cleanup test keys
  const keys = await redis.keys(`ratelimit:{${testPrefix}*`);
  if (keys.length) await redis.del(...keys);
  redis.disconnect();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('test suite crashed:', err);
  process.exit(1);
});
