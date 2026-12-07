#!/usr/bin/env node
// Minimal static server + transparent pass-through proxy (HTTP & HTTPS)
// Eliminates browser CORS errors regardless of Base URL or host PC.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DEFAULT_TARGET = (process.env.API_URL || 'http://localhost:80').replace(/\/+$/, '');

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'X-API-Key, Content-Type, X-Proxy-Target',
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (req.method === 'GET' && urlPath === '/__proxy_ping') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS });
    res.end(JSON.stringify({ proxy: true, target: DEFAULT_TARGET }));
    return;
  }

  if (req.method === 'GET' && STATIC[urlPath]) {
    const [file, mime] = STATIC[urlPath];
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
    fs.createReadStream(path.join(DIR, file)).pipe(res);
    return;
  }

  // Dynamic target from UI Base URL (X-Proxy-Target) or default API_URL
  const rawTarget = String(req.headers['x-proxy-target'] || DEFAULT_TARGET).trim().replace(/\/+$/, '');
  let upstreamUrl;
  try {
    upstreamUrl = new URL(req.url || '/', rawTarget);
    if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
      throw new Error('Only http/https targets are supported');
    }
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ error: `Invalid target URL "${rawTarget}": ${err.message}` }));
    return;
  }

  const client = upstreamUrl.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: upstreamUrl.host };
  delete headers.origin;
  delete headers.referer;
  delete headers['x-proxy-target'];

  const proxy = client.request(
    upstreamUrl,
    { method: req.method, headers },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, { ...upRes.headers, ...CORS_HEADERS });
      upRes.pipe(res);
    }
  );

  proxy.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify({ error: `Cannot reach ${rawTarget}: ${err.message}` }));
    }
  });

  req.on('aborted', () => proxy.destroy());
  req.pipe(proxy);
});

server.listen(PORT, HOST, () => {
  console.log(`Web UI:  http://localhost:${PORT} (listening on ${HOST})`);
  console.log(`API:     ${DEFAULT_TARGET} (proxied, or overridden by Base URL in UI)`);
});
