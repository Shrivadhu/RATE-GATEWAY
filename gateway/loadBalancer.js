// gateway/loadBalancer.js
//
// Round-robin load balancer across backend replicas with active health
// checking. Unhealthy backends are pulled out of rotation automatically and
// re-added once they pass a health check again. This is what produces the
// "recovery time after killing a backend mid-test" number: it's the gap
// between the backend going down and the health checker noticing + routing
// around it.

const http = require('http');

class LoadBalancer {
  /**
   * @param {string[]} backends - list of base URLs, e.g. ['http://localhost:4001', ...]
   * @param {{healthCheckIntervalMs?: number, healthCheckTimeoutMs?: number}} opts
   */
  constructor(backends, opts = {}) {
    this.backends = backends.map((url) => ({
      url,
      healthy: true, // optimistic start; first health check will correct this
      consecutiveFailures: 0,
      lastCheckedAt: null,
      lastStatusChangeAt: Date.now(),
    }));
    this.cursor = 0;
    this.healthCheckIntervalMs = opts.healthCheckIntervalMs || 1000;
    this.healthCheckTimeoutMs = opts.healthCheckTimeoutMs || 500;
    this.failureThreshold = opts.failureThreshold || 2; // consecutive fails before marking down
    this._timer = null;
  }

  start() {
    this._checkAll();
    this._timer = setInterval(() => this._checkAll(), this.healthCheckIntervalMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
  }

  async _checkAll() {
    await Promise.all(this.backends.map((b) => this._checkOne(b)));
  }

  _checkOne(backend) {
    return new Promise((resolve) => {
      const req = http.get(
        `${backend.url}/health`,
        { timeout: this.healthCheckTimeoutMs },
        (res) => {
          res.resume(); // drain
          this._recordResult(backend, res.statusCode === 200);
          resolve();
        }
      );
      req.on('timeout', () => {
        req.destroy();
        this._recordResult(backend, false);
        resolve();
      });
      req.on('error', () => {
        this._recordResult(backend, false);
        resolve();
      });
    });
  }

  _recordResult(backend, ok) {
    backend.lastCheckedAt = Date.now();
    if (ok) {
      backend.consecutiveFailures = 0;
      if (!backend.healthy) {
        backend.healthy = true;
        backend.lastStatusChangeAt = Date.now();
        console.log(`[lb] ${backend.url} back to healthy`);
      }
    } else {
      backend.consecutiveFailures++;
      if (backend.healthy && backend.consecutiveFailures >= this.failureThreshold) {
        backend.healthy = false;
        backend.lastStatusChangeAt = Date.now();
        console.log(`[lb] ${backend.url} marked unhealthy after ${backend.consecutiveFailures} failed checks`);
      }
    }
  }

  /** Returns the next healthy backend (round robin), or null if none are up. */
  next() {
    const healthyBackends = this.backends.filter((b) => b.healthy);
    if (healthyBackends.length === 0) return null;
    this.cursor = (this.cursor + 1) % healthyBackends.length;
    return healthyBackends[this.cursor];
  }

  status() {
    return this.backends.map((b) => ({
      url: b.url,
      healthy: b.healthy,
      consecutiveFailures: b.consecutiveFailures,
    }));
  }
}

module.exports = { LoadBalancer };
