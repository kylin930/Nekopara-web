// 上游 Web 示例的引擎构建。只取配套的 JS 和 WASM，不下载示例数据。
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import * as http from 'node:http';

http.setGlobalProxyFromEnv?.();
const revision = '20685f9b0d2b4db02156da068303002cd077daae';
const base = 'https://raw.githubusercontent.com/krkrsdl2/krkrsdl2-web-demo/' + revision + '/';
const hashes = {
  'krkrsdl2.js': '512de61b38fbaa19911afd29e64f1e8765b38b813816d804b1eb33c3ea010f24',
  'krkrsdl2.wasm': 'ac1f6a1afa10d1f1784e69d15c2e2d3fdca81713dccb6aad99b33d120f00d35d',
};
const files = await Promise.all(Object.entries(hashes).map(async ([name, hash]) => {
  const response = await fetch(base + name);
  if (!response.ok) throw new Error(name + ' HTTP ' + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== hash) {
    throw new Error(name + ' 校验失败');
  }
  return [name, bytes];
}));
const dir = new URL('../web/engine/upstream/', import.meta.url);
await mkdir(dir, { recursive: true });
for (const [name, bytes] of files) await writeFile(new URL(name, dir), bytes);
console.log('已校验并安装上游引擎到 web/engine/upstream/');
