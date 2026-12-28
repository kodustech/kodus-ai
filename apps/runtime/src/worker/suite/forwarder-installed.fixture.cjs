// Preloaded (`node --require`) by suite-forward.spec.ts: makes the container look like one Kodus wrote a forwarder into.
// The path comes from the environment, so the spec builds no code from a value.
const fs = require('fs');
const real = fs.existsSync;
const forwarderPath = process.env.KODUS_TEST_FORWARDER_PATH;
fs.existsSync = (p) => p === forwarderPath || real(p);
