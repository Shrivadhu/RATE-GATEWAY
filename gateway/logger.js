// gateway/logger.js
//
// Deliberately not pino/winston -- a real production service would use one
// of those for the transport/rotation/shipping story, but for a project
// this size, a dependency-free structured logger makes the point (every log
// line is a single JSON object: level, msg, timestamp, structured fields --
// not printf-style string concatenation) without adding a dependency whose
// configuration would itself need explaining.
//
// Usage:
//   const logger = require('./logger')('gateway');
//   logger.info('backend marked unhealthy', { backend: url, failures: 3 });
//   -> {"level":"info","service":"gateway","time":"...","msg":"backend marked unhealthy","backend":"...","failures":3}

function createLogger(service) {
  function log(level, msg, fields = {}) {
    const line = {
      level,
      service,
      time: new Date().toISOString(),
      msg,
      ...fields,
    };
    const out = level === 'error' ? process.stderr : process.stdout;
    out.write(JSON.stringify(line) + '\n');
  }

  return {
    info: (msg, fields) => log('info', msg, fields),
    warn: (msg, fields) => log('warn', msg, fields),
    error: (msg, fields) => log('error', msg, fields),
  };
}

module.exports = createLogger;
