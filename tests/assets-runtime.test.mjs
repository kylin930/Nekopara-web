import test from 'node:test';
import assert from 'node:assert/strict';
import {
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

function makeFetch(index, packs, forceRange = false) {
  const requests = [];
  const fetchImpl = async (url, opts = {}) => {
    requests.push({ url, range: opts.headers?.Range || null });
    const name = url.split('/').pop();
    if (name === 'index.json') {
      return { ok: true, status: 200, json: async () => index };
    }
    const buf = packs.get(name);
    if (!buf) return { ok: false, status: 404 };
    const range = opts.headers?.Range;
    if (!range && forceRange) {
      // 0 字节文件无需 Range；模拟支持 Range 的服务器直接返回空 206
      return { ok: true, status: 206, arrayBuffer: async () => new ArrayBuffer(0) };
    }
    if (range) {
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
  const { fetchImpl, requests } = makeFetch(index, packs, true);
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
  assert.equal(loader.stats.prefetchedBytes, 22);
  assert.equal(loader.stats.rangeRequests, 3);
  assert.equal(loader.stats.fullPackFallbacks, 0);
  assert.ok(loader.stats.prefetchedBytes < loader.stats.totalBytes);
  assert.ok(requests.every(r => r.range === null || /^bytes=\d+-\d+$/.test(r.range)));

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

test('HTTP 200 无 Range 支持时退化为整包下载并正确切片', async () => {
  const index = makeIndex();
  const packs = packContents(index);
  const fetchImpl = async (url) => {
    const name = url.split('/').pop();
    if (name === 'index.json') return { ok: true, status: 200, json: async () => index };
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => packs.get(name).slice().buffer,
    };
  };
  const loader = createAssetLoader({ baseUrl: 'http://x/assets/', fetchImpl });
  await loader.loadIndex();
  const data = await loader.fetchRange(loader.fileMap.get('system/initialize.tjs'));
  assert.equal(data.length, 12);
  assert.deepEqual(Array.from(data), Array.from(packs.get('pack-000.bin').slice(10, 22)));
  assert.equal(loader.stats.fullPackFallbacks, 1);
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
  detector.dispose();
  assert.equal(fakeProto.drawArrays.toString().includes('markFrame'), false);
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
  const fetchImpl = async (url) => {
    const name = url.split('/').pop();
    if (name === 'index.json') return { ok: true, status: 200, json: async () => index };
    return { ok: true, status: 200, arrayBuffer: async () => packs.get(name).slice().buffer };
  };
  const syncCalls = [];
  const loader = createAssetLoader({
    baseUrl: 'http://x/assets/', fetchImpl,
    syncRequest: (a) => { syncCalls.push(a); return new Uint8Array(0); },
  });
  await loader.loadIndex();
  await loader.preloadBootFiles();
  const FS = createMockFS();
  mountLazyAssets(FS, loader);
  const img = FS.readFile('/libsdl/krkrsdl2/image/title.png');
  assert.equal(img.length, 8);
  assert.equal(syncCalls.length, 0, '同分片整包已缓存，无需再次同步请求');
  assert.ok(loader.stats.onDemandBytes >= 8);
});
