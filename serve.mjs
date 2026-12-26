import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const API_TARGET = (process.env.API_URL || 'http://127.0.0.1:8001').replace(/\/+$/, '');

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/__proxy') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end('{"ok":true}');
    return;
  }

  if (req.method === 'GET' && STATIC[urlPath]) {
    const [file, mime] = STATIC[urlPath];
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
    fs.createReadStream(path.join(DIR, file)).pipe(res);
    return;
  }

  const upstream = new URL(req.url || '/', API_TARGET);
  const headers = { ...req.headers, host: upstream.host };
  delete headers.origin;
  delete headers.referer;

  const proxy = http.request(upstream, { method: req.method, headers }, (upRes) => {
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    upRes.pipe(res);
  });

  proxy.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Cannot reach ${API_TARGET}: ${err.message}` }));
    }
  });

  req.on('aborted', () => proxy.destroy());
  req.pipe(proxy);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`UI:  http://localhost:${PORT}`);
  console.log(`API: ${API_TARGET}`);
});
