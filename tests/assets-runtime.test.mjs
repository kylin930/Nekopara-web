import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  coalesceRanges,
  createAssetLoader,
  mountLazyAssets,
  installFirstFrameDetector,
  isBootScript,
  syncXhrRange,
} from '../web/assets-runtime.mjs';

function makeIndex() {
  const files = [
    { path: 'startup.tjs', size: 10, pack: 'pack-000.bin', offset: 0 },
    { path: 'system/Initialize.tjs', size: 12, pack: 'pack-000.bin', offset: 10 },
    { path: 'image/title.png', size: 8, pack: 'pack-001.bin', offset: 0 },
    { path: 'sound/bgm.ogg', size: 6, pack: 'pack-001.bin', offset: 8 },
    { path: 'empty.txt', size: 0, pack: 'pack-001.bin', offset: 14 },
  ];
  return {
    schema: 1,
    format: 'nekopara-web-assets',
    packSize: 16,
    totalBytes: 36,
    packs: [
      { name: 'pack-000.bin', size: 22 },
      { name: 'pack-001.bin', size: 14 },
    ],
    files,
  };
}

function packContents(index) {
  const packs = new Map();
  for (const p of index.packs) packs.set(p.name, new Uint8Array(p.size));
  for (const f of index.files) {
    const bytes = Uint8Array.from({ length: f.size }, (_, i) => (f.path.charCodeAt(i % f.path.length) & 0xff));
    packs.get(f.pack).set(bytes, f.offset);
  }
  return packs;
}

// 模拟真实静态服务器：带 Range 且 allowRange 时返回 206，否则返回 200 整包。
// 无 Range 头的请求一律返回 200（包括空文件场景）。
function makeFetch(index, packs, { allowRange = true, delayMs = 0 } = {}) {
  const requests = [];
  const fetchImpl = async (url, opts = {}) => {
    requests.push({ url, range: opts.headers?.Range || null });
    if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
    const name = url.split('/').pop();
    if (name === 'index.json') {
      return { ok: true, status: 200, json: async () => index };
    }
    const buf = packs.get(name);
    if (!buf) return { ok: false, status: 404 };
    const range = opts.headers?.Range;
    if (range && allowRange) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!m) return { ok: false, status: 416 };
      const start = Number(m[1]), end = Number(m[2]);
      if (start >= buf.length || end >= buf.length) return { ok: false, status: 416 };
      return { ok: true, status: 206, arrayBuffer: async () => buf.slice(start, end + 1).buffer };
    }
    return { ok: true, status: 200, arrayBuffer: async () => buf.slice().buffer };
  };
  return { fetchImpl, requests };
}

// 最小 Emscripten MEMFS 模拟：保留目录树、createDataFile、getattr、stream_ops 语义
function createMockFS() {
  const fileNodeOps = {
    getattr(n) {
      return {
        mode: n.mode,
        size: n.usedBytes || 0,
        dev: 1, ino: n.id || 1, nlink: 1, uid: 0, gid: 0, rdev: 0,
        atime: new Date(0), mtime: new Date(0), ctime: new Date(0), blksize: 4096, blocks: 0,
      };
    },
  };
  const memfsRead = (stream, buffer, offset, length, position) => {
    const contents = stream.node.contents;
    if (position >= stream.node.usedBytes) return 0;
    const size = Math.min(stream.node.usedBytes - position, length);
    buffer.set(contents.subarray(position, position + size), offset);
    return size;
  };
  const root = {
    mode: 0o40777, contents: {}, node_ops: fileNodeOps, stream_ops: { read: memfsRead }, id: 1,
  };
  const getNode = (parts) => {
    let cur = root;
    for (const p of parts) {
      if (!cur.contents[p]) return null;
      cur = cur.contents[p];
    }
    return cur;
  };
  const ensureDir = (parts, mode) => {
    let cur = root;
    for (const p of parts) {
      if (!cur.contents[p]) {
        cur.contents[p] = {
          mode: mode || 0o40777, contents: {}, node_ops: fileNodeOps,
          stream_ops: { read: memfsRead }, parent: cur, name: p,
        };
      }
      cur = cur.contents[p];
    }
    return cur;
  };
  const FS = {
    mkdir(p, mode) {
      const parts = p.split('/').filter(Boolean);
      if (getNode(parts)) throw new Error('EEXIST');
      ensureDir(parts, mode);
    },
    createDataFile(parent, name, data) {
      const p = FS.lookupPath(parent).node;
      p.contents[name] = {
        mode: 0o100666, contents: data, usedBytes: data.length,
        node_ops: fileNodeOps, stream_ops: { read: memfsRead }, parent: p, name,
      };
    },
    chmod(p, mode) { FS.lookupPath(p).node.mode = mode; },
    lookupPath(p) {
      const node = getNode(p.split('/').filter(Boolean));
      if (!node) throw new Error('ENOENT ' + p);
      return { node };
    },
    stat(p) {
      const node = FS.lookupPath(p).node;
      return node.node_ops.getattr(node);
    },
    readFile(p) {
      const node = FS.lookupPath(p).node;
      const stream = { node, stream_ops: node.stream_ops, position: 0 };
      if (stream.stream_ops.open) stream.stream_ops.open(stream);
      const size = FS.stat(p).size;
      const buf = new Uint8Array(size);
      stream.stream_ops.read(stream, buf, 0, size, 0);
      return buf;
    },
  };
  return FS;
}

test('isBootScript 只选择脚本与配置，排除媒体和 PSB 场景', () => {
  assert.equal(isBootScript('startup.tjs'), true);
  assert.equal(isBootScript('system/Initialize.tjs'), true);
  assert.equal(isBootScript('main/#envinit.tjs#'), true);
  assert.equal(isBootScript('main/charvoice.csv'), true);
  assert.equal(isBootScript('scenario/start.ks'), true);
  assert.equal(isBootScript('scn/01_01.ks.scn'), false);
  assert.equal(isBootScript('image/title.png'), false);
  assert.equal(isBootScript('bgm/bgm_01.ogg'), false);
  assert.equal(isBootScript('main/GenJyuuGothicX-Heavy.ttf'), false);
});

test('loadIndex 校验索引结构并拒绝越界条目', async () => {
  const index = makeIndex();
  const packs = packContents(index);
  const { fetchImpl } = makeFetch(index, packs);
  const loader = createAssetLoader({ baseUrl: 'http://127.0.0.1:8765/assets/', fetchImpl });
  await loader.loadIndex();
  assert.equal(loader.stats.totalFiles, 5);
  assert.equal(loader.stats.packCount, 2);

  const bad = makeIndex();
  const badPacks = packContents(bad);
  bad.files[0].offset = 999;
  const { fetchImpl: badFetch } = makeFetch(bad, badPacks);
  const badLoader = createAssetLoader({ baseUrl: 'http://x/assets/', fetchImpl: badFetch });
  await assert.rejects(() => badLoader.loadIndex(), /越界/);
});

test('预取仅加载启动脚本，媒体文件在 open 时按需 Range 读取', async () => {
  const index = makeIndex();
  const packs = packContents(index);
  const { fetchImpl, requests } = makeFetch(index, packs);
  const syncCalls = [];
  const loader = createAssetLoader({
    baseUrl: 'http://127.0.0.1:8765/assets/',
    fetchImpl,
    syncRequest: (args) => {
      syncCalls.push(args);
      const buf = packs.get(args.pack);
      return buf.slice(args.offset, args.offset + args.size);
    },
  });
  await loader.loadIndex();
  const pre = await loader.preloadBootFiles();
  assert.equal(pre.files, 3); // startup.tjs, system/Initialize.tjs, empty.txt
  assert.equal(pre.ranges, 1); // 同分片相邻脚本合并为 1 次 Range
  assert.equal(loader.stats.prefetchRanges, 1);
  assert.equal(loader.stats.prefetchedBytes, 22);
  assert.equal(loader.stats.rangeRequests, 1);
  assert.equal(loader.stats.fullPackFallbacks, 0);
  assert.ok(loader.stats.prefetchedBytes < loader.stats.totalBytes);
  assert.ok(requests.every(r => r.url.endsWith('index.json') || /^bytes=\d+-\d+$/.test(r.range)));
  assert.deepEqual(Array.from(loader.getPrefetched('startup.tjs')),
    Array.from(packs.get('pack-000.bin').slice(0, 10)));
  assert.deepEqual(Array.from(loader.getPrefetched('system/Initialize.tjs')),
    Array.from(packs.get('pack-000.bin').slice(10, 22)));
  assert.equal(loader.getPrefetched('empty.txt').length, 0);

  const FS = createMockFS();
  const { mounted, failures } = mountLazyAssets(FS, loader, { root: '/libsdl/krkrsdl2' });
  assert.equal(mounted, 5);
  assert.equal(failures.length, 0);
  assert.equal(FS.stat('/libsdl/krkrsdl2/image/title.png').size, 8);
  // 预取过的文件不再触发同步请求
  assert.equal(FS.readFile('/libsdl/krkrsdl2/startup.tjs').length, 10);
  assert.equal(syncCalls.length, 0);
  // 首次读未预取的图片：只请求该文件的 Range，不下载整包
  const img = FS.readFile('/libsdl/krkrsdl2/image/title.png');
  assert.equal(img.length, 8);
  assert.deepEqual(Array.from(img), Array.from(packs.get('pack-001.bin').slice(0, 8)));
  assert.equal(syncCalls.length, 1);
  assert.equal(syncCalls[0].offset, 0);
  assert.equal(syncCalls[0].size, 8);
  assert.equal(syncCalls[0].pack, 'pack-001.bin');
  // 重复读取命中节点缓存
  FS.readFile('/libsdl/krkrsdl2/image/title.png');
  assert.equal(syncCalls.length, 1);
  // 音频只读自己的字节段
  const bgm = FS.readFile('/libsdl/krkrsdl2/sound/bgm.ogg');
  assert.equal(bgm.length, 6);
  assert.equal(syncCalls[1].offset, 8);
  assert.equal(syncCalls[1].size, 6);
});

test('HTTP 200 无 Range 支持时退化为整包下载，后续文件复用缓存', async () => {
  const index = makeIndex();
  const packs = packContents(index);
  const { fetchImpl, requests } = makeFetch(index, packs, { allowRange: false });
  const loader = createAssetLoader({ baseUrl: 'http://x/assets/', fetchImpl });
  await loader.loadIndex();
  const data = await loader.fetchRange(loader.fileMap.get('system/initialize.tjs'));
  assert.equal(data.length, 12);
  assert.deepEqual(Array.from(data), Array.from(packs.get('pack-000.bin').slice(10, 22)));
  assert.equal(loader.stats.fullPackFallbacks, 1);
  assert.equal(requests.filter(r => !r.url.endsWith('index.json')).length, 1, '首次请求只针对该分片');

  const next = await loader.fetchRange(loader.fileMap.get('startup.tjs'));
  assert.deepEqual(Array.from(next), Array.from(packs.get('pack-000.bin').slice(0, 10)));
  assert.equal(loader.stats.fullPackFallbacks, 1);
  assert.equal(loader.stats.cacheHits, 1);
  assert.equal(requests.filter(r => !r.url.endsWith('index.json')).length, 1,
    '同一分片后续文件直接命中缓存，不重复下载');
});

test('空文件直接返回空 Uint8Array 且不发起任何网络请求', async () => {
  const index = makeIndex();
  const packs = packContents(index);
  const { fetchImpl, requests } = makeFetch(index, packs); // 无 Range 头时按真实服务器返回 200
  const loader = createAssetLoader({ baseUrl: 'http://x/assets/', fetchImpl });
  await loader.loadIndex();
  const before = requests.length;
  const data = await loader.fetchRange(loader.fileMap.get('empty.txt'));
  assert.ok(data instanceof Uint8Array);
  assert.equal(data.length, 0);
  assert.equal(requests.length, before, 'size=0 不应触发任何网络请求');
  assert.equal(loader.stats.rangeRequests, 0);
  assert.equal(loader.stats.fullPackFallbacks, 0);
});

test('多个启动文件共用同一分片且服务器不支持 Range 时只下载一次整包', async () => {
  const index = makeIndex();
  const packs = packContents(index);
  const { fetchImpl, requests } = makeFetch(index, packs, { allowRange: false });
  const loader = createAssetLoader({ baseUrl: 'http://x/assets/', fetchImpl });
  await loader.loadIndex();
  const pre = await loader.preloadBootFiles();
  assert.equal(pre.files, 3);
  assert.equal(pre.ranges, 1, '仅 pack-000.bin 有非空启动文件');
  assert.equal(requests.filter(r => !r.url.endsWith('index.json')).length, 1);
  assert.equal(loader.stats.fullPackFallbacks, 1);
  assert.deepEqual(Array.from(loader.getPrefetched('startup.tjs')),
    Array.from(packs.get('pack-000.bin').slice(0, 10)));
  assert.deepEqual(Array.from(loader.getPrefetched('system/Initialize.tjs')),
    Array.from(packs.get('pack-000.bin').slice(10, 22)));
  assert.equal(loader.getPrefetched('empty.txt').length, 0);
});

test('同步并发 fetchRange 对同一分片去重，仅下载一次整包', async () => {
  const index = makeIndex();
  const packs = packContents(index);
  const { fetchImpl, requests } = makeFetch(index, packs, { allowRange: false, delayMs: 10 });
  const loader = createAssetLoader({ baseUrl: 'http://x/assets/', fetchImpl });
  await loader.loadIndex();
  const metas = [
    loader.fileMap.get('startup.tjs'),
    loader.fileMap.get('system/initialize.tjs'),
    loader.fileMap.get('image/title.png'),
    loader.fileMap.get('sound/bgm.ogg'),
  ];
  const results = await Promise.all(metas.map(m => loader.fetchRange(m)));
  assert.equal(requests.length, 3, 'index.json + 两个分片各一次整包请求');
  assert.equal(requests.filter(r => !r.url.endsWith('index.json')).length, 2);
  assert.equal(loader.stats.fullPackFallbacks, 2);
  assert.ok(loader.stats.inflightDedups >= 2, '并发调用命中分片级进行中缓存');
  for (let i = 0; i < metas.length; i++) {
    const m = metas[i];
    assert.deepEqual(Array.from(results[i]),
      Array.from(packs.get(m.pack).slice(m.offset, m.offset + m.size)));
  }
});

test('并发 Range 请求不会错误复用其他文件的 206 片段', async () => {
  const index = makeIndex();
  const packs = packContents(index);
  const { fetchImpl, requests } = makeFetch(index, packs, { delayMs: 10 });
  const loader = createAssetLoader({ baseUrl: 'http://x/assets/', fetchImpl });
  await loader.loadIndex();
  const metas = [loader.fileMap.get('image/title.png'), loader.fileMap.get('sound/bgm.ogg')];
  const results = await Promise.all(metas.map(m => loader.fetchRange(m)));
  for (let i = 0; i < metas.length; i++) {
    const m = metas[i];
    assert.deepEqual(Array.from(results[i]),
      Array.from(packs.get(m.pack).slice(m.offset, m.offset + m.size)));
  }
  assert.equal(requests.filter(r => r.range).length, 2, '不同区间各自请求 Range');
  assert.equal(loader.stats.rangeRequests, 2);
  assert.equal(loader.stats.fullPackFallbacks, 0);
});

test('coalesceRanges 与 preloadBootFiles 合并相邻区间，避免 307 次细碎 Range', () => {
  const index = makeIndex();
  const extraFiles = [];
  for (let i = 0; i < 20; i++) {
    extraFiles.push({
      path: `script/${i}.tjs`, pack: 'pack-002.bin',
      offset: i * 100, size: 40,
    });
  }
  const ranges = coalesceRanges(extraFiles, { maxGap: 65536 });
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].offset, 0);
  assert.equal(ranges[0].size, 19 * 100 + 40);
  assert.equal(ranges[0].files.length, 20);

  // 超过 maxGap 的区间必须拆开，且绝不会扩展为整包
  const far = [
    { path: 'a.tjs', pack: 'p.bin', offset: 0, size: 10 },
    { path: 'b.tjs', pack: 'p.bin', offset: 200000, size: 10 },
  ];
  assert.equal(coalesceRanges(far, { maxGap: 65536 }).length, 2);
  assert.equal(coalesceRanges(far, { maxGap: 0 }).length, 2);
});

test('首帧检测器只响应目标 canvas 的绘制，并能清理挂钩', () => {
  const fakeProto = { drawElements() {}, drawArrays() {} };
  const otherCanvas = {};
  const targetCanvas = {};
  let firstFrames = 0;
  const detector = installFirstFrameDetector(targetCanvas, {
    glProtos: [{ prototype: fakeProto }],
    raf: (fn) => fn(),
    onFirstFrame: () => firstFrames++,
    timeoutMs: 0,
  });
  fakeProto.drawElements.call({ canvas: otherCanvas });
  assert.equal(firstFrames, 0);
  fakeProto.drawArrays.call({ canvas: targetCanvas });
  assert.equal(firstFrames, 1);
  assert.equal(detector.completed, true);
  assert.equal(detector.frameCount, 1);
  assert.equal(detector.disposed, true, '首帧命中时内部已清理');
  detector.dispose(); // 重复调用必须安全
  assert.equal(fakeProto.drawArrays.toString().includes('markFrame'), false);
  fakeProto.drawElements.call({ canvas: targetCanvas });
  assert.equal(firstFrames, 1, '重复 dispose 后仍不触发重复回调');
});

test('首帧超过 45 秒才出现：超时仅更新提示，迟到的首帧仍被检测', () => {
  const fakeProto = { drawElements() {}, drawArrays() {} };
  const targetCanvas = {};
  let timeouts = 0;
  let firstFrames = 0;
  let timerCb = null;
  let scheduledMs = 0;
  let cleared = 0;

  const detector = installFirstFrameDetector(targetCanvas, {
    glProtos: [{ prototype: fakeProto }],
    raf: (fn) => fn(),
    timeoutMs: 45000,
    onTimeout: () => { timeouts++; },
    onFirstFrame: () => { firstFrames++; },
    setTimeoutFn: (cb, ms) => { timerCb = cb; scheduledMs = ms; return 1; },
    clearTimeoutFn: () => { cleared++; timerCb = null; },
  });

  assert.equal(scheduledMs, 45000);
  // 模拟 45 秒到时仍无绘制
  timerCb();
  assert.equal(timeouts, 1);
  assert.equal(detector.timedOut, true);
  assert.equal(detector.completed, false);
  assert.equal(fakeProto.drawArrays.toString().includes('markFrame'), true,
    '超时不能移除 WebGL 绘制钩子');

  // 超时后其他 canvas 的绘制仍应被忽略
  fakeProto.drawElements.call({ canvas: {} });
  assert.equal(firstFrames, 0);

  // 迟到的首帧出现
  fakeProto.drawArrays.call({ canvas: targetCanvas });
  assert.equal(firstFrames, 1);
  assert.equal(detector.completed, true);
  assert.equal(detector.frameCount, 1);
  assert.equal(cleared, 1, '首帧时定时器被清理');
  assert.equal(fakeProto.drawArrays.toString().includes('markFrame'), false,
    '首帧检测到后正常清理钩子');
  assert.equal(detector.disposed, true);
});

test('引擎 abort 后 dispose 清理钩子与定时器，迟到 draw 不触发首帧成功回调', () => {
  const fakeProto = { drawElements() {}, drawArrays() {} };
  const targetCanvas = {};
  let firstFrames = 0;
  let timeouts = 0;
  let timerCb = null;
  let clearCalls = 0;

  const detector = installFirstFrameDetector(targetCanvas, {
    glProtos: [{ prototype: fakeProto }],
    raf: (fn) => fn(),
    timeoutMs: 45000,
    onTimeout: () => { timeouts++; },
    onFirstFrame: () => { firstFrames++; },
    setTimeoutFn: (cb) => { timerCb = cb; return 1; },
    clearTimeoutFn: () => { clearCalls++; timerCb = null; },
  });
  assert.equal(detector.disposed, false);
  assert.equal(typeof timerCb, 'function');
  assert.equal(fakeProto.drawArrays.toString().includes('markFrame'), true);

  // 模拟 web/index.html 的 onAbort：主动调用 dispose（可重复调用）
  detector.dispose();
  detector.dispose();
  assert.equal(detector.disposed, true);
  assert.equal(clearCalls, 1, '定时器仅清理一次');
  assert.equal(timerCb, null);
  assert.equal(fakeProto.drawArrays.toString().includes('markFrame'), false,
    'WebGL 绘制钩子已移除');
  assert.equal(fakeProto.drawElements.toString().includes('markFrame'), false);

  // abort 后即使引擎仍发起迟到的 draw 调用，也不能触发首帧成功回调
  fakeProto.drawElements.call({ canvas: targetCanvas });
  fakeProto.drawArrays.call({ canvas: targetCanvas });
  assert.equal(firstFrames, 0);
  assert.equal(detector.completed, false);
  assert.equal(detector.frameCount, 0);
});

test('web/index.html 的 onAbort 主动清理首帧检测器', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const match = /onAbort:\s*\(([^)]*)\)\s*=>\s*\{([\s\S]*?)\n\s*\}/.exec(html);
  assert.ok(match, '应能定位 onAbort 处理函数');
  assert.match(match[2], /frameDetector\.dispose\(\)/, 'onAbort 必须调用 frameDetector.dispose()');
});

test('syncXhrRange 使用 x-user-defined 编码并正确处理 206/200 响应', () => {
  const orig = globalThis.XMLHttpRequest;
  const calls = [];
  let nextStatus = 206;
  let nextText = '\xff\xfe\x53\x00';
  globalThis.XMLHttpRequest = class {
    constructor() { this.status = 0; this.responseText = ''; }
    open(method, url, async) { calls.push({ method, url, async }); }
    overrideMimeType(mime) { calls[calls.length - 1].mime = mime; }
    setRequestHeader(k, v) { calls[calls.length - 1].range = v; }
    send() { this.status = nextStatus; this.responseText = nextText; }
  };
  try {
    const stats = { rangeRequests: 0, fullPackFallbacks: 0, onDemandFiles: 0, onDemandBytes: 0 };
    const cache = new Map();
    const bytes = syncXhrRange({
      url: 'http://x/assets/pack-000.bin', offset: 10, size: 4,
      pack: 'pack-000.bin', path: 'startup.tjs', fullPackCache: cache, stats,
    });
    assert.deepEqual(Array.from(bytes), [0xff, 0xfe, 0x53, 0x00]);
    assert.equal(calls[0].async, false);
    assert.equal(calls[0].range, 'bytes=10-13');
    assert.equal(calls[0].mime, 'text/plain; charset=x-user-defined');
    assert.equal(stats.rangeRequests, 1);
    assert.equal(stats.onDemandFiles, 1);

    nextStatus = 200;
    nextText = '0123456789abcdefghij'; // 20 字节
    const fallback = syncXhrRange({
      url: 'http://x/assets/pack-001.bin', offset: 12, size: 4,
      pack: 'pack-001.bin', path: 'image/a.png', fullPackCache: cache, stats,
    });
    assert.equal(fallback[0], 0x63); // 'c'
    assert.equal(fallback.length, 4);
    assert.equal(stats.fullPackFallbacks, 1);
    assert.equal(cache.get('pack-001.bin').byteLength, 20);
  } finally {
    globalThis.XMLHttpRequest = orig;
  }
});

test('整包降级缓存被同分片后续按需读取复用', async () => {
  const index = makeIndex();
  const packs = packContents(index);
  const { fetchImpl } = makeFetch(index, packs, { allowRange: false });
  const syncCalls = [];
  const loader = createAssetLoader({
    baseUrl: 'http://x/assets/', fetchImpl,
    syncRequest: (a) => { syncCalls.push(a); return new Uint8Array(0); },
  });
  await loader.loadIndex();
  await loader.preloadBootFiles();
  // 对 pack-001.bin 的一次按需读取触发 200 整包降级并缓存
  const primed = await loader.fetchRange(loader.fileMap.get('image/title.png'));
  assert.equal(primed.length, 8);
  assert.equal(loader.stats.fullPackFallbacks, 2, 'pack-000 与 pack-001 各发生一次整包降级');
  const FS = createMockFS();
  mountLazyAssets(FS, loader);
  const img = FS.readFile('/libsdl/krkrsdl2/image/title.png');
  assert.equal(img.length, 8);
  const bgm = FS.readFile('/libsdl/krkrsdl2/sound/bgm.ogg');
  assert.equal(bgm.length, 6);
  assert.equal(syncCalls.length, 0, '同分片整包已缓存，无需再次同步请求');
  assert.ok(loader.stats.onDemandBytes >= 14);
});
