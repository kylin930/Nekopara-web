# Nekopara-web

## 在本地运行 Vol.1 全年龄版

推荐使用 Node.js 22 或 24。在仓库根目录运行以下命令。

```sh
npm ci
npm run setup:engine
```

安装脚本只下载并校验 [Kirikiri SDL2 上游构建](https://github.com/krkrsdl2/krkrsdl2-web-demo/tree/20685f9b0d2b4db02156da068303002cd077daae) 的 JS 和 WASM，保存在 `web/engine/upstream/`。它会保留已有的本地引擎。

仓库只含脚本和配置。要显示原版菜单，需将已有的全年龄版素材按原目录结构放入 `engine/gamedata/`，保留本仓库的启动脚本。例如，`image/` 包含 `brandlogo` 和 `title_bg`，`uipsd/` 包含标题按钮及消息窗口图片。只用仓库文件打包会显示缺少图片的提示。

```sh
npm run build:assets
npm start -- --upstream
```

打开 <http://127.0.0.1:8765/>。修改脚本或素材后需要重新打包。打包会替换 `web/assets/`，请先保留源文件。

直接运行 `npm start` 时，服务器优先使用 `web/engine/` 下的本地 JS 和 WASM，缺少时使用已安装的上游版本。部署到其他静态服务器时，将同一构建的两个文件一起部署到站点的 `engine/` 目录。

## 验证启动

```sh
npm test
npx playwright install chromium
npm run test:title
```

浏览器测试需要先安装上游引擎。也可用环境变量 `CHROMIUM_PATH` 指定 Chromium 路径。测试在临时目录生成纯色图片，加载原有的启动脚本和菜单布局，等待 `title.ks` 到达 `*wait`，再检查 Start 按钮移入和移出的画面变化。测试不会替换 `web/assets/` 中的资源。

Web 版的 KAGParser 兼容实现覆盖标题流程使用的文本 KS 语法。测试范围不含原版美术、音频、后续剧情和存档。
