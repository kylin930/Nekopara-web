// 把 gamedata 目录打包成浏览器可按需加载的分片 + 索引。
//
// 浏览器不能直接把 285MB 目录挂进 WASM 虚拟 FS（既慢又占内存），因此：
//   1. 生成 index.json：列出所有文件的路径、大小、所属分片、分片内偏移
//   2. 把文件按顺序写入若干 .pack 分片（默认 16MiB 一片）
//   3. 页面端用 HTTP Range 按需读取：缺哪个文件就取哪一段
//
// 用法: node build-web-assets.mjs [gamedataDir] [outDir] [packSizeMiB]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, '..');
const gameDir = path.resolve(process.argv[2] || path.join(projectRoot, 'engine', 'gamedata'));
const outDir = path.resolve(process.argv[3] || path.join(projectRoot, 'web', 'assets'));
const packSizeMiB = process.argv[4] !== undefined ? Number(process.argv[4]) : 16;
if (!Number.isFinite(packSizeMiB) || packSizeMiB <= 0) {
  throw new Error('packSizeMiB 必须是正数');
}
const packSize = Math.floor(packSizeMiB * 1024 * 1024);
if (packSize < 1024) throw new Error('packSizeMiB 太小');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const files = [];
const walk = (dir, rel = '') => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const src = path.join(dir, e.name);
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) walk(src, r);
    else files.push({ path: r, src, size: fs.statSync(src).size });
  }
};
walk(gameDir);
// 使用代码点顺序而非 localeCompare，保证不同系统 locale 下打包结果一致
files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

// 分配分片：单个文件大于 packSize 时独占一个分片
let packIndex = 0;
let packOffset = 0;
const packs = [];
for (const f of files) {
  if (packOffset === 0 || packOffset + f.size > packSize) {
    packs.push({ name: `pack-${String(packIndex).padStart(3, '0')}.bin`, size: 0, files: [] });
    packIndex++;
    packOffset = 0;
  }
  const pack = packs[packs.length - 1];
  f.pack = pack.name;
  f.offset = packOffset;
  pack.files.push(f);
  packOffset += f.size;
  pack.size = packOffset;
}

// 写分片：逐文件按偏移写入，避免为每个分片重复遍历整个文件列表
for (const p of packs) {
  const fd = fs.openSync(path.join(outDir, p.name), 'w');
  try {
    for (const f of p.files) {
      const data = fs.readFileSync(f.src);
      fs.writeSync(fd, data, 0, data.byteLength, f.offset);
    }
  } finally {
    fs.closeSync(fd);
  }
}

// 写索引（schema 与既有 web/assets/index.json 保持兼容）
const index = {
  schema: 1,
  format: 'nekopara-web-assets',
  packSize,
  totalBytes: files.reduce((s, f) => s + f.size, 0),
  packs: packs.map((p) => ({ name: p.name, size: p.size })),
  files: files.map((f) => ({ path: f.path, size: f.size, pack: f.pack, offset: f.offset })),
};
fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(index));

console.log(`packed ${files.length} files, ${(index.totalBytes / 1048576).toFixed(1)} MiB`);
console.log(`  packs: ${packs.length} x ${packSize / 1048576} MiB -> ${outDir}`);
