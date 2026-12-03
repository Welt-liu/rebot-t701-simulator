// Dependency-free Chromium benchmark. CHROME_BIN can select another installation.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';

const [url = 'http://127.0.0.1:8080', output = '/tmp/t701-benchmark.json'] = process.argv.slice(2);
const browserCache = join(homedir(), '.cache/ms-playwright');
const candidates = [process.env.CHROME_BIN, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
if (existsSync(browserCache)) {
  for (const directory of readdirSync(browserCache).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()) {
    candidates.push(join(browserCache, directory, 'chrome-linux64/chrome'), join(browserCache, directory, 'chrome-linux/chrome'));
  }
}
const chrome = candidates.find((path) => path && existsSync(path));
if (!chrome) throw new Error('Set CHROME_BIN to a Chromium or Chrome executable.');
const trials = Number(process.env.TRIALS ?? 3);
const mbps = Number(process.env.MBPS ?? 20);
const latency = Number(process.env.LATENCY_MS ?? 40);
await mkdir(dirname(resolve(output)), { recursive: true });
const browser = spawn(chrome, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--no-first-run', '--no-default-browser-check', '--remote-debugging-pipe',
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
let id = 0;
let buffer = '';
const pending = new Map();
const listeners = new Set();
let stderr = '';
browser.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
browser.stdio[4].on('data', (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\0')) !== -1) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.id) {
      const request = pending.get(message.id);
      if (request) {
        pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error) request.reject(new Error(JSON.stringify(message.error)));
        else request.resolve(message.result);
      }
    } else {
      for (const listener of listeners) listener(message);
    }
  }
});
browser.on('exit', (code) => {
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(new Error(`Chromium exited (${code}): ${stderr}`));
  }
  pending.clear();
});
function send(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`Timeout: ${method}. ${stderr}`));
    }, 120_000);
    pending.set(requestId, { resolve, reject, timer });
    browser.stdio[3].write(`${JSON.stringify({ id: requestId, method, params, sessionId })}\0`);
  });
}
async function evaluate(session, expression) {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function waitFor(session, expression, timeout = 120_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await evaluate(session, expression);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Page did not become ready: ${await evaluate(session, 'document.body.innerText')}`);
}

const results = [];
try {
  const version = await send('Browser.getVersion');
  for (let trial = 1; trial <= trials; trial++) {
    const { browserContextId } = await send('Target.createBrowserContext');
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    await send('Network.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
    await send('Network.emulateNetworkConditions', {
      offline: false, latency, downloadThroughput: mbps * 1e6 / 8,
      uploadThroughput: mbps * 1e6 / 8, connectionType: 'wifi',
    }, sessionId);
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      ${process.env.NO_DECOMPRESSION === '1' ? "Object.defineProperty(window, 'DecompressionStream', { value: undefined });" : ''}
      ${process.env.NO_SW === '1' ? "Object.defineProperty(window, 'isSecureContext', { value: false });" : ''}
      new MutationObserver(() => {
        if (!window.__benchmarkReady && document.getElementById('loading')?.hidden && document.querySelector('canvas')) {
          requestAnimationFrame(() => { window.__benchmarkReady = performance.now(); });
        }
      }).observe(document, { subtree: true, attributes: true, childList: true });
    ` }, sessionId);
    let bytes = 0;
    let errors = [];
    const listener = (event) => {
      if (event.sessionId !== sessionId) return;
      if (event.method === 'Network.loadingFinished') bytes += event.params.encodedDataLength;
      if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails.text);
    };
    listeners.add(listener);
    for (const state of ['cold', 'warm']) {
      bytes = 0;
      errors = [];
      const previousOrigin = await evaluate(sessionId, 'performance.timeOrigin');
      if (state === 'cold') await send('Page.navigate', { url }, sessionId);
      else {
        // Wait for the first load's service worker and cache writes before reload.
        await evaluate(sessionId, 'window.__t701CacheReady ?? Promise.resolve()');
        await new Promise((resolve) => setTimeout(resolve, 500));
        bytes = 0;
        await send('Page.reload', {}, sessionId);
      }
      await waitFor(sessionId, `performance.timeOrigin !== ${previousOrigin} && window.__benchmarkReady`);
      const metrics = await evaluate(sessionId, `({
        readyMs: window.__benchmarkReady,
        runtime: document.getElementById('runtime').textContent,
        marks: performance.getEntriesByType('mark').map(({name,startTime})=>({name,startTime})),
        resources: performance.getEntriesByType('resource').map(({name,startTime,duration,transferSize,encodedBodySize})=>({name,startTime,duration,transferSize,encodedBodySize})),
        serviceWorker: Boolean(navigator.serviceWorker?.controller),
        gl: Boolean(document.querySelector('canvas')?.getContext('webgl2')),
      })`);
      if (errors.length || !metrics.gl) throw new Error(JSON.stringify({ errors, metrics }));
      const result = { trial, state, bytes, ...metrics };
      results.push(result);
      console.log(JSON.stringify({ trial, state, readyMs: metrics.readyMs, networkBytes: bytes, serviceWorker: metrics.serviceWorker }));
      if (trial === trials && state === 'warm') {
        const { data } = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
        await writeFile(output.replace(/\.json$/, '') + '.png', Buffer.from(data, 'base64'));
        // Exercise physics and controls after measuring readiness.
        await evaluate(sessionId, `document.getElementById('demo').click()`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const simTime = await evaluate(sessionId, `Number(document.getElementById('time').value)`);
        if (!(simTime > 0)) throw new Error('Physics did not advance');
        await evaluate(sessionId, `document.getElementById('play').click(); document.getElementById('reset').click()`);
        const resetTime = await evaluate(sessionId, `Number(document.getElementById('time').value)`);
        if (resetTime !== 0) throw new Error(`Reset failed: ${resetTime}`);
        await evaluate(sessionId, `document.getElementById('step').click(); document.getElementById('camera').click(); document.getElementById('gizmo-right').click(); document.getElementById('gizmo-rotate').click()`);
        const controls = await evaluate(sessionId, `({
          time: Number(document.getElementById('time').value),
          arm: document.getElementById('gizmo-right').getAttribute('aria-pressed'),
          mode: document.getElementById('gizmo-rotate').getAttribute('aria-pressed'),
          positions: [...document.querySelectorAll('.position-fields output')].map((output) => Number(output.value)),
        })`);
        if (controls.time !== 0.002 || controls.arm !== 'true' || controls.mode !== 'true'
          || controls.positions.length !== 6 || !controls.positions.every(Number.isFinite) || errors.length) {
          throw new Error(`Controls failed: ${JSON.stringify({ controls, errors })}`);
        }
      }
    }
    listeners.delete(listener);
    await send('Target.disposeBrowserContext', { browserContextId });
  }
  await writeFile(output, JSON.stringify({ url, browser: version.product, conditions: { mbps, latency, trials, viewport: '1280x800', renderer: 'SwiftShader', decompression: process.env.NO_DECOMPRESSION !== '1', serviceWorker: process.env.NO_SW !== '1' }, results }, null, 2));
} finally {
  browser.kill();
}
