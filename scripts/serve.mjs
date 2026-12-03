import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../dist', import.meta.url));
const port = Number(process.env.PORT ?? 8080);
const types = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.urdf', 'application/xml; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.gzbin', 'application/gzip'],
]);

try {
  await stat(resolve(root, 'index.html'));
} catch {
  console.error('Run npm run build before npm start.');
  process.exit(1);
}

createServer(async (request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  try {
    const { pathname } = new URL(request.url, 'http://localhost');
    const path = resolve(root, `.${decodeURIComponent(pathname === '/' ? '/index.html' : pathname)}`);
    if (!path.startsWith(`${root}${sep}`)) {
      response.writeHead(404).end();
      return;
    }

    let servedPath = path;
    const acceptsGzip = (request.headers['accept-encoding'] ?? '').split(',').some((entry) => {
      const [name, ...parameters] = entry.trim().split(';');
      return name === 'gzip' && !parameters.some((parameter) => /^\s*q=0(?:\.0*)?\s*$/.test(parameter));
    });
    let compressed = false;
    if (acceptsGzip && /\.(html|css|js|urdf|wasm|stl)$/i.test(path)) {
      const candidate = `${path}${/\.(wasm|stl)$/i.test(path) ? '.gzbin' : '.gz'}`;
      try {
        if ((await stat(candidate)).isFile()) { servedPath = candidate; compressed = true; }
      } catch { /* Static hosts and raw fallback files do not require sidecars. */ }
    }
    const file = await stat(servedPath);
    if (!file.isFile()) {
      response.writeHead(404).end();
      return;
    }

    const etag = `"${file.size.toString(16)}-${Math.trunc(file.mtimeMs).toString(16)}${compressed ? '-gz' : ''}"`;
    const headers = {
      'Content-Type': types.get(extname(path)) ?? 'application/octet-stream',
      'Cache-Control': /\/assets\/[a-f0-9]{16}\//.test(path)
        ? 'public, max-age=31536000, immutable' : 'no-cache',
      'ETag': etag,
      'Vary': 'Accept-Encoding',
      ...(compressed ? { 'Content-Encoding': 'gzip' } : {}),
    };
    if (request.headers['if-none-match'] === etag) {
      response.writeHead(304, headers).end();
      return;
    }
    response.writeHead(200, { ...headers, 'Content-Length': file.size });
    if (request.method === 'HEAD') response.end();
    else createReadStream(servedPath).on('error', () => response.destroy()).pipe(response);
  } catch {
    response.writeHead(404).end();
  }
}).listen(port, '127.0.0.1', function () {
  console.log(`T701-HT WASM: http://127.0.0.1:${this.address().port}`);
});
