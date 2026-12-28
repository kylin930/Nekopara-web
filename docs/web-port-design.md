# NEKOPARA vol.1 Web 移植（WebAssembly）技术设计方案

> 参考项目：`2CHariko/sabbat-web`（魔女的夜宴 Web 移植）
> 目标：让 NEKOPARA vol.1 在浏览器中以 WASM 运行，**开始界面沿用原版**，不采用参考项目的启动页。

---

## 0. 结论先行

参考项目的技术路线是 **Kirikiri SDL2（krkrsdl2）+ Emscripten → WASM**，NEKOPARA vol.1 恰好也是 KiriKiri 引擎（KAG EX 3.27 / Kirikiri Z 系），因此**路线可完全复用**，无需自研引擎。

但两者有一处根本差异，决定了工作量分布：

| | 魔女的夜宴（参考） | NEKOPARA vol.1（目标） |
|---|---|---|
| 引擎 | Kirikiri Z（k2compat 兼容层） | Kirikiri Z（k2compat 兼容层）✅ 同源 |
| 立绘 | PNG + 预渲染 pimg | **E-mote 3.0 PSB 三维模型实时渲染** ⚠️ |
| 场景脚本 | 引擎原生解析 | **PSB 容器（.ks.scn）** ⚠️ |
| 视频 | mp4 | **WMV** ⚠️ |
| 插件依赖 | 少量 | 34 个原生 DLL 引用面 |

**核心结论：**
1. 引擎层 → 直接用 krkrsdl2 编译 WASM，**零成本复用**
2. 资源层 → 参考项目的 gpack 分卷 + 浏览器本地挂载，**直接照搬**
3. 场景层 → PSB 解析，**已实测可行**（见 §4）
4. 立绘层 → E-mote 走 WebGL，**是最大风险点**，需 FreeMote SDK 适配

---

## 1. 已验证的事实基础

### 1.1 参考项目的真实技术栈（已拆解确认）

```
site/
├── index.html                  27KB 播放器外壳（Canvas + HUD + 触屏面板）
├── assets/
│   ├── 985536e8...js         338KB  Emscripten glue
│   ├── 08c1a6b5...wasm         11MB  ← 引擎本体
│   └── *.tjs              8 个       polyfill 补丁（启动脚本/CSV/文字渲染/转场/视频/KAGParser）
└── releases/v1.0.0/
    ├── runtime.js            18KB   引擎引导、主循环、错误捕获
    ├── resource-runtime.mjs  7KB    资源挂载 FS、场景预取
    ├── gpack.mjs             4.8KB  gpack 分卷格式（自有封装）
    ├── video.js              7.9KB  <video> 元素 → 引擎帧缓冲回灌
    └── ui-panel.js            24KB  触屏/设置面板
```

**决定性证据**：`985536e8...js` 首行为

```js
var instantiate_krkrsdl2_module = (() => { ...
```

而 krkrsdl2 上游 `CMakeLists.txt` 中写着：

```cmake
-sEXPORT_NAME="instantiate_krkrsdl2_module"
-sEXPORTED_RUNTIME_METHODS=['FS','IDBFS']
-sUSE_SDL=2
-lidbfs.js
-lopenal
--bind
```

**逐字一致** —— 参考项目就是把 krkrsdl2 用 Emscripten 编译成 WASM，然后在浏览器侧包了一层资源与 UI。

### 1.2 NEKOPARA vol.1 的引擎身份（已确认）

| 项 | 值 | 证据 |
|---|---|---|
| 引擎 | Kirikiri Z（KAG EX 3.27-dev.20070519） | `data/system/Initialize.tjs` |
| K2 兼容层 | `k2compat`（K2 类/函数 → KZ 兼容实现） | `data/k2compat/k2compat.tjs` 头注释 |
| 渲染 | DirectX 9 | `emotedriver.dll` → `d3dx9_43.dll`；`drawdeviceD3D.dll` |
| 立绘 | E-mote 3.0 PSB 实时渲染 | `emoteplayer.dll` / `psbfile.dll` / `.mstand` |
| 场景 | PSB 容器 `.ks.scn` | 文件魔数 `PSB\x00` |
| 语音 | OGG Vorbis | 2177 个 .ogg |
| 视频 | WMV（2 个，860MB） | `data/video/nekopara_{op,ed}.wmv` |

**这与参考项目同源**（都是 Kirikiri Z + k2compat），因此引擎可直接替换。

### 1.3 关键第三方组件的可用性（已逐一验证）

| 组件 | 来源 | 状态 |
|---|---|---|
| krkrsdl2 | github.com/krkrsdl2/krkrsdl2 | ✅ 已克隆，内置 Emscripten 构建配置 + SIMDe + SDL2 + FAudio + Opus |
| FreeMote SDK (E-mote) | github.com/Project-AZUSA/FreeMote-SDK | ✅ 已克隆，**WebGL/driver/emoteplayer.js 为 Emscripten 产物**，含 60+ C API |
| psbfile (PSB 解析) | github.com/number201724/psbfile | ✅ 已克隆并**本地编译实测通过** |
| Emscripten | 需安装 | 待装 |

**E-mote WebGL 驱动的 API 形态**（`FreeMoteDriver.js` 导出）：

```
EmotePlayer_Initialize / PlayTimeline / SetVariable / SetBustScale
EmotePlayer_DrawToTexture / DrawToScreen / GetCharaProfile
EmotePlayer_PlayTimeline / FadeInTimeline / FadeOutTimeline
EmoteDevice_Initialize / CreateEmoteTexture2 / SetMaskRegionClipping
```

`iemote.h` 中已内置 Emscripten 分支：

```c
// Emscripten check
#if defined(EMSCRIPTEN)
#include <GLES2/gl2.h>
#include <GLES2/gl2ext.h>
#define _EXPORT
#endif
```

**即 E-mote 官方 SDK 本身就支持编译到 WebGL/WASM。**

---

## 2. 总体架构

```
┌──────────────────────────────────────────────────────────────┐
│  浏览器页面 (index.html)                                      │
│  ┌────────────────────────────────────────────────────────┐  │
│  │ 外壳层：Canvas 16:9 + 触屏 HUD + 错误捕获               │  │
│  │  ★ 开始界面 = 原版 title.ks（不做自定义启动页）        │  │
│  └────────────────────────────────────────────────────────┘  │
│  ┌────────────────────────────────────────────────────────┐  │
│  │ 资源层：gpack 分卷 → File System Access API 本地挂载   │  │
│  │  按需拉取 / 场景预取 / gzip 解压 / SHA256 校验          │  │
│  └────────────────────────────────────────────────────────┘  │
│  ┌────────────────────────────────────────────────────────┐  │
│  │ 引擎层：krkrsdl2.wasm (Emscripten)                      │  │
│  │  Kirikiri Z 核心 + SDL2 + FAudio + Opus + Oniguruma    │  │
│  │  + polyfill TJS（补齐 34 个原生 DLL 缺口）              │  │
│  └────────────────────────────────────────────────────────┘  │
│  ┌────────────────────────────────────────────────────────┐  │
│  │ E-mote 层：FreeMote WebGL 驱动（独立 WASM/JS）          │  │
│  │  PSB 模型 → WebGL 纹理 → 回灌引擎 Layer                 │  │
│  └────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
```

---

## 3. 各层设计

### 3.1 引擎层：krkrsdl2 → WASM

**构建命令**（上游 CMake 已内置）：

```bash
git clone --recursive https://github.com/krkrsdl2/krkrsdl2
cd krkrsdl2
emcmake cmake -B build-wasm -DCMAKE_BUILD_TYPE=Release \
  -DKRKRSDL2_EMSCRIPTEN_ENABLE_BIGINT=ON \
  -DKRKRSDL2_EMSCRIPTEN_INITIAL_MEMORY=268435456
cmake --build build-wasm
```

产物：`krkrsdl2.js` + `krkrsdl2.wasm`（导出名 `instantiate_krkrsdl2_module`）。

**关键改动：**

| 项 | 处理 |
|---|---|
| 启动脚本 | 用 polyfill 替换 `startup.tjs`（绕开 cxdec 授权校验，见 §3.5） |
| 场景加载 | `KAGEnvPlayer.tjs` 的 `new PSBFile(path)` 需替换为 JS 侧 PSB 读取（§3.4） |
| D3D 绘制设备 | `drawdeviceD3D.dll` / `drawdeviceD3DZ.dll` 弃用，改用 krkrsdl2 内置 SDL2 绘制设备 |
| 字体 | `textrender.dll` → polyfill（参考项目已有现成实现可参考其 `c6a8fb2c...tjs`） |
| 视频 | `krmovie.dll` → `<video>` 元素 + 帧回灌（参考项目 `video.js` 可直接借鉴） |

### 3.2 资源层：gpack 分卷 + 本地挂载

**参考项目的 gpack 格式**（`gpack.mjs`）：

```
文件头 4096 字节
  [0..8)    "GPKVOL01"
  [8..12)   JSON 长度 (uint32 LE)
  [16..)    JSON: {schema, kind:"volume", resourceSetId, size, ...}
之后按 index 中记录的 offset/size 存放各资源原始字节
```

**NEKOPARA 的分卷方案：**

原资源 3.2GB，需分卷。参考项目按 1536MiB 切分，NEKOPARA 建议：

```
nekopara-vol1-index.gpack      索引 + 场景脚本 + 剧本 + UI
nekopara-vol1-001.gpack        data（背景/立绘PNG/系统脚本）
nekopara-vol1-002.gpack        voice（语音 OGG）
nekopara-vol1-003.gpack        emotewin_low（低画质 PSB 模型，349MB）
```

**关键优化 —— 三套 E-mote 模型的取舍：**

| 卷 | 内容 | 体积 | 说明 |
|---|---|---|---|
| `emotewin` | `dx_*.psb` 高画质 | 1.3GB | Windows 高画质 |
| `emotewin_low` | `dxlow_*.psb` 低画质 | **349MB** | ✅ **推荐**，完整覆盖（79→39 个模型逐一对应） |
| `emote` | `e-mote3.0*.psb` | 298MB | 含「中」体型变体（`emote/アズキ` 6 个 vs win 3 个） |

命名映射：`dxlow_X.psb` ↔ `dx_X.psb`（前缀替换），`emote/X中.psb` ↔ `emotewin/X.psb`（体型变体）。
**结论：首发只带 `emotewin_low`（349MB），立绘总量从 1.6GB 降到 349MB，省 1.25GB。**

**PSM 模型体积对照**（同一角色同一服装）：

```
emote/アズキ/e-mote3.0アズキ私服a.psb        4.47 MB
emotewin/アズキ/dx_e-mote3.0アズキ私服a.psb     22.27 MB
emotewin_low/アズキ/dxlow_...私服a_test.psb    5.76 MB   ← 推荐
```

### 3.3 挂载机制：Emscripten FS 虚拟层（已实现的按需方案）

参考项目 `resource-runtime.mjs` 通过重写 `FS.createNode` / `node_ops` 实现惰性资源解析。本项目的实际实现见 `web/assets-runtime.mjs`，采用**最小侵入的 MEMFS 惰性节点**方案：

1. `build-web-assets.mjs` 将 `engine/gamedata` 打包为 `index.json` + 若干 `.bin` 分片（默认 16MiB），索引记录每个文件的 `pack` / `offset` / `size`。
2. 启动阶段 `createAssetLoader.preloadBootFiles()` **只异步预取脚本与配置类文件**（`.tjs` / `.ks` / `.csv` / `.ini` / `.txt` 等，共 307 个文件约 6.36MiB，占总量约 2.3%）。`coalesceRanges()` 按分片把相邻/重叠区间合并（默认允许跨越 ≤64KiB 空隙），将 307 次细碎 Range 请求压缩到 **40 次**（约 6.68MiB，2.37%），绝不退回整包下载；0 字节文件直接就位不发请求。`fetchRange()` 请求前先查整包降级缓存，并维护分片级进行中请求缓存，避免并发重复下载同一分片。
3. `mountLazyAssets()` 在 `/libsdl/krkrsdl2` 下用 `FS.createDataFile` 建立完整的 MEMFS 占位节点与目录树，再替换索引文件节点的 `node_ops.getattr`（返回真实文件大小）和 `stream_ops.open/read`：
   - 已预取的启动脚本直接命中节点缓存；
   - 未预取的图片、音频、字体、PSB 场景等，在引擎首次 `open()` 时通过**同步 XMLHttpRequest + `Range: bytes=offset-(offset+size-1)`** 只取该文件的字节段并缓存到节点上，后续读取零网络请求。
   - 非索引文件（如引擎写的 `nekopara-error.log`）保持原生 MEMFS 行为，避免破坏引擎写日志能力。
4. 若静态服务器不支持 Range（返回 200），运行时退化为整包下载并缓存该分片，仍保证正确性。`web/serve.mjs` 完整支持单区间 Range、后缀 Range、416 响应与路径安全校验。

**权衡**：Emscripten 的 `FS` API 是同步的，无法在 `read` 中 `await fetch`；主线程同步 XHR 虽已被浏览器标记 deprecated，但在同源本地服务场景下可用且无需 COOP/COEP 头。Chrome/Firefox 禁止同步 XHR 设置 `responseType`，因此使用 `overrideMimeType('text/plain; charset=x-user-defined')` 让 `responseText` 逐字符保留原始字节后再转回 `Uint8Array`。若未来迁移到 Web Worker 或需要完全异步，可改用参考项目的 `ResourceStore` + 场景预取模式（轮询 `kag.conductor.curStorage` + `world_object.player.curSceneName` 提前拉取下一场景依赖）。

**资源重建**：`web/assets/` 属于构建产物（已在 `.gitignore` 中排除），每次修改 `engine/gamedata` 后需重新执行 `node engine/build-web-assets.mjs` 同步分片与索引。

**测试**：`npm test`（或 `node --test tests/*.test.mjs`）覆盖索引校验、分片打包一致性、HTTP Range/路径安全、按需加载与首帧检测；`node engine/browser-test.mjs` 可在本地 Chrome 下做真实启动观测。

**启动界面生命周期**：`installFirstFrameDetector()` 挂钩 WebGL 的 `drawArrays` / `drawElements` 等绘制调用，确认目标 canvas 真正渲染（双 `requestAnimationFrame` 后）才隐藏 `#boot`；不再使用固定 1.5s 定时器。启动失败时 `showError()` 会重新显示遮罩并阻止隐藏；45s 无绘制时只更新等待提示，**不移除 WebGL 绘制钩子**，因此迟到的首帧仍能被检测并正常隐藏遮罩。

### 3.4 场景层：PSB 解析（已实测验证）

**这是 NEKOPARA 特有的难点** —— 参考项目没有这个问题。

`.ks.scn` 文件是 PSB 容器，`KAGEnvPlayer.tjs` 通过 `psbfile.dll` 的 `PSBFile` 类读取：

```javascript
class StorageData {
    function StorageData(storage, path="") {
        path += storage + ".scn";
        if (Storages.isExistentStorage(path)) {
            data = new PSBFile(path);          // ← 原生 DLL，需替换
            var scenes = data.root.scenes;     // ← 注意：scenes 在顶层，不在 root 内
        }
    }
}
```

**实测结果**（本地已编译 psbfile 并解析 `01_01.ks.scn`）：

```
[+] read 1226150 bytes
[+] signature=PSB version=2 encrypt=0
[+] root keys=4
    key[0]=hash
    key[1]=name
    key[2]=outlines
    key[3]=scenes
[+] scenes is collection, size=1
[+] scene[0] type=psb_objects_t
[+] scene[0] keys=7
    scene[0].firstLine
    scene[0].label
    scene[0].lines
    scene[0].nexts
    scene[0].spCount
    scene[0].texts
    scene[0].title
[+] texts collection size=820
    text[0] = 引越業者
    text[1] = 嘉祥
```

**注意两个与预期不同的点：**
1. `scenes` 是**顶层键**，不在 `root` 下（`data.root.scenes` 的写法在解析后需调整）
2. `texts` 是 collection，条目本身又是嵌套 collection（一行台词 = 多段标记）

**方案**：把 psbfile 编译进 WASM（作为 krkrsdl2 的一个插件，或独立 WASM 模块 + JS 桥），
并写一个 `PSBFile` 的 TJS polyfill 暴露 `root` / `scenes` 等属性，替换原生 `psbfile.dll`。

> 附带价值：PSB 解析同时服务于 E-mote 模型读取（同一套格式）。

### 3.5 启动层：绕开授权校验

原版 `startup.tjs` 首段是 cxdec 授权校验：

```javascript
if (typeof global.Plugins.cxdec != "undefined") try {
    var cx = global.Plugins.cxdec, ...
    (f incontextof cx)("CE46960177E3149A8C2672F72B04090DB7596983AF9B82DFC58C3DE5E9647DF3");
} catch (e) {
    System.inform(@"起動に失敗しました: ${e.message}");
    System.exit();
}
```

WASM 版没有 cxdec 插件，会直接抛错退出。**处理方式**：用 polyfill `startup.tjs` 替换，
跳过校验段，直接 `Scripts.execStorage("system/Initialize.tjs")`。
参考项目的 `bcd800875...tjs` 就是这种「替换启动脚本」的同类做法。

### 3.6 立绘层：E-mote → WebGL（最大风险点）

**问题**：NEKOPARA 的立绘是 E-mote 三维模型（网格+骨骼+动画），运行时实时渲染，
原版走 `emotedriver.dll`（D3DX9）。浏览器无 D3D9。

**方案（三条路，建议按顺序尝试）：**

#### 方案 A：FreeMote SDK WebGL 驱动直接嵌入（推荐）

FreeMote-SDK 已提供 WebGL 版的 E-mote 引擎：

```
WebGL/driver/
├── FreeMoteDriver.js   1.25MB   Emscripten 产物，含 60+ C API
├── emoteplayer.js       41KB    JS 侧封装（WebGL 上下文管理）
└── iemote.h             9.6KB   接口定义（已含 EMSCRIPTEN 分支）
```

集成方式：
1. 引擎侧新增 C++ 插件，把 `emoteplayer.dll` 的 `EmotePlayer` / `D3DAdaptor` 类
   改写为调用 FreeMote WebGL 驱动（`EmotePlayer_DrawToTexture` 出的纹理回灌到引擎 Layer）
2. 或：作为**独立 WASM 模块**，由 JS 层协调（引擎请求绘制 → JS 调 FreeMote → 纹理回灌）

> 参考项目的 WASM 里确实有 `emoteplayer::D3DAdaptor`、`emoteplayer::Motion`、
> `emoteplayer::EmotePlayer` 符号 —— **说明魔女的夜宴也用了 E-mote，
> 且已被成功移植进 WASM**。这条路是通的。

#### 方案 B：模型降级为预渲染贴图

若方案 A 因 E-mote 3.0 与 SDK 3.9 的版本隔离问题受阻：
构建期用 FreeMote 工具链把 PSB 模型解出贴图与骨骼烘焙成序列帧/精灵图，
运行时退化为普通图片图层。代价：失去实时动画与表情差分，体积反而更小。

#### 方案 C：仅保留 `emote/`（PNG 友好路径的替代）

`emote/` 卷的 298MB 模型为 E-mote 3.0 格式，与 SDK 3.9 的版本兼容性问题最集中。
若 A 失败，优先保障 `emotewin_low`（349MB）。

> **风险提示**：FreeMote SDK 的 E-mote 3.9 与 NEKOPARA 的 E-mote 3.0 之间存在
> 「版本隔离」（M2 的版本墙），`.psb` 需先用 `EmtConvert`（CryptKey=742877301）
> 转成 Pure PSB 再交给 SDK。转换工具可用（`emote_conv` / `EmtConvert`），
> 但需验证 3.0 模型能否完整转换。

### 3.7 视频层：WMV → mp4

原版 2 个 WMV（op 503MB / ed 397MB），浏览器无法原生播放 WMV。

**方案**：构建期用 ffmpeg 转码为 H.264 mp4：

```bash
ffmpeg -i nekopara_op.wmv -c:v libx264 -pix_fmt yuv420p -crf 22 op.mp4
```

运行时用参考项目 `video.js` 的模式：`<video>` 元素解码 → `drawImage` → 回灌引擎帧缓冲，
并用其 `alpha-mask.mjs` 处理带 alpha 的过场（NEKOPARA 的 `movieplayer.ks` 可能有 alpha 通道需求）。

> 视频占 860MB，转码后通常可压到 150–250MB。

### 3.8 开始界面：沿用原版（用户明确要求）

**不做**参考项目那套紫金渐变启动页（`.card` / `.eyebrow` / steps 进度条 / "进入游戏"按钮）。

**做法**：
- 外壳页只保留**极简的资源选择器**（选 gpack 分卷）+ 加载进度文字
- 一旦引擎就绪，**立即进入原版 `title.ks`**（即 `data/sysscn/title.ks`）
- 原版标题画面用 `data/image/title_bg.png` + `brandlogo.png` + `data/uipsd/` 的按钮素材，
  全部由引擎原生绘制，**视觉 1:1 还原**

即：**外壳只做"播放器"，不做"游戏前端"**。资源选完即进原版标题画面。

---

## 4. 分阶段实施计划

### 阶段 0：可行性验证（已完成大半）
- [x] 参考项目技术栈拆解 → 确认为 krkrsdl2 + Emscripten
- [x] NEKOPARA 引擎身份确认 → Kirikiri Z + k2compat，与参考同源
- [x] 第三方组件可得性 → krkrsdl2 / FreeMote-SDK / psbfile 全部克隆验证
- [x] **PSB 场景解析实测通过**（读出真实日文台词）
- [ ] 安装 Emscripten SDK，编译出最小 WASM 引擎

### 阶段 1：引擎跑通（无资源）
- [ ] krkrsdl2 → WASM 编译通过
- [ ] 最小 startup.tjs polyfill，引擎空转不崩
- [ ] 验证 TJS2 解释器在 WASM 中正常（跑 `Initialize.tjs`）
- [ ] 确认 `evalTJS` / `module.FS` / `IDBFS` 通路

### 阶段 2：资源层打通
- [ ] 实现 gpack 打包器（构建期把 XP3 提取物转成 gpack 分卷）
- [ ] 实现 index 生成器（含哈希名映射、场景依赖表）
- [ ] 浏览器端挂载 + 惰性读取 + 场景预取
- [ ] SHA256 校验与缺卷提示

### 阶段 3：剧情可跑
- [ ] psbfile 编译进 WASM + `PSBFile` TJS polyfill
- [ ] `KAGEnvPlayer.tjs` 适配（scenes 在顶层的结构差异）
- [ ] 背景图 / 文字框 / 立绘位（先用占位）跑通第一章

### 阶段 4：立绘（E-mote）
- [ ] Pure PSB 转换（EmtConvert, key=742877301）
- [ ] FreeMote WebGL 驱动集成
- [ ] 引擎 Layer 与 E-mote 纹理对接（姿态/表情/差分驱动）
- [ ] 兜底：方案 B 烘焙降级

### 阶段 5：完整化
- [ ] WMV → mp4 转码 + 视频层接入
- [ ] 语音 / BGM / SE（FAudio + Opus，参考项目已有）
- [ ] 触屏 HUD / 设置面板 / 存档导出导入
- [ ] 存档：IDBFS 持久化 + `.json` 导出导入

### 阶段 6：交付
- [ ] 资源分卷发布（体积优化：emotewin_low 替代 emotewin）
- [ ] GitHub Pages 部署
- [ ] 校验表 / 使用说明

---

## 5. 风险清单

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | **E-mote 3.0 → SDK 3.9 版本隔离** | 🔴 高，可能导致立绘无法渲染 | 方案 B 兜底（烘焙序列帧）；先做最小验证再投入 |
| R2 | 34 个原生 DLL 依赖面 | 🟡 中 | 参考项目已覆盖同类问题，逐个写 polyfill；参考项目 polyfill 清单见 `release.json` 的 `system_polyfill/*` |
| R3 | 3.2GB 资源体积 | 🟡 中 | `emotewin_low` 替代 `emotewin` 省 1.25GB；WMV 转码省 ~600MB |
| R4 | PSB 场景结构与原版 `PSBFile` 语义差异 | 🟡 中 | 已实测结构（顶层 scenes / texts 为嵌套 collection），按实际结构实现 polyfill |
| R5 | cxdec 授权校验 | 🟢 低 | 替换 startup.tjs |
| R6 | Emscripten 工具链环境 | 🟢 低 | 官方安装包 |
| R7 | 移动端内存（128MB 初始 + 增长） | 🟡 中 | 参考项目用 134217728 初始内存；NEKOPARA 需调高 + IDBFS 落盘 |

---

## 6. 可直接借鉴的参考项目资产

| 参考项目文件 | 借鉴内容 |
|---|---|
| `site/releases/v1.0.0/runtime.js` | 引擎引导、主循环、错误捕获、首帧探测 |
| `site/releases/v1.0.0/gpack.mjs` | 分卷格式定义、校验、gzip 解压 |
| `site/releases/v1.0.0/resource-runtime.mjs` | FS 惰性挂载、场景预取 |
| `site/releases/v1.0.0/video.js` | `<video>` → 引擎帧缓冲回灌 |
| `site/releases/v1.0.0/ui-panel.js` | 触屏 HUD / 设置面板 |
| `site/releases/v1.0.0/alpha-mask.mjs` | 视频 alpha 通道处理 |
| `site/releases/v1.0.0/save-transfer.mjs` | 存档导出导入 |
| `assets/c6a8fb2c...tjs` | 文字渲染 polyfill 模板 |
| `assets/3069536e...tjs` | KAGParser polyfill 模板 |

> 参考项目 README 明确：**开发工程与原生引擎源码不公开**，但**运行产物可查看**，
> 且其 WASM 已含 `emoteplayer::` 符号 → E-mote 移植路径已被验证可行。

---

## 7. 目录规划

```
E:/nekoparavol1-web/
├── extract/                    # 已解包资源（现有）
├── docs/
│   └── web-port-design.md      # 本文档
├── engine/                     # krkrsdl2 fork（构建 WASM）
│   └── ...
├── web/                        # 播放器站点
│   ├── index.html              # 极简外壳（无自定义启动页）
│   ├── runtime/                # 参考项目 runtime.js 改造版
│   ├── player/                 # gpack / resource-runtime / video / ui-panel
│   └── polyfill/               # TJS polyfill 集
├── tools/
│   ├── pack-gpack/             # XP3 → gpack 打包器
│   ├── psb-tool/               # PSB 解析/转换工具
│   └── convert-assets/         # WMV→mp4, PSB→Pure
└── dist/                       # 构建产物
```

---

## 8. 下一步建议

**先做「阶段 1」，用最小成本验证引擎能跑起来**：

```bash
# 1. 装 Emscripten
# 2. 编译 krkrsdl2
cd .krkrsdl2-real
emcmake cmake -B build-wasm -DCMAKE_BUILD_TYPE=Release
cmake --build build-wasm
# 3. 起一个最小页面，加载 WASM + 空 startup.tjs
```

只要这一步的 WASM 能起来并在浏览器输出 TJS2 日志，
后续所有工作都是「资源与 polyfill」的确定性工程，而非未知风险探索。

**同时并行做 R1 的最小验证**：拿 `emotewin_low/アズキ/dxlow_...psb` 一个文件，
用 `EmtConvert` 转 Pure PSB，喂给 FreeMote WebGL demo 看能否渲染出立绘。
这一条决定立绘方案 A/B 的走向。
