// Serves site/index.html for every path (SPA fallback) so the iOS simulator
// can open it at http://localhost:<port>/ .
// Usage: node serve.mjs [port=8080]
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.argv[2] || 8080);
const html = await fs.readFile(path.join(here, 'site/index.html'));

http
  .createServer((req, res) => {
    console.log(new Date().toISOString(), req.method, req.url);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  })
  .listen(port, () => console.log(`http://localhost:${port}/`));
