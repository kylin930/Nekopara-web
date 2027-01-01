// 用纯色 BMP 测试图走真实的 KS、UI CSV 和引擎，不覆盖本地资源包。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.mkdtempSync(path.join(root, '.title-test-'));
const data = path.join(temp, 'gamedata');
const site = path.join(temp, 'web');

function bitmap(name, width, height, color) {
  const stride = Math.ceil(width * 3 / 4) * 4;
  const bytes = Buffer.alloc(54 + stride * height);
  bytes.write('BM');
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeUInt32LE(width, 18);
  bytes.writeUInt32LE(height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  bytes.fill(color, 54);
  fs.writeFileSync(path.join(data, name + '.bmp'), bytes);
}

function buildFixture() {
  fs.cpSync(path.join(root, 'engine/gamedata'), data, {
    recursive: true,
    filter: file => fs.statSync(file).isDirectory() || /\.(tjs|ks|func|ini|csv|txt|sli|stage|asd)$/i.test(file),
  });
  bitmap('image/brandlogo', 1280, 720, 30);
  bitmap('image/title_bg', 1280, 720, 80);
  for (const file of fs.readdirSync(path.join(data, 'uipsd'))) {
    if (!/^(title.*|window)\.csv$/.test(file)) continue;
    const text = fs.readFileSync(path.join(data, 'uipsd', file), 'utf16le');
    for (const row of text.split(/\r?\n/)) {
      const [type, , name, , , w, h, state] = row.split(',');
      if (type === 'file') bitmap('uipsd/' + name, +w, +h, state === 'over' ? 240 : 140);
    }
  }
  fs.mkdirSync(site);
  for (const name of ['index.html', 'assets-runtime.mjs', 'engine']) {
    fs.cpSync(path.join(root, 'web', name), path.join(site, name), { recursive: true });
  }
  execFileSync(process.execPath, [path.join(root, 'engine/build-web-assets.mjs'), data, path.join(site, 'assets')]);
}

let browser, server;
try {
  buildFixture();
  if (!fs.existsSync(path.join(site, 'engine/upstream/krkrsdl2.wasm'))) {
    throw new Error('请先运行 npm run setup:engine');
  }
  server = spawn(process.execPath, [path.join(root, 'web/serve.mjs'), '0', site, '--upstream'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise((resolve, reject) => {
    server.once('exit', code => reject(new Error('server exited ' + code)));
    server.stdout.on('data', chunk => {
      const match = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) resolve(match[0]);
    });
  });
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH ||
      (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined),
    args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('dialog', async d => { errors.push(d.message()); await d.dismiss(); });
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(url);
  try {
    await page.waitForFunction(() => {
      if (window.__nekoparaBoot?.failed) return true;
      if (!window.__nekoparaBoot?.hidden || !window.Module?.evalTJS) return false;
      return !!Module.evalTJS('typeof global.kag == "Object" && kag.conductor.curStorage == "title.ks" && kag.conductor.curLabel == "*wait" && kag.conductor.status == 0 && !kag.inTransition');
    }, null, { polling: 250, timeout: 30000 });
    assert.equal(await page.locator('#err').textContent(), '');
    // title_en.csv 中 Start 按钮的内部区域。移出后必须恢复原图。
    const clip = { x: 1100, y: 210, width: 60, height: 45 };
    const normal = await page.screenshot({ clip });
    await page.mouse.move(1130, 230);
    await page.waitForTimeout(400);
    assert.ok(!normal.equals(await page.screenshot({ clip })), 'Start 按钮未进入 hover 状态');
    await page.mouse.move(200, 200);
    await page.waitForTimeout(400);
    assert.ok(normal.equals(await page.screenshot({ clip })), 'Start 按钮未恢复');
    assert.deepEqual(errors, []);
    console.log('通过：自动到达 title.ks *wait，Start 按钮移入和移出均响应。');
  } catch (error) {
    console.error(errors, await page.evaluate(() => window.__nekoparaLogs?.slice(-16)));
    throw error;
  }
} finally {
  await browser?.close();
  server?.kill();
  fs.rmSync(temp, { recursive: true, force: true });
}
