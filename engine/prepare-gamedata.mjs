// 把 NEKOPARA vol.1 的解包资源整理成可挂载到 WASM 虚拟 FS 的目录结构。
// 脚本文件保留 UTF-16LE 编码（TJS2 的 tjs_char 是 char16_t，原生支持）。
// 用法: node prepare-gamedata.mjs <extractDir> <outDir>
import fs from 'node:fs';
import path from 'node:path';

const extractDir = process.argv[2] || 'E:/nekoparavol1-web/extract';
const outDir = process.argv[3] || 'E:/nekoparavol1-web/engine/gamedata';

const SCRIPT_EXT = new Set(['.tjs', '.ks', '.ks.scn', '.func', '.txt', '.ini', '.csv']);
const BINARY_EXT = new Set(['.png', '.ogg', '.bmp', '.ttf', '.otf', '.cur', '.asd', '.wmv', '.psb', '.mstand', '.sli', '.stage', '.dat']);

let copied = 0, bytes = 0;
const byExt = new Map();

function walk(dir, rel = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const src = path.join(dir, e.name);
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) { walk(src, r); continue; }
    const ext = path.extname(e.name).toLowerCase();
    // 排除体积巨大的 PSB 模型与视频（后续走 E-mote / 视频层单独处理）
    if (ext === '.psb' || ext === '.wmv') continue;
    const dst = path.join(outDir, r);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    copied++;
    const st = fs.statSync(dst);
    bytes += st.size;
    byExt.set(ext, (byExt.get(ext) || 0) + 1);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
walk(path.join(extractDir, 'data'));

// Web 版 startup.tjs：移除 cxdec 授权校验，并在初始化前注入 polyfill。
// 必须是 UTF-16LE + BOM（TJS2 解析器要求）。
// polyfill 需在 system/Initialize.tjs 之前加载：KAG 运行时初始化时就会
// 引用 win32dialog、Win32 常量等原生组件。此时 auto path 尚未注册，
// 因此直接按相对路径 execStorage，不做 isExistentStorage 判断。
// polyfill 直接内联进 startup.tjs：此时 auto path 尚未注册，
// 按相对路径 execStorage 找不到文件。
const polySrcDir = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\//, '')), 'polyfill');
const polyFiles = ['win32-constants.tjs', 'win32dialog.tjs', 'kagparser.tjs', 'menuitem.tjs', 'system-addfont.tjs'];
const polyText = polyFiles.map(f => {
  const t = fs.readFileSync(path.join(polySrcDir, f), 'utf8').replace(/^\uFEFF/, '');
  return '// ---- polyfill/' + f + ' ----\n' + t;
}).join('\n\n');

// polyfill 内联进 system/Initialize.tjs 的开头。
// startup.tjs 由引擎直接加载，内容不受我们控制；
// 而 Initialize.tjs 一定会被执行（startup.tjs 显式调用它），
// 因此把 polyfill 放在这里可以确保它在任何游戏脚本之前生效。
const initPath = path.join(outDir, 'system', 'Initialize.tjs');
const initRaw = fs.readFileSync(initPath);
const initText = (initRaw[0] === 0xFF && initRaw[1] === 0xFE)
  ? new TextDecoder('utf-16le').decode(initRaw.subarray(2))
  : new TextDecoder('utf-8').decode(initRaw);
const initBody = [
  '// ---- Web 移植 polyfill ----',
  polyText,
  'global.WIN32DialogInstallTemplateClasses();',
  '// ---- end polyfill ----',
  initText.replace(/^\uFEFF/, ''),
].join('\n');
fs.writeFileSync(initPath,
  Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(initBody, 'utf16le')]));

const startup = [
  'Scripts.execStorage("system/Initialize.tjs");',
  ''
].join('\n');
fs.writeFileSync(path.join(outDir, 'startup.tjs'),
  Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(startup, 'utf16le')]));

// 复制 polyfill 目录。
// TJS2 脚本必须是 UTF-16LE + BOM，否则解析器报 "Syntax error"。
const polySrc = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\//, '')), 'polyfill');
const polyDir = path.join(outDir, 'polyfill');
fs.mkdirSync(polyDir, { recursive: true });
for (const f of fs.readdirSync(polySrc)) {
  const src = path.join(polySrc, f);
  const dst = path.join(polyDir, f);
  if (f.endsWith('.tjs')) {
    const text = fs.readFileSync(src, 'utf8').replace(/^\uFEFF/, '');
    const buf = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]);
    fs.writeFileSync(dst, buf);
    bytes += buf.length;
  } else {
    fs.copyFileSync(src, dst);
    bytes += fs.statSync(dst).size;
  }
  copied++;
}

console.log(`copied ${copied} files, ${(bytes / 1048576).toFixed(1)} MiB -> ${outDir}`);
console.log('top extensions:', [...byExt.entries()].sort((a,b)=>b[1]-a[1]).slice(0,10)
  .map(([k,v]) => `${k}:${v}`).join(' '));
