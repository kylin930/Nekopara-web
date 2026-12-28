// 浏览器实测：加载网页播放器，收集控制台输出与截图。
// 用法: node browser-test.mjs [url] [outPrefix] [waitMs]
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv[2] || 'http://127.0.0.1:8790/index.html';
const outPrefix = process.argv[3] || path.join(scriptDir, 'shot');
const waitMs = Number(process.argv[4]) || 25000;

const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--use-gl=angle', '--use-angle=swiftshader',
         '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--no-sandbox'],
});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();

const logs = [];
page.on('console', m => { logs.push(`[${m.type()}] ${m.text()}`); });
page.on('pageerror', e => { logs.push(`[pageerror] ${e.message}`); });
page.on('requestfailed', r => { logs.push(`[reqfail] ${r.url()} ${r.failure()?.errorText}`); });

await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
console.log('page loaded, waiting', waitMs, 'ms ...');

const t0 = Date.now();
let lastShot = 0;
while (Date.now() - t0 < waitMs) {
  await page.waitForTimeout(2000);
  const elapsed = Date.now() - t0;
  if (elapsed - lastShot > 5000) {
    lastShot = elapsed;
    await page.screenshot({ path: `${outPrefix}-${Math.round(elapsed / 1000)}s.png` });
    const st = await page.evaluate(() => ({
      boot: document.getElementById('boot')?.className,
      msg: document.getElementById('bootMsg')?.textContent,
      err: document.getElementById('err')?.textContent?.slice(0, 400),
      logs: (window.__nekoparaLogs || []).filter(l => !/MOUNT FAIL/.test(l)).slice(-40),
      allLogs: (window.__nekoparaLogs || []).length,
      preRunFired: window.__preRunFired,
      readDirCalls: (window.__readDirCalls||[]).slice(0,8),
      emjsDirs: (window.__emjsDirs||[]).slice(0,6),
      fsRoot: (()=>{ try { return window.Module.FS.readdir('/libsdl/krkrsdl2').slice(0,25).join(','); } catch(e){ return 'ERR ' + e.message; } })(),
      sdlLog: (()=>{ try { return (window.Module && window.Module.printErr) ? '' : ''; } catch(e){ return ''; } })(),
      errLog: (()=>{ try { const b = window.Module.FS.readFile('/libsdl/krkrsdl2/nekopara-error.log'); return new TextDecoder().decode(b).slice(-800); } catch(e){ return 'noerrlog'; } })(),
      consoleLog: (()=>{ try { const b = window.Module.FS.readFile('/libsdl/krkrsdl2/krkr.console.log'); const t = (b[0]===0xff&&b[1]===0xfe) ? new TextDecoder('utf-16le').decode(b.subarray(2)) : new TextDecoder().decode(b); return t.slice(-900); } catch(e){ return 'nolog ' + e.message; } })(),
      preRunExtra: window.__preRunExtra,
      assets: window.__nekoparaAssets ? { ...window.__nekoparaAssets } : null,
      bootHidden: window.__nekoparaBoot?.hidden ?? null,
      bootFailed: window.__nekoparaBoot?.failed ?? null,
      frames: window.__nekoparaFrames?.frameCount ?? 0,
    }));
    console.log(`t=${Math.round(elapsed / 1000)}s`, JSON.stringify(st, null, 1));
  }
}

await page.screenshot({ path: `${outPrefix}-final.png` });
console.log('=== console output ===');
console.log(logs.slice(-80).join('\n'));
fs.writeFileSync(`${outPrefix}-console.txt`, logs.join('\n'));

await browser.close();
console.log('done');
