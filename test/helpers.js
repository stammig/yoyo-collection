// Starts a real server on a throwaway database and upload dir, so tests
// exercise the actual routes. Each call gets its own port and temp folder.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Each server gets a port the system picks (PORT=0) and reports in its
// "running at" line. Choosing ports here could collide with another process on
// a shared CI machine: the server would start, but requests would never reach it.
export async function startServer(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yoyo-test-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: '0', DB_PATH: path.join(dir, 'yoyos.db'), UPLOAD_DIR: path.join(dir, 'uploads'),
      ADMIN_PASSWORD: '', READ_ONLY: '', DEMO_MODE: '', RATE_LIMIT_MAX: '', AUTH_USER: '', AUTH_PASS: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  let port = null;
  child.stdout.on('data', (d) => {
    log += d;
    const m = log.match(/running at http:\/\/localhost:(\d+)/);
    if (m) port = Number(m[1]);
  });
  child.stderr.on('data', (d) => { log += d; });
  let exited = false;
  child.once('exit', () => { exited = true; });
  let base = null;
  for (let i = 0; i < 300; i++) { // up to 30s: the suite boots many servers at once
    if (port) {
      base = `http://127.0.0.1:${port}`;
      try { await fetch(base + '/api/config'); break; } catch { base = null; }
    }
    // A server that crashed on boot won't come up; say so now, not after the full wait.
    if (exited) throw new Error('server exited during startup:\n' + log);
    if (i === 299) { child.kill(); throw new Error('server did not start:\n' + log); }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base, dir,
    api: (p, opts) => fetch(base + p, opts),
    stop: () => new Promise((r) => { child.once('exit', r); child.kill(); }),
  };
}

export const json = (body, headers = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

export function csvForm(text) {
  const fd = new FormData();
  fd.append('file', new Blob([text], { type: 'text/csv' }), 'import.csv');
  return { method: 'POST', body: fd };
}

// public/app.js is a plain browser script, so functions to test are lifted out
// of it by name and run on their own.
const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
// A top-level declaration: one line, or everything up to its closing line.
function lift(name) {
  const at = src.search(new RegExp(`^(function|const|let) ${name}\\b`, 'm'));
  assert.ok(at >= 0, `${name} is in app.js`);
  const first = src.slice(at, src.indexOf('\n', at));
  if (/[;}]\s*(\/\/.*)?$/.test(first)) return first;
  return src.slice(at, at + src.slice(at).search(/^[}\]]\)?;?$/m)) + src.slice(at).match(/^[}\]]\)?;?$/m)[0];
}
export const liftFromApp = (names) => vm.runInNewContext(`${names.map(lift).join('\n')}\n({ ${names.join(', ')} })`);
