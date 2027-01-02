# Sine

<img align="right" src="./divano/macos/Packaging/sine-v3.png" width="92" height="92" alt="" />

**每个 Bot 一条轨道，每次派发一个任务块。**

Sine 是原生 macOS 工作台。创建 Bot 时选择 Codex 或 Antigravity、模型、波形和标识色。来源和模型固定，思考强度可以逐次调整。外发前在 **Needs You** 核对本次请求，结果不明的动作需要单独核对。

**开发分支** · Apple 芯片 · macOS 14 及以上

[本机构建](#本机构建) · [操作指南](./使用说明.md#轨道工作台) · [升级前准备](./使用说明.md#升级前准备) · [许可](#许可与声明)

## 从第一条轨道开始

1. 点齿轮打开设置，在「模型连接」检查可用来源，在「工作目录」确认新 Bot 的根目录。返回工作台，按 **⇧⌘N** 创建 Bot。空库不会自动建 Bot。
2. 在目标轨道点加号或按 **⌘N** 建卡。保存草稿不会执行任务。普通 Bot 可在右栏输入任务，按回车提交。Worker 只收委派或获授权的表单。任务块在同轨横排。拖动调整展示次序，缩放只改变块宽，横向距离不表示时间或执行顺序。
3. 点任务块读历史或续聊。拖动右栏左缘调整宽度，双击复位，也可以收起。通过「连接到…」选择上游或下游，可用摘要从下一次续聊生效。发送前检查实际引用内容。
4. 按 **⌘K** 搜索 Bot 和任务。齿轮菜单中的「历史记录」提供旧对话和旧草稿的只读入口。已停用来源的 Bot 保留原始身份，不再派单。

本分支首次打开会升级守护进程数据库。已有安装请先阅读[升级前准备](./使用说明.md#升级前准备)，切勿直接用正式数据试跑开发构建。

本分支的[本地 Agent 控制](./使用说明.md#本地-agent-控制)默认关闭。它通过签名助手和专用本机套接字访问用户指定的 Bot，无需接管鼠标、键盘或窗口。每次重连都要重新授权。

## 本机构建

Sine 使用 SwiftUI 和 AppKit。随应用启动的[本机服务](./apps/sine/src/main.ts)默认只监听回环地址。开启私网审批后，另一个 HTTPS 入口仅绑定已核实的 Tailscale 接口。源码包含[原生客户端](./divano/macos)和[会话逻辑](./packages/client-runtime/src/divano)，不含已签名的应用、模型工具或账号。

在 Apple 芯片 Mac 上准备带 macOS 27.3 SDK 的 Xcode 命令行工具、官方 arm64 版 Node.js 26.14.0 和 pnpm 12.26.0。首次打包时 Swift Package Manager 需要联网拉取锁定的 A2UI 依赖。请先按[本机维护说明](./使用说明.md#本机维护)放好 Node.js 发行包。需要沿用本机签名身份时，先阅读[签名说明](./使用说明.md#本机签名)。

在独立目录中运行以下命令。目标 `~/Downloads/Sine.app` 必须尚不存在。

```zsh
git clone https://github.com/Divan0o/Sine.git
cd Sine
pnpm --filter @sine/mac-build --filter effect-acp install --prod --frozen-lockfile --ignore-scripts
node --test divano/team.test.mjs divano/native-*.test.mjs
./divano/macos/package.zsh "$HOME/Downloads/Sine.app"
node divano/verify-service.mjs "$HOME/Downloads/Sine.app"
node divano/verify-native.mjs "$HOME/Downloads/Sine.app"
```

验证通过后，打开「下载」里的 **Sine.app**，到「设置 → 模型连接」选择服务。已有安装的用户请先核对[升级与回退步骤](./使用说明.md#构建与切换)和[记录迁移说明](./使用说明.md#记录与迁移)。

### 私网宽屏与桌面基准

[私网审批](./使用说明.md#手机审批)支持手机单列和电脑分栏。开发验收使用临时证书、回环地址、隔离数据库和模拟助手，无需开启实际私网服务。请在具备完整工作区依赖和 Chrome 的独立副本中运行。

```sh
node --test divano/verify-remote.mjs
SINE_TEST_DESKTOP=1 node --test divano/verify-remote.mjs
```

独立 Electron 基准只加载合成数据。它没有可见窗口、工作区连接或任务执行入口。使用当前平台固定版本的 Electron，在干净工作树运行以下命令。构建目录为 `apps/desktop/build/sine-preview`，已存在时会停止，避免覆盖。

```sh
node apps/desktop/scripts/ensure-electron-runtime.mjs
node scripts/build-sine-preview.ts
node --test divano/native-preview.test.mjs
node divano/verify-preview.mjs
```

校验程序先核对 ASAR 内容、安全开关与受限窗口，再分进程采集空壳、单页和三档样本。每档静置 60 秒。输出的 `steadyMiB` 为进程树物理内存负担（macOS）、PSS（Linux）或私有工作集（Windows），RSS 另列。样本保留全部数据，只绘制固定首屏，结果仅用于评估隐藏窗口的基础开销。各平台需分别实测，开发包不可用于安装或接入真实数据。

## 许可与声明

Sine 由 Divan0o 独立维护，与原项目及模型服务商无隶属或背书关系。

- Divan0o 有权授权的 Sine 原创部分采用 [MITNC-1.0](./LICENSES/MITNC-1.0.txt)。这是一份源码可见许可，排除部分指定主体。适用范围及既有授权见 [LICENSE](./LICENSE)。
- 沿用的代码保留原始 MIT 许可和版权声明，见[许可原文](./LICENSES)和[商标条款](./TRADEMARK.md)。
- 交互卡片使用 [A2UI Swift Core](https://github.com/a2ui-project/a2ui) 解析消息。应用内保留 A2UI、Swift Collections 和 Swift JSON Schema 的许可。
- OpenMausBot 的点名解析保留 [Apache-2.0 许可](./apps/web/public/divano-credits/LICENSE.txt)与[声明](./apps/web/public/divano-credits/NOTICE.txt)。其他第三方代码、素材和标识沿用各自条款。
