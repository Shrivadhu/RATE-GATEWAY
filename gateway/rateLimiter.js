// gateway/rateLimiter.js
//
// Wraps the token-bucket Lua script. One Redis instance is shared by every
// gateway replica, so the rate limit is enforced globally across the whole
// fleet of gateways -- not per-process, which is the part that actually
// matters at scale (client shouldn't be able to get N x the limit by
// spreading requests across N gateway instances behind a load balancer).

const fs = require('fs');
const path = require('path');

const LUA_SCRIPT = fs.readFileSync(path.join(__dirname, 'tokenBucket.lua'), 'utf8');

class TokenBucketLimiter {
  /**
   * @param {import('ioredis').Redis} redis
   * @param {{capacity: number, refillRatePerSec: number}} opts
   */
  constructor(redis, opts) {
    this.redis = redis;
    this.capacity = opts.capacity;
    this.refillRatePerSec = opts.refillRatePerSec;
    this._sha = null;
  }

  async _loadScript() {
    if (this._sha) return this._sha;
    this._sha = await this.redis.script('LOAD', LUA_SCRIPT);
    return this._sha;
  }

  /**
   * @param {string} clientId - key to bucket on (IP, API key, user id, etc.)
   * @param {number} cost - tokens this request costs (default 1)
   * @param {{capacity?: number, refillRatePerSec?: number}} [override] - per-call
   *   override of the bucket's capacity/refill rate, used for tiered rate
   *   limiting (different clients get different limits using the same
   *   limiter instance and the same Redis-backed atomicity guarantees).
   */
  async take(clientId, cost = 1, override = {}) {
    const capacity = override.capacity ?? this.capacity;
    const refillRatePerSec = override.refillRatePerSec ?? this.refillRatePerSec;

    const sha = await this._loadScript();
    const key = `ratelimit:{${clientId}}`; // hash tag for redis cluster compatibility
    const now = Date.now();

    let result;
    try {
      result = await this.redis.evalsha(sha, 1, key, capacity, refillRatePerSec, now, cost);
    } catch (err) {
      // NOSCRIPT can happen after a Redis restart flushes the script cache
      if (String(err.message).includes('NOSCRIPT')) {
        this._sha = null;
        const sha2 = await this._loadScript();
        result = await this.redis.evalsha(sha2, 1, key, capacity, refillRatePerSec, now, cost);
      } else {
        throw err;
      }
    }

    const [allowed, tokensRemaining, retryAfterMs] = result;
    return {
      allowed: allowed === 1,
      tokensRemaining: parseFloat(tokensRemaining),
      retryAfterMs: Number(retryAfterMs),
    };
  }
}

module.exports = { TokenBucketLimiter };
