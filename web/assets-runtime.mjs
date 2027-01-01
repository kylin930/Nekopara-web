// 按需资源运行时：索引解析、HTTP Range 读取、Emscripten MEMFS 惰性节点与首帧检测。
//
// 设计要点：
//   1. Emscripten 的 FS API 是同步的，所以无法在 stream_ops.read 里 await fetch。
//   2. 启动阶段只异步预取脚本/配置类文件（约 7 MiB），其余媒体文件在引擎
//      真正 open() 时通过同步 XMLHttpRequest + Range 只取该文件对应的字节段。
//   3. 索引文件以 MEMFS 占位节点暴露，保留 MEMFS 原生目录树、getattr/read 与
//      写文件能力（引擎会写 nekopara-error.log 等日志），仅在 open() 时惰性补齐 contents。
//   4. 所有请求与缓存行为可通过 stats 观测，便于测试验证"非全量下载"。

export const SCRIPT_EXTENSIONS = new Set([
  '.tjs', '.ks', '.func', '.csv', '.ini', '.txt', '.asd', '.stage', '.sli'
]);

export function isBootScript(path) {
  const lower = path.toLowerCase();
  // 编辑器的备份文件 "#envinit.tjs#" 之类同样是脚本，保留
  if (lower.endsWith('#')) return true;
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return false;
  const ext = lower.slice(dot);
  // ".ks.scn" 是 PSB 场景容器，不是普通启动脚本，留到按需读取
  return SCRIPT_EXTENSIONS.has(ext) && ext !== '.scn';
}

// 按分片把相邻/重叠的区间合并成少量 Range 请求；maxGap 控制允许跨越的最大空隙字节数。
// 只合并索引文件的真实区间，不会把整个分片拉下来。
export function coalesceRanges(files, { maxGap = 65536 } = {}) {
  const byPack = new Map();
  for (const f of files) {
    if (f.size === 0) continue;
    if (!byPack.has(f.pack)) byPack.set(f.pack, []);
    byPack.get(f.pack).push(f);
  }
  const ranges = [];
  for (const [pack, items] of byPack) {
    items.sort((a, b) => a.offset - b.offset || a.size - b.size);
    let start = items[0].offset;
    let end = items[0].offset + items[0].size;
    let members = [items[0]];
    for (let i = 1; i < items.length; i++) {
      const f = items[i];
      const fEnd = f.offset + f.size;
      if (f.offset - end <= maxGap) {
        end = Math.max(end, fEnd);
        members.push(f);
      } else {
        ranges.push({ pack, offset: start, size: end - start, files: members });
        start = f.offset;
        end = fEnd;
        members = [f];
      }
    }
    ranges.push({ pack, offset: start, size: end - start, files: members });
  }
  ranges.sort((a, b) => a.pack.localeCompare(b.pack) || a.offset - b.offset);
  return ranges;
}

export function createAssetLoader({
  baseUrl,
  fetchImpl = globalThis.fetch,
  syncRequest = syncXhrRange,
  concurrency = 8,
} = {}) {
  if (!baseUrl) throw new Error('createAssetLoader requires baseUrl');
  const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
  const fileMap = new Map();
  const packSizes = new Map();
  const prefetched = new Map();
  const fullPackCache = new Map();
  const inflightPacks = new Map();
  let index = null;

  const stats = {
    totalFiles: 0,
    totalBytes: 0,
    packCount: 0,
    prefetchedFiles: 0,
    prefetchedBytes: 0,
    prefetchRanges: 0,
    onDemandFiles: 0,
    onDemandBytes: 0,
    rangeRequests: 0,
    fullPackFallbacks: 0,
    cacheHits: 0,
    inflightDedups: 0,
  };

  async function loadIndex() {
    const res = await fetchImpl(base + 'index.json', { cache: 'no-cache' });
    if (res.status === 404) throw new Error('缺少 assets/index.json，请先运行 npm run build:assets（HTTP 404）');
    if (!res.ok) throw new Error('无法载入资源索引 HTTP ' + res.status);
    const data = await res.json();
    if (data.schema !== 1 || data.format !== 'nekopara-web-assets' ||
        !Array.isArray(data.files) || !Array.isArray(data.packs)) {
      throw new Error('资源索引格式无效');
    }
    index = data;
    fileMap.clear();
    packSizes.clear();
    for (const p of data.packs) packSizes.set(p.name, p.size);
    for (const f of data.files) {
      if (!Number.isSafeInteger(f.size) || f.size < 0 ||
          !Number.isSafeInteger(f.offset) || f.offset < 0 ||
          !packSizes.has(f.pack)) {
        throw new Error('资源索引条目无效: ' + f.path);
      }
      if (f.offset + f.size > packSizes.get(f.pack)) {
        throw new Error('资源索引越界: ' + f.path);
      }
      fileMap.set(f.path.toLowerCase(), f);
    }
    stats.totalFiles = data.files.length;
    stats.totalBytes = data.totalBytes || data.files.reduce((s, f) => s + f.size, 0);
    stats.packCount = data.packs.length;
    return data;
  }

  function slicePack(buffer, meta, packName) {
    if (buffer.byteLength < meta.offset + meta.size) {
      throw new Error(`分片 ${packName} 数据不足: ${meta.path}`);
    }
    return new Uint8Array(buffer, meta.offset, meta.size);
  }

  async function fetchRange(meta) {
    // 空文件无需任何网络请求
    if (meta.size === 0) return new Uint8Array(0);
    // 整包降级缓存优先：同分片后续文件全部复用，不再发起请求
    const cached = fullPackCache.get(meta.pack);
    if (cached) {
      stats.cacheHits++;
      return slicePack(cached, meta, meta.pack);
    }
    // 分片级进行中请求缓存：同一分片的并发请求共享一次网络下载。
    // 若服务器支持 Range（206），该响应只属于发起请求，其余并发请求按各自区间继续。
    const url = base + meta.pack;
    let pending = inflightPacks.get(meta.pack);
    const isLeader = !pending;
    if (isLeader) {
      const owner = meta;
      pending = (async () => {
        const res = await fetchImpl(url, {
          headers: { Range: `bytes=${owner.offset}-${owner.offset + owner.size - 1}` },
          cache: 'no-cache',
        });
        if (res.status === 206) {
          stats.rangeRequests++;
          const buf = await res.arrayBuffer();
          if (buf.byteLength !== owner.size) {
            throw new Error(`Range 响应长度不符: ${owner.path} (${buf.byteLength} != ${owner.size})`);
          }
          return { range: buf };
        }
        if (res.status === 200) {
          // 服务器不支持 Range：退化为整包下载并缓存，供同分片后续请求复用
          stats.fullPackFallbacks++;
          const buf = await res.arrayBuffer();
          fullPackCache.set(owner.pack, buf);
          return { full: buf };
        }
        throw new Error(`读取 ${owner.pack} HTTP ${res.status}`);
      })();
      inflightPacks.set(meta.pack, pending);
      pending.catch(() => {}).finally(() => {
        if (inflightPacks.get(meta.pack) === pending) inflightPacks.delete(meta.pack);
      });
    } else {
      stats.inflightDedups++;
    }
    const outcome = await pending;
    if (outcome.full) return slicePack(outcome.full, meta, meta.pack);
    if (isLeader) return new Uint8Array(outcome.range);
    return fetchRange(meta);
  }

  // 同步 XHR 仅供 Emscripten 同步 FS 在 open() 时使用；只请求该文件的字节段。
  function readSync(meta) {
    if (meta.size === 0) return new Uint8Array(0);
    const cached = prefetched.get(meta.path.toLowerCase());
    if (cached) return cached;
    const wholePack = fullPackCache.get(meta.pack);
    if (wholePack && wholePack.byteLength >= meta.offset + meta.size) {
      stats.onDemandFiles++;
      stats.onDemandBytes += meta.size;
      return new Uint8Array(wholePack, meta.offset, meta.size);
    }
    return syncRequest({
      url: base + meta.pack,
      offset: meta.offset,
      size: meta.size,
      pack: meta.pack,
      path: meta.path,
      fullPackCache,
      stats,
    });
  }

  function getPrefetched(key) {
    return prefetched.get(key.toLowerCase()) || null;
  }

  async function preloadBootFiles(onProgress, { maxGap = 65536 } = {}) {
    if (!index) throw new Error('请先调用 loadIndex()');
    const bootFiles = index.files.filter(f => isBootScript(f.path));
    const ranges = coalesceRanges(bootFiles, { maxGap });
    let done = 0;
    let bytes = 0;
    let cursor = 0;
    const total = bootFiles.length;
    // 空文件直接就位，不占 Range 请求
    for (const f of bootFiles) {
      if (f.size !== 0) continue;
      prefetched.set(f.path.toLowerCase(), new Uint8Array(0));
      stats.prefetchedFiles++;
      done++;
      if (onProgress) onProgress({ done, total, bytes });
    }
    const workers = Array.from({ length: Math.min(concurrency, ranges.length) }, async () => {
      while (cursor < ranges.length) {
        const range = ranges[cursor++];
        const buf = await fetchRange({
          pack: range.pack,
          offset: range.offset,
          size: range.size,
          path: range.files[0].path,
        });
        stats.prefetchRanges++;
        for (const f of range.files) {
          const rel = f.offset - range.offset;
          prefetched.set(f.path.toLowerCase(), buf.subarray(rel, rel + f.size));
          stats.prefetchedFiles++;
          stats.prefetchedBytes += f.size;
          done++;
          bytes += f.size;
          if (onProgress) onProgress({ done, total, bytes });
        }
      }
    });
    await Promise.all(workers);
    return { files: done, bytes, ranges: ranges.length };
  }

  return {
    loadIndex,
    fetchRange,
    readSync,
    getPrefetched,
    preloadBootFiles,
    get index() { return index; },
    get fileMap() { return fileMap; },
    stats,
  };
}

// 默认同步 Range 请求实现（主线程 XMLHttpRequest，deprecated 但各主流浏览器仍支持）。
// 注意：Chrome/Firefox 禁止同步 XHR 设置 responseType，因此用 x-user-defined
// 编码让 responseText 逐字符保留 0x00-0xFF 原始字节，再转回 Uint8Array。
export function syncXhrRange({ url, offset, size, pack, path, fullPackCache, stats }) {
  const end = offset + size - 1;
  const xhr = new XMLHttpRequest();
  xhr.open('GET', url, false);
  xhr.overrideMimeType('text/plain; charset=x-user-defined');
  xhr.setRequestHeader('Range', `bytes=${offset}-${end}`);
  xhr.send(null);
  const toBytes = (text) => {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
    return out;
  };
  if (xhr.status === 206) {
    stats.rangeRequests++;
    const bytes = toBytes(xhr.responseText);
    if (bytes.length !== size) {
      throw new Error(`同步 Range 响应长度不符: ${path}`);
    }
    stats.onDemandFiles++;
    stats.onDemandBytes += size;
    return bytes;
  }
  if (xhr.status === 200) {
    stats.fullPackFallbacks++;
    const bytes = toBytes(xhr.responseText);
    if (bytes.length < offset + size) {
      throw new Error(`分片 ${pack} 数据不足: ${path}`);
    }
    fullPackCache.set(pack, bytes.buffer);
    stats.onDemandFiles++;
    stats.onDemandBytes += size;
    return bytes.subarray(offset, offset + size);
  }
  throw new Error(`读取 ${pack} HTTP ${xhr.status}: ${path}`);
}

// 在 MEMFS 中建立完整目录树，并把索引文件替换为惰性节点。
// 占位节点由 FS.createDataFile 创建，因此非索引文件（如引擎写日志）仍走原生 MEMFS。
export function mountLazyAssets(FS, loader, { root = '/libsdl/krkrsdl2' } = {}) {
  if (!FS || !loader || !loader.index) throw new Error('mountLazyAssets requires FS and loaded loader');
  const S_IFDIR = 0o040000;
  let acc = '';
  for (const seg of root.split('/').filter(Boolean)) {
    acc += '/' + seg;
    try { FS.mkdir(acc, S_IFDIR | 0o777); } catch (e) { /* 已存在 */ }
  }

  const failures = [];
  let mounted = 0;
  for (const meta of loader.index.files) {
    const full = root + '/' + meta.path;
    const slash = full.lastIndexOf('/');
    const parent = full.slice(0, slash);
    const name = full.slice(slash + 1);

    let dirAcc = '';
    for (const seg of parent.split('/').filter(Boolean)) {
      dirAcc += '/' + seg;
      try { FS.mkdir(dirAcc, S_IFDIR | 0o777); } catch (e) { /* 已存在 */ }
    }

    try {
      FS.createDataFile(parent, name, new Uint8Array(0), true, true, false);
      const node = FS.lookupPath(full).node;
      node.meta = meta;
      node.data = loader.getPrefetched(meta.path);
      // 关键：保持 node.usedBytes 与索引 size 一致，让 MEMFS 原生 getattr/fstat/stat
      // 全部返回正确大小；仅在 open() 时把 contents 指向已加载的字节，
      // read/llseek 继续复用 MEMFS 原生实现，避免引擎 fread 位置计算错乱。
      node.usedBytes = meta.size;
      if (node.data) node.contents = node.data;
      node.stream_ops = {
        ...node.stream_ops,
        open(stream) {
          if (!stream.node.data) stream.node.data = loader.readSync(meta);
          stream.node.contents = stream.node.data;
          stream.node.usedBytes = meta.size;
        },
      };
      mounted++;
    } catch (e) {
      failures.push({ path: meta.path, error: String(e && e.message || e) });
    }
  }
  return { mounted, failures };
}

// 通过挂钩 WebGL 绘制调用来确认引擎确实渲染了首帧，而不是凭固定延时隐藏加载界面。
export function installFirstFrameDetector(canvas, {
  onFirstFrame,
  onTimeout,
  timeoutMs = 45000,
  glProtos = [globalThis.WebGLRenderingContext, globalThis.WebGL2RenderingContext].filter(Boolean),
  raf = globalThis.requestAnimationFrame,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
} = {}) {
  const methods = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'];
  const hooks = [];
  let frames = 0;
  let done = false;
  let timedOut = false;
  let disposed = false;
  let timer = null;

  // 幂等：可重复调用（abort 与 catch 可能同时触发），首帧命中后也会调用
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    if (timer) { clearTimeoutFn(timer); timer = null; }
    for (const { proto, name, original, fn } of hooks) {
      if (proto[name] === fn) proto[name] = original;
    }
    hooks.length = 0;
  };

  const markFrame = () => {
    if (done) return;
    frames++;
    done = true;
    cleanup();
    const notify = () => { if (onFirstFrame) onFirstFrame(); };
    // 双 rAF：确保首帧已合成到屏幕后再撤掉加载遮罩
    if (raf) raf(() => raf(notify));
    else notify();
  };

  for (const proto of glProtos) {
    for (const name of methods) {
      const original = proto.prototype && proto.prototype[name];
      if (typeof original !== 'function') continue;
      const fn = function (...args) {
        const result = original.apply(this, args);
        if (this.canvas === canvas && !done) markFrame();
        return result;
      };
      hooks.push({ proto: proto.prototype, name, original, fn });
      proto.prototype[name] = fn;
    }
  }

  if (timeoutMs > 0) {
    timer = setTimeoutFn(() => {
      if (!done) {
        timedOut = true;
        // 只更新提示，绝不移除 WebGL 绘制钩子：迟到的首帧仍必须能被检测到
        if (onTimeout) onTimeout();
      }
    }, timeoutMs);
  }

  return {
    get frameCount() { return frames; },
    get completed() { return done; },
    get timedOut() { return timedOut; },
    get disposed() { return disposed; },
    dispose: cleanup,
  };
}
