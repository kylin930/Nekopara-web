// 把 gamedata 目录打包成浏览器可按需加载的分片 + 索引。
//
// 浏览器不能直接把 285MB 目录挂进 WASM 虚拟 FS（既慢又占内存），
// 因此：
//   1. 生成 index.json：列出所有文件的路径、大小、所属分片、分片内偏移
//   2. 把文件按顺序写入若干 .pack 分片（默认 16MiB 一片）
//   3. 页面端用 HTTP Range 按需读取：缺哪个文件就取哪一段
//
// 用法: node build-web-assets.mjs [gamedataDir] [outDir] [packSizeMiB]
import fs from 'node:fs';
import path from 'node:path';

const gameDir = process.argv[2] || 'E:/nekoparavol1-web/engine/gamedata';
const outDir = process.argv[3] || 'E:/nekoparavol1-web/web/assets';
const packSize = (Number(process.argv[4]) || 16) * 1024 * 1024;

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
files.sort((a, b) => a.path.localeCompare(b.path));

// 分配分片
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
  pack.files.push(f.path);
  packOffset += f.size;
  pack.size = packOffset;
}

// 写分片
for (const p of packs) {
  const buf = Buffer.alloc(p.size);
  for (const f of files) {
    if (f.pack !== p.name) continue;
    fs.readFileSync(f.src).copy(buf, f.offset);
  }
  fs.writeFileSync(path.join(outDir, p.name), buf);
}

// 写索引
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
