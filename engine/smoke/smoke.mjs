import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const wasmDir = 'E:/nekoparavol1-web/.krkrsdl2-real/build-wasm';
const glue = fs.readFileSync(path.join(wasmDir, 'krkrsdl2.js'), 'utf8');
const wasmBinary = fs.readFileSync(path.join(wasmDir, 'krkrsdl2.wasm'));

const mod = { exports: {} };
const fn = new Function('module', 'exports', 'require', '__dirname', '__filename',
  glue + '\nmodule.exports = typeof instantiate_krkrsdl2_module !== "undefined" ? instantiate_krkrsdl2_module : module.exports;');
fn(mod, mod.exports, require, wasmDir, path.join(wasmDir, 'krkrsdl2.js'));
const instantiate = mod.exports;

const logs = [];
const startupTjs = fs.readFileSync('startup.tjs');

const Module = {
  arguments: ['/libsdl/krkrsdl2/'],
  canvas: undefined,
  locateFile: (p) => path.join(wasmDir, p),
  print: (s) => logs.push(String(s)),
  printErr: (s) => logs.push('ERR ' + String(s)),
  // startup.tjs 必须在引擎 main() 运行前就位
  preRun: [function () {
    // 引擎的数据根是 SDL_GetBasePath()，浏览器下映射到 /libsdl/krkrsdl2
    for (const d of ['/libsdl', '/libsdl/krkrsdl2']) {
      try { Module.FS.mkdir(d); } catch (e) {}
    }
    try {
      Module.FS.writeFile('/libsdl/krkrsdl2/startup.tjs', startupTjs);
      console.log('[smoke] startup.tjs staged into /libsdl/krkrsdl2');
    } catch (e) { console.log('[smoke] stage failed:', e.message); }
  }],
  onRuntimeInitialized() {
    console.log('[smoke] runtime initialized');
  },
  onAbort(msg) { console.log('[smoke] ABORT', msg); }
};

Module.wasmBinary = wasmBinary;
globalThis.Module = Module;   // 引擎内部通过全局 Module 访问运行时
// Node 环境没有浏览器 API，给出最小 shim 以便推进引擎初始化
globalThis.alert = (m) => { logs.push('ALERT ' + m); console.log('[smoke] ALERT:', String(m).slice(0,300)); };
globalThis.confirm = () => true;
globalThis.prompt = () => null;
globalThis.document = globalThis.document || {
  createElement: () => ({ getContext: () => null, style: {}, addEventListener() {}, width: 1280, height: 720 }),
  addEventListener() {},
  body: { appendChild() {}, style: {} },
  documentElement: { style: {} },
};
globalThis.window = globalThis.window || globalThis;
const inst = await instantiate(Module);

// 给引擎一点时间跑 main()
await new Promise(r => setTimeout(r, 2500));

console.log('--- engine log ---');
for (const l of logs.slice(0, 40)) console.log('  ' + l);

console.log('--- evalTJS probes ---');
for (const expr of ['(1+2)*3', 'typeof Debug', '"str-ok"', 'typeof kag']) {
  try {
    const r = Module.evalTJS(expr);
    console.log('  evalTJS(' + expr + ') =', JSON.stringify(r));
  } catch (e) {
    console.log('  evalTJS(' + expr + ') error:', String(e.message).slice(0, 200));
  }
}
process.exit(0);
