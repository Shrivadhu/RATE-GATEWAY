// backend/server.js
//
// A minimal "real" backend replica. Each instance has its own ID (from env var
// INSTANCE_ID) so you can prove the gateway is actually load balancing across
// replicas and not just hitting one. Supports:
//   - GET  /health         -> used by the gateway's health checker
//   - GET  /work           -> simulates real work with configurable latency
//   - POST /shutdown       -> lets the load test kill this instance mid-run
//                             to test gateway failover, without needing Docker.
//
// Env vars:
//   PORT          - port to listen on (default 4001)
//   INSTANCE_ID   - identifier returned in responses (default = PORT)
//   BASE_LATENCY_MS   - simulated processing time floor (default 10)
//   JITTER_LATENCY_MS - random additional latency added on top (default 40)

const express = require('express');

const PORT = process.env.PORT || 4001;
const INSTANCE_ID = process.env.INSTANCE_ID || `backend-${PORT}`;
const BASE_LATENCY_MS = Number(process.env.BASE_LATENCY_MS || 10);
const JITTER_LATENCY_MS = Number(process.env.JITTER_LATENCY_MS || 40);

const app = express();
app.use(express.json());

let healthy = true;
let requestCount = 0;

app.get('/health', (req, res) => {
  if (!healthy) return res.status(503).json({ status: 'unhealthy', instance: INSTANCE_ID });
  res.json({ status: 'ok', instance: INSTANCE_ID, requests: requestCount });
});

app.get('/work', async (req, res) => {
  if (!healthy) return res.status(503).json({ error: 'instance shutting down' });
  requestCount++;
  const delay = BASE_LATENCY_MS + Math.random() * JITTER_LATENCY_MS;
  await new Promise((r) => setTimeout(r, delay));
  res.json({
    instance: INSTANCE_ID,
    requestCount,
    latencyMs: Math.round(delay),
    timestamp: Date.now(),
  });
});

// Lets a load-test harness simulate an instance crashing/being killed,
// without needing docker kill. Health checks will start failing immediately;
// the instance stops accepting new work but finishes in-flight requests.
app.post('/shutdown', (req, res) => {
  healthy = false;
  res.json({ status: 'shutting down', instance: INSTANCE_ID });
  console.log(`[${INSTANCE_ID}] marked unhealthy (simulated crash)`);
});

// Lets you bring it back to test recovery behavior.
app.post('/recover', (req, res) => {
  healthy = true;
  res.json({ status: 'recovered', instance: INSTANCE_ID });
  console.log(`[${INSTANCE_ID}] marked healthy again`);
});

app.listen(PORT, () => {
  console.log(`[${INSTANCE_ID}] backend listening on :${PORT}`);
});
