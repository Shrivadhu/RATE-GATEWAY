// gateway/slidingWindowLimiter.js
//
// Second rate-limiting algorithm, same atomicity guarantee as the token
// bucket (single Redis Lua script), different admission behavior -- see
// slidingWindow.lua for the tradeoff writeup. Interface deliberately
// mirrors TokenBucketLimiter so the gateway can select either at startup
// via RATE_LIMIT_ALGORITHM without touching the request-handling code path.

const fs = require('fs');
const path = require('path');

const LUA_SCRIPT = fs.readFileSync(path.join(__dirname, 'slidingWindow.lua'), 'utf8');

class SlidingWindowLimiter {
  /**
   * @param {import('ioredis').Redis} redis
   * @param {{maxRequests: number, windowMs: number}} opts
   */
  constructor(redis, opts) {
    this.redis = redis;
    this.maxRequests = opts.maxRequests;
    this.windowMs = opts.windowMs;
    this._sha = null;
  }

  async _loadScript() {
    if (this._sha) return this._sha;
    this._sha = await this.redis.script('LOAD', LUA_SCRIPT);
    return this._sha;
  }

  /**
   * @param {string} clientId
   * @param {{maxRequests?: number, windowMs?: number}} [override] - per-call
   *   override for tiered limits, same pattern as TokenBucketLimiter.take().
   */
  async take(clientId, override = {}) {
    const maxRequests = override.maxRequests ?? this.maxRequests;
    const windowMs = override.windowMs ?? this.windowMs;

    const sha = await this._loadScript();
    const key = `ratelimit:sw:{${clientId}}`;
    const now = Date.now();

    let result;
    try {
      result = await this.redis.evalsha(sha, 1, key, maxRequests, windowMs, now);
    } catch (err) {
      if (String(err.message).includes('NOSCRIPT')) {
        this._sha = null;
        const sha2 = await this._loadScript();
        result = await this.redis.evalsha(sha2, 1, key, maxRequests, windowMs, now);
      } else {
        throw err;
      }
    }

    const [allowed, countInWindow, retryAfterMs] = result;
    return {
      allowed: allowed === 1,
      countInWindow: Number(countInWindow),
      retryAfterMs: Number(retryAfterMs),
    };
  }
}

module.exports = { SlidingWindowLimiter };
