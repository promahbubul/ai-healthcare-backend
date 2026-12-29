/**
 * Runs the end-to-end API test: `npm run test:integration`.
 *
 * 1. Starts the API on INTEGRATION_PORT (default 5055) against TEST_DATABASE_URL.
 * 2. Runs api.integration.ts, then new-apis.integration.ts, against it.
 * 3. Stops the server.
 * 4. Starts a second server on the next port with the fake payment gateway and
 *    runs payments.integration.ts (paid online visits, refunds, commission).
 *
 * Needs in .env: TEST_DATABASE_URL (database name must contain "_test", migrated and seeded
 * with `npm run db:seed`), SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD.
 * The server runs with the fake AI provider, local file storage and the log push provider,
 * so nothing is sent to outside services.
 */
import 'dotenv/config';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl || !/_test/i.test(new URL(testUrl).pathname)) {
  console.error('TEST_DATABASE_URL is missing, or its database name does not contain "_test". Refusing to run.');
  process.exit(2);
}
if (!process.env.SEED_ADMIN_EMAIL || !process.env.SEED_ADMIN_PASSWORD) {
  console.error('SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD are required (the seeded admin of the test database).');
  process.exit(2);
}

const port = process.env.INTEGRATION_PORT ?? '5055';
const baseUrl = `http://localhost:${port}`;
const logFile = path.join(tmpdir(), `ai-healthcare-integration-${Date.now()}.log`);
const tsx = path.resolve('node_modules/tsx/dist/cli.mjs');

const env: NodeJS.ProcessEnv = {
  ...process.env,
  DATABASE_URL: testUrl,
  NODE_ENV: 'development', // OTP codes are only written to the log in development
  LOG_LEVEL: 'info',
  PORT: port,
  AI_PROVIDER: 'fake',
  STORAGE_DRIVER: 'local',
  PUSH_PROVIDER: 'log',
  AUTH_RATE_LIMIT_MAX: '100000',
  API_RATE_LIMIT_MAX: '100000',
  INTEGRATION_BASE_URL: baseUrl,
  INTEGRATION_SERVER_LOG: logFile,
  // never the developer's own gateway or public URL (e.g. an emulator address in .env)
  PAYMENT_PROVIDER: 'off',
  PUBLIC_API_URL: baseUrl,
};
delete env.MFA_REQUIRED_ROLES; // default: ADMIN must use MFA
delete env.AI_MESSAGES_PER_HOUR;

function stop(child: ChildProcess) {
  if (child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* already gone */
    }
  } else {
    child.kill('SIGTERM');
  }
}

async function waitUntilReady(server: ChildProcess, url = baseUrl) {
  for (let i = 0; i < 60; i++) {
    if (server.exitCode !== null) return false;
    try {
      if ((await fetch(`${url}/health/ready`)).ok) return true;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

try {
  await fetch(`${baseUrl}/health`);
  console.error(`Something is already listening on port ${port}. Stop it or set INTEGRATION_PORT.`);
  process.exit(2);
} catch {
  /* port is free */
}

const out = openSync(logFile, 'w');
const server = spawn(process.execPath, [tsx, 'src/server.ts'], { env, stdio: ['ignore', out, out] });
process.on('exit', () => stop(server));

if (!(await waitUntilReady(server))) {
  console.error(`The server did not start. Log: ${logFile}`);
  stop(server);
  process.exit(3);
}

const runTest = async (file: string, testEnv: NodeJS.ProcessEnv) => {
  const test = spawn(process.execPath, [tsx, file], { env: testEnv, stdio: 'inherit' });
  return new Promise<number>((resolve) => test.on('exit', (c) => resolve(c ?? 1)));
};

const mainCode = await runTest('tests/integration/api.integration.ts', env);
// The APIs added for the app and dashboard integration (family, catalog, incidents, templates, roles…).
console.log('\n── App and dashboard integration APIs ──');
const newCode = await runTest('tests/integration/new-apis.integration.ts', env);
const code = mainCode || newCode;
stop(server);
console.log(`Server log: ${logFile}`);

// Paid online visits: a second server with the fake payment gateway and a fast payment job.
const payPort = String(Number(port) + 1);
const payBase = `http://localhost:${payPort}`;
const payLog = path.join(tmpdir(), `ai-healthcare-integration-payments-${Date.now()}.log`);
const payEnv: NodeJS.ProcessEnv = {
  ...env,
  PORT: payPort,
  PUBLIC_API_URL: payBase,
  PAYMENT_PROVIDER: 'fake',
  PAYMENT_JOB_INTERVAL_MS: '1000',
  INTEGRATION_BASE_URL: payBase,
  INTEGRATION_SERVER_LOG: payLog,
};
const payOut = openSync(payLog, 'w');
const payServer = spawn(process.execPath, [tsx, 'src/server.ts'], { env: payEnv, stdio: ['ignore', payOut, payOut] });
process.on('exit', () => stop(payServer));
let payCode = 3;
if (await waitUntilReady(payServer, payBase)) {
  console.log('\n── Paid online visits ──');
  payCode = await runTest('tests/integration/payments.integration.ts', payEnv);
} else {
  console.error(`The payments server did not start. Log: ${payLog}`);
}
stop(payServer);
console.log(`Payments server log: ${payLog}`);
process.exit(code || payCode);
