// 本地静态服务器，支持 HTTP Range（资源分片按需读取需要）。
// 用法: node serve.mjs [port] [rootDir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const port = Number(process.argv[2] ?? 8765);
const root = path.resolve(process.argv[3] || '.');
const realRoot = fs.realpathSync(root);

// WebAssembly 的导出表与对应的 JS 绑定。一次启动只选用一套引擎。
const hasPair = dir => ['js', 'wasm'].every(ext =>
  fs.existsSync(path.join(realRoot, dir, 'krkrsdl2.' + ext)));
const useUpstream = hasPair('engine/upstream') && (process.argv.includes('--upstream') || !hasPair('engine'));
if (process.argv.includes('--upstream') && !useUpstream) {
  throw new Error('请先运行 npm run setup:engine 安装上游引擎');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.tjs': 'text/plain; charset=utf-8',
  '.ks': 'text/plain; charset=utf-8',
};

const server = http.createServer((req, res) => {
  let requestPath;
  try {
    requestPath = decodeURIComponent(url.parse(req.url).pathname || '/');
  } catch {
    res.writeHead(400).end('bad request');
    return;
  }
  if (requestPath.includes('\0') || requestPath.includes('\\')) {
    res.writeHead(400).end('bad request');
    return;
  }
  if (requestPath === '/') requestPath = '/index.html';

  if (useUpstream && /^\/engine\/krkrsdl2\.(js|wasm)$/.test(requestPath)) {
    requestPath = requestPath.replace('/engine/', '/engine/upstream/');
  }

  // Resolve URL paths relative to the configured root. String startsWith()
  // is unsafe because "/site-evil/file" also starts with "/site".
  const file = path.resolve(realRoot, '.' + requestPath);
  const relative = path.relative(realRoot, file);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    res.writeHead(403).end('forbidden');
    return;
  }

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404).end('not found'); return; }

    // Also reject symlinks that resolve outside the site root.
    let realFile;
    try {
      realFile = fs.realpathSync(file);
    } catch {
      res.writeHead(404).end('not found');
      return;
    }
    const realRelative = path.relative(realRoot, realFile);
    if (realRelative === '..' || realRelative.startsWith('..' + path.sep) || path.isAbsolute(realRelative)) {
      res.writeHead(403).end('forbidden');
      return;
    }

    const type = MIME[path.extname(realFile).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match || (!match[1] && !match[2]) || st.size === 0) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }).end();
        return;
      }

      let start;
      let end;
      if (!match[1]) {
        const suffixLength = Number(match[2]);
        if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }).end();
          return;
        }
        start = Math.max(st.size - suffixLength, 0);
        end = st.size - 1;
      } else {
        start = Number(match[1]);
        end = match[2] ? Number(match[2]) : st.size - 1;
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || start >= st.size || start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }).end();
        return;
      }
      end = Math.min(end, st.size - 1);
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Cache-Control': 'no-cache',
      });
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(realFile, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': st.size,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      });
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(realFile).pipe(res);
    }
  });
}).listen(port, '127.0.0.1', () => {
  if (useUpstream) console.log('使用上游引擎 web/engine/upstream/');
  console.log(`serving ${root} at http://127.0.0.1:${server.address().port}`);
});
