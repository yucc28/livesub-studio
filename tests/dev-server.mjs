import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8080);

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const env = {
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  GEMINI_LIVE_MODEL: process.env.GEMINI_LIVE_MODEL || 'gemini-transcribe-live-1',
  GEMINI_TRANSLATE_MODEL: process.env.GEMINI_TRANSLATE_MODEL || 'gemini-2.5-flash',
  ALLOWED_ORIGINS: '*',
  ASSETS: {
    async fetch(req) {
      const url = new URL(req.url);
      let relPath = decodeURIComponent(url.pathname);
      if (relPath === '/' || relPath === '') relPath = '/index.html';
      const safePath = path.normalize(path.join(ROOT_DIR, relPath));
      if (!safePath.startsWith(ROOT_DIR)) {
        return new Response('Forbidden', { status: 403 });
      }
      try {
        const buf = await fs.readFile(safePath);
        const ext = path.extname(safePath).toLowerCase();
        return new Response(buf, {
          status: 200,
          headers: {
            'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
            'Cache-Control': 'no-store'
          }
        });
      } catch (err) {
        return new Response('Not Found', { status: 404 });
      }
    }
  }
};

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || `127.0.0.1:${PORT}`;
    const fullUrl = `http://${host}${req.url}`;

    let body = undefined;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      body = Buffer.concat(chunks);
    }

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(', '));
    }

    const webReq = new Request(fullUrl, {
      method: req.method,
      headers,
      body
    });

    const webRes = await worker.fetch(webReq, env, { waitUntil() {} });
    console.log(`[dev-server] ${req.method} ${req.url} -> ${webRes.status}`);
    const resHeaders = {};
    webRes.headers.forEach((val, key) => {
      resHeaders[key] = val;
    });
    res.writeHead(webRes.status, resHeaders);

    if (webRes.body) {
      const reader = webRes.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    }
    res.end();
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(err.message || 'Internal Server Error');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`LiveSub Studio local Worker+Static server listening on http://127.0.0.1:${PORT}`);
});
