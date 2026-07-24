// loadtest/generate-report.js
//
// Glues together the outputs of autocannon-run.js, chaos-failover-test.js,
// and distributed-limit-test.js into one self-contained HTML report with
// real charts. This is the artifact you actually attach to a resume/
// portfolio -- "here's a screenshot of my load test" beats "trust me, it
// handles load."
//
// Usage:
//   node autocannon-run.js                              # writes loadtest-report.json
//   node chaos-failover-test.js > chaos-output.txt       # or pipe/parse manually
//   node distributed-limit-test.js > distributed-output.txt
//   node generate-report.js
//
// generate-report.js reads whatever of the three result files exist and
// produces report.html. Missing pieces are simply omitted from the report
// rather than causing an error -- you don't have to run all three every time.

const fs = require('fs');
const path = require('path');

const OUT_DIR = __dirname;

function readJsonIfExists(file) {
  const p = path.join(OUT_DIR, file);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return null;
  }
}

// loadtest-report.json is an array of stage summaries written by autocannon-run.js
const loadStages = readJsonIfExists('loadtest-report.json');

// These are optional -- see README for how to produce them.
const chaos = readJsonIfExists('chaos-result.json');
const distributed = readJsonIfExists('distributed-result.json');
const chaosSlidingWindow = readJsonIfExists('chaos-result-sliding-window.json');
const distributedSlidingWindow = readJsonIfExists('distributed-result-sliding-window.json');

const data = {
  generatedAt: new Date().toISOString(),
  loadStages: loadStages || [],
  chaos: chaos || null,
  distributed: distributed || null,
  chaosSlidingWindow: chaosSlidingWindow || null,
  distributedSlidingWindow: distributedSlidingWindow || null,
};

const templatePath = path.join(OUT_DIR, 'report-template.html');
const template = fs.readFileSync(templatePath, 'utf8');
const filled = template.replace('/*__DATA__*/ null', JSON.stringify(data));

const outPath = path.join(OUT_DIR, 'report.html');
fs.writeFileSync(outPath, filled);

console.log(`Report written to ${outPath}`);
console.log(
  `Included: load stages=${data.loadStages.length}, chaos=${!!data.chaos}, distributed=${!!data.distributed}, ` +
    `chaos(sliding_window)=${!!data.chaosSlidingWindow}, distributed(sliding_window)=${!!data.distributedSlidingWindow}`
);
if (!loadStages) console.log('  (run "node autocannon-run.js" first to include throughput/latency charts)');
if (!chaos) console.log('  (create chaos-result.json to include failover section -- see README)');
if (!distributed) console.log('  (create distributed-result.json to include the shared-limit proof -- see README)');
