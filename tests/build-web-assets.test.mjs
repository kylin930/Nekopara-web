import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const buildScript = path.join(scriptDir, '..', 'engine', 'build-web-assets.mjs');

function runBuild(gameDir, outDir, packSizeMiB) {
  const args = [buildScript, gameDir, outDir, String(packSizeMiB)];
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

test('打包索引与分片内容一致且构建结果确定', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nekopara-pack-'));
  try {
    const gameDir = path.join(tmp, 'gamedata');
    fs.mkdirSync(path.join(gameDir, 'system'), { recursive: true });
    fs.mkdirSync(path.join(gameDir, 'image'), { recursive: true });
    // 每个样本 600 字节，packSize=0.001MiB (1048B) 时必然拆成多个分片
    const samples = {
      'startup.tjs': Buffer.alloc(600, 0x41),
      'system/Initialize.tjs': Buffer.alloc(600, 0x42),
      'image/title.png': Buffer.alloc(600, 0x43),
    };
    for (const [rel, buf] of Object.entries(samples)) {
      fs.writeFileSync(path.join(gameDir, rel), buf);
    }

    const outA = path.join(tmp, 'assets-a');
    const outB = path.join(tmp, 'assets-b');
    const resA = runBuild(gameDir, outA, 0.001);
    assert.equal(resA.status, 0, resA.stderr);
    const resB = runBuild(gameDir, outB, 0.001);
    assert.equal(resB.status, 0, resB.stderr);

    const indexTextA = fs.readFileSync(path.join(outA, 'index.json'), 'utf8');
    const indexTextB = fs.readFileSync(path.join(outB, 'index.json'), 'utf8');
    assert.equal(indexTextA, indexTextB, '不同次构建应产生一致索引');
    const index = JSON.parse(indexTextA);
    assert.equal(index.schema, 1);
    assert.equal(index.format, 'nekopara-web-assets');
    assert.equal(index.files.length, 3);
    assert.ok(index.packs.length >= 2);

    for (const f of index.files) {
      const pack = fs.readFileSync(path.join(outA, f.pack));
      const view = pack.subarray(f.offset, f.offset + f.size);
      assert.deepEqual(view, samples[f.path], f.path);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('非法 packSizeMiB 报错退出', () => {
  const res = spawnSync(process.execPath, [buildScript, 'unused', 'unused', '0'], { encoding: 'utf8' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /packSizeMiB/);
});
