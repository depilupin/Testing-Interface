#!/usr/bin/env node
// Minimal static server + transparent pass-through proxy to http://localhost:80
// Eliminates browser CORS errors without modifying the locked-down Module Finder API.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const TARGET = (process.env.API_URL || 'http://localhost:80').replace(/\/+$/, '');

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && STATIC[urlPath]) {
    const [file, mime] = STATIC[urlPath];
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
    fs.createReadStream(path.join(DIR, file)).pipe(res);
    return;
  }

  // Forward all API requests (/health, /<prefix>/*) directly to the running API
  const upstreamUrl = new URL(req.url || '/', TARGET);
  const headers = { ...req.headers, host: upstreamUrl.host };
  delete headers.origin;
  delete headers.referer;

  const proxy = http.request(
    upstreamUrl,
    { method: req.method, headers },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    }
  );

  proxy.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Cannot reach ${TARGET}: ${err.message}` }));
    }
  });

  req.pipe(proxy);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Web UI:  http://localhost:${PORT}`);
  console.log(`API:     ${TARGET} (proxied)`);
});
