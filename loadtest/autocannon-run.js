// loadtest/autocannon-run.js
//
// Alternative to the k6 script for anyone who doesn't want to install a
// separate binary -- `npm install` in this folder gets you a working load
// test with just Node. Runs staged load (like the k6 ramp) and prints a
// summary table plus writes a JSON report you can turn into a graph.
//
// Usage:
//   npm install
//   node autocannon-run.js
//   node autocannon-run.js --url http://localhost:3000 --stages 10,50,150,300
//
// To test failover mid-run, in another terminal while this is running:
//   curl -X POST http://localhost:4001/shutdown

const autocannon = require('autocannon');
const fs = require('fs');

function parseArgs() {
  const args = process.argv.slice(2);
  const out = { url: 'http://localhost:3000/api/work', stages: [20, 100, 300, 600], durationPerStage: 15 };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url') out.url = args[++i];
    if (args[i] === '--stages') out.stages = args[++i].split(',').map(Number);
    if (args[i] === '--duration') out.durationPerStage = Number(args[++i]);
  }
  return out;
}

async function runStage(url, connections, duration) {
  return new Promise((resolve, reject) => {
    const instance = autocannon(
      {
        url,
        connections,
        duration,
        headers: { 'x-api-key': `loadtest-${connections}` },
      },
      (err, result) => {
        if (err) return reject(err);
        resolve(result);
      }
    );
    autocannon.track(instance, { renderProgressBar: true });
  });
}

async function main() {
  const { url, stages, durationPerStage } = parseArgs();
  const report = [];

  console.log(`Target: ${url}`);
  console.log(`Stages (concurrent connections): ${stages.join(' -> ')}, ${durationPerStage}s each\n`);

  for (const connections of stages) {
    console.log(`\n=== Stage: ${connections} concurrent connections ===`);
    const result = await runStage(url, connections, durationPerStage);

    const summary = {
      connections,
      durationSec: durationPerStage,
      requestsPerSec: result.requests.average,
      requestsTotal: result.requests.total,
      latencyP50: result.latency.p50,
      latencyP99: result.latency.p99,
      latencyMax: result.latency.max,
      errors: result.errors,
      timeouts: result.timeouts,
      non2xx: result.non2xx,
      statusCodeCounts: result.statusCodeStats || null,
    };
    report.push(summary);

    console.log(
      `req/sec avg: ${summary.requestsPerSec} | p50: ${summary.latencyP50}ms | p99: ${summary.latencyP99}ms | ` +
      `errors: ${summary.errors} | timeouts: ${summary.timeouts} | non-2xx: ${summary.non2xx}`
    );
  }

  fs.writeFileSync('loadtest-report.json', JSON.stringify(report, null, 2));
  console.log('\nFull report written to loadtest-report.json');

  console.log('\n=== Summary Table ===');
  console.log('connections | req/sec | p50 (ms) | p99 (ms) | errors | non-2xx');
  for (const r of report) {
    console.log(
      `${String(r.connections).padEnd(11)} | ${String(r.requestsPerSec).padEnd(7)} | ` +
      `${String(r.latencyP50).padEnd(8)} | ${String(r.latencyP99).padEnd(8)} | ` +
      `${String(r.errors).padEnd(6)} | ${r.non2xx}`
    );
  }
}

main().catch((err) => {
  console.error('load test failed:', err);
  process.exit(1);
});
