// 用真实的 NEKOPARA vol.1 资源启动 WASM 引擎，验证 TJS2/KAG 运行时与剧情加载。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const wasmDir = 'E:/nekoparavol1-web/.krkrsdl2-real/build-wasm';
const gameDir = 'E:/nekoparavol1-web/engine/gamedata';

const glue = fs.readFileSync(path.join(wasmDir, 'krkrsdl2.js'), 'utf8');
const wasmBinary = fs.readFileSync(path.join(wasmDir, 'krkrsdl2.wasm'));

const mod = { exports: {} };
const fn = new Function('module', 'exports', 'require', '__dirname', '__filename',
  glue + '\nmodule.exports = typeof instantiate_krkrsdl2_module !== "undefined" ? instantiate_krkrsdl2_module : module.exports;');
fn(mod, mod.exports, require, wasmDir, path.join(wasmDir, 'krkrsdl2.js'));
const instantiate = mod.exports;

const logs = [];
const alerts = [];

function collect(dir, rel = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const src = path.join(dir, e.name);
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) { collect(src, r); continue; }
    return null; // placeholder
  }
}

const Module = {
  arguments: ['/libsdl/krkrsdl2/'],
  canvas: undefined,
  locateFile: (p) => path.join(wasmDir, p),
  print: (s) => logs.push(String(s)),
  printErr: (s) => logs.push('ERR ' + String(s)),
  preRun: [function () {
    for (const d of ['/libsdl', '/libsdl/krkrsdl2']) {
      try { Module.FS.mkdir(d); } catch (e) {}
    }
    // 递归挂载真实游戏数据
    let n = 0;
    const walk = (dir, vpath) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const src = path.join(dir, e.name);
        const vp = vpath + '/' + e.name;
        if (e.isDirectory()) {
          try { Module.FS.mkdir(vp); } catch (err) {}
          walk(src, vp);
        } else {
          try { Module.FS.writeFile(vp, fs.readFileSync(src)); n++; } catch (err) {}
        }
      }
    };
    walk(gameDir, '/libsdl/krkrsdl2');
    console.log('[test] mounted files:', n);
  }],
  onRuntimeInitialized() { console.log('[test] runtime initialized'); },
  onAbort(msg) { console.log('[test] ABORT', msg); }
};

Module.wasmBinary = wasmBinary;
globalThis.Module = Module;
globalThis.alert = (m) => { alerts.push(String(m)); console.log('[test] ALERT:', String(m).slice(0, 500)); };
globalThis.confirm = () => true;
globalThis.prompt = () => null;
globalThis.document = globalThis.document || {
  createElement: () => ({ getContext: () => null, style: {}, addEventListener() {}, width: 1280, height: 720 }),
  addEventListener() {},
  body: { appendChild() {}, style: {} },
  documentElement: { style: {} },
};
globalThis.window = globalThis.window || globalThis;

await instantiate(Module);
await new Promise(r => setTimeout(r, 6000));

console.log('=== engine log (last 60) ===');
for (const l of logs.slice(-60)) console.log('  ' + l);

console.log('=== probes ===');
for (const expr of [
  'typeof kag',
  'typeof Storages.isExistentDirectory',
  'typeof Storages.dirlist',
  'typeof Storages.addAutoPath',
  'typeof Plugins',
  'typeof Scripts',
  'typeof Storages',
  'Storages.isExistentStorage("system/Initialize.tjs")',
  'Storages.isExistentStorage("scn/01_01.ks.scn")',
  'Storages.isExistentStorage("image/title_bg.png")',
  'typeof global.kag !== "undefined" && global.kag ? kag.conductor.curStorage : "no-kag"',
]) {
  try {
    console.log('  ' + expr + ' => ' + JSON.stringify(Module.evalTJS(expr)));
  } catch (e) {
    console.log('  ' + expr + ' => ERROR ' + String(e.message).slice(0, 160));
  }
}
process.exit(0);
