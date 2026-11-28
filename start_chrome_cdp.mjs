import { spawn } from 'child_process';
import http from 'http';

const FLOW_PROJECT_URL = 'https://flow.google.com/project/76fe10ae-3a20-430a-8dd3-46604e2b0c27?hl=en';
const CDP_PORT = 9333;
const PROFILE_DIR = 'C:\\Users\\majji\\.flow-mcp\\chrome-profile';

async function checkPort() {
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
    if (res.ok) {
      const json = await res.json();
      console.log(`✅ Chrome is ALREADY active on port ${CDP_PORT}!`, json.Browser);
      return true;
    }
  } catch (_) {}
  return false;
}

async function main() {
  const isRunning = await checkPort();
  if (isRunning) {
    console.log(`Chrome is already running and connected to Google Flow project.`);
    process.exit(0);
  }

  console.log(`Spawning Google Flow Chrome on port ${CDP_PORT} in active project...`);
  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const p = spawn(chromePath, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--start-maximized',
    FLOW_PROJECT_URL
  ], {
    detached: true,
    stdio: 'ignore'
  });
  p.unref();

  console.log('Chrome spawned with PID:', p.pid);

  for (let i = 1; i <= 15; i++) {
    await new Promise(r => setTimeout(r, 1000));
    if (await checkPort()) {
      process.exit(0);
    }
    console.log(`Waiting for port ${CDP_PORT} (attempt ${i}/15)...`);
  }
  console.log(`❌ Port ${CDP_PORT} did not open`);
  process.exit(1);
}

main();
