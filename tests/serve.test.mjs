import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const servePath = path.join(scriptDir, '..', 'web', 'serve.mjs');
let tmpDir, server, baseUrl;

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nekopara-serve-'));
  fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>ok</h1>');
  fs.writeFileSync(path.join(tmpDir, 'hello.bin'), Buffer.from('0123456789abcdef'));
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [servePath, String(port), tmpDir], { stdio: 'pipe' });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('serve.mjs 启动超时')), 5000);
    server.stdout.on('data', chunk => {
      if (String(chunk).includes('serving')) { clearTimeout(timer); resolve(); }
    });
    server.once('exit', code => { clearTimeout(timer); reject(new Error('serve.mjs 退出 ' + code)); });
  });
});

after(() => {
  if (server) server.kill();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('静态资源与 Range 请求（含后缀、越界、非法）', async () => {
  const root = await fetch(baseUrl + '/');
  assert.equal(root.status, 200);
  assert.equal(await root.text(), '<h1>ok</h1>');

  const full = await fetch(baseUrl + '/hello.bin');
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('content-length'), '16');

  const part = await fetch(baseUrl + '/hello.bin', { headers: { Range: 'bytes=4-7' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 4-7/16');
  assert.equal(await part.text(), '4567');

  const suffix = await fetch(baseUrl + '/hello.bin', { headers: { Range: 'bytes=-5' } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes 11-15/16');
  assert.equal(await suffix.text(), 'bcdef');

  const openEnded = await fetch(baseUrl + '/hello.bin', { headers: { Range: 'bytes=12-' } });
  assert.equal(openEnded.status, 206);
  assert.equal(await openEnded.text(), 'cdef');

  const oob = await fetch(baseUrl + '/hello.bin', { headers: { Range: 'bytes=100-200' } });
  assert.equal(oob.status, 416);
  assert.equal(oob.headers.get('content-range'), 'bytes */16');

  const malformed = await fetch(baseUrl + '/hello.bin', { headers: { Range: 'bytes=foo' } });
  assert.equal(malformed.status, 416);
});

test('HEAD 请求只返回响应头', async () => {
  const res = await fetch(baseUrl + '/hello.bin', { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), '16');
  assert.equal((await res.arrayBuffer()).byteLength, 0);
});

// 使用原生 http.request 避免 WHATWG URL 在客户端先规范化 ".." 路径
function rawGet(rawPath) {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl);
    const req = http.request({ host: u.hostname, port: u.port, path: rawPath, method: 'GET' }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

test('路径穿越与反斜杠混淆被拒绝', async () => {
  assert.equal(await rawGet('/%2e%2e/package.json'), 403);
  assert.equal(await rawGet('/../package.json'), 403);
  assert.equal(await rawGet('/..%5Cpackage.json'), 400);
  assert.equal(await rawGet('/hello.bin%00.txt'), 400);
});
