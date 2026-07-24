// gateway/redisClient.js
//
// Builds the ioredis client the gateway uses. Supports two modes:
//
//   REDIS_MODE=single (default) - connects to a single Redis at REDIS_URL.
//   REDIS_MODE=sentinel         - connects via Redis Sentinel for HA. Reads
//     SENTINEL_HOSTS (comma-separated host:port list) and SENTINEL_NAME
//     (the master group name configured in sentinel.conf). ioredis handles
//     discovering the current primary and reconnecting automatically if
//     Sentinel promotes a replica.
//
// This used to be a documented-but-unwired design (docs/HA-DESIGN.md). It's
// now real: see gateway/test/sentinelFailover.test.js for a test that
// actually starts a primary + 2 replicas + 3 sentinels, kills the primary
// mid-traffic, and confirms the gateway's Redis client keeps working
// through the failover without a restart.

const Redis = require('ioredis');

function buildRedisClient(logger) {
  const mode = process.env.REDIS_MODE || 'single';

  if (mode === 'sentinel') {
    const sentinelHosts = (process.env.SENTINEL_HOSTS || '127.0.0.1:26400,127.0.0.1:26401,127.0.0.1:26402')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((hp) => {
        const [host, port] = hp.split(':');
        return { host, port: Number(port) };
      });
    const name = process.env.SENTINEL_NAME || 'mymaster';

    logger.info('redis client starting in sentinel mode', { sentinels: sentinelHosts, name });

    const client = new Redis({
      sentinels: sentinelHosts,
      name,
      // ioredis keeps retrying indefinitely by default; cap the delay so a
      // failover that takes a couple seconds doesn't back off too slowly.
      sentinelRetryStrategy: (attempts) => Math.min(attempts * 100, 2000),
      retryStrategy: (attempts) => Math.min(attempts * 100, 2000),
    });

    client.on('error', (err) => logger.error('redis error', { error: err.message }));
    client.on('reconnecting', () => logger.warn('redis reconnecting (sentinel may be failing over)'));
    client.on('ready', () => logger.info('redis ready'));
    return client;
  }

  const url = process.env.REDIS_URL || 'redis://localhost:6379';
  logger.info('redis client starting in single-instance mode', { url });
  const client = new Redis(url);
  client.on('error', (err) => logger.error('redis error', { error: err.message }));
  return client;
}

module.exports = { buildRedisClient };
