---
title: 交接文档
description: 接手开发时需要先知道的项目结构、Agent 数据流和当前进度
---

# 交接文档

接手前先读根目录 `AGENTS.md`（开发约束）和 `docs/index.md`（文档索引）。本文只补充这两处没有的上下文。

## 项目一句话

无限画布是一个 AI 创作工作台：画布编排节点，节点调用图片 / 视频 / 音频模型生成结果，Agent 可以读写画布并发起生成。上游仓库为 `tigerowo/infinite-canvas`（AGPL-3.0），当前版本见 `VERSION`。

## 三块代码

| 模块 | 位置 | 说明 |
|---|---|---|
| 后端 | 根目录 Go 代码 | Gin + GORM + SQLite。`main.go` 启动时确保默认管理员和默认 Agent Skill，并启动提示词同步、画布清理、视频任务轮询、ComfyUI 桥接轮询，后台准备视频分析用的 FFmpeg。路由集中在 `router/router.go`，`/api/v1` 需要登录。分层规则见 `AGENTS.md`。 |
| 前端 | `web/` | Next.js App Router + React 19 + antd 6 + Tailwind 4 + Zustand。画布全部在 `web/src/app/(user)/canvas/`，API 请求在 `web/src/services/api/`，全局状态在 `web/src/stores/`。 |
| 本地 Agent 服务 | `canvas-agent/` | Node 22 的 Express 服务（npm 包 `@tigerowo/canvas-agent`），默认监听 `127.0.0.1:3210`；同时可作为 MCP server。`codex.mjs` 负责拉起 `codex app-server` 子进程。使用方式见 `canvas-agent/README.md`。 |

画布的几个大文件：

- `canvas/[id]/canvas-client-page.tsx`：画布页主体，大部分 Agent 工具最终在这里的 `executeCanvasAgentAction` 执行（读写节点、连线、发起生成、截帧等）。
- `canvas/components/canvas-assistant-panel.tsx`：画布助手面板，删除类工具在这里弹确认，API 模式的 `analyze_video` 也在这里处理。
- `canvas/stores/use-canvas-store.ts`、`use-canvas-ui-store.ts`：画布状态。

## Agent 数据流

工具定义只有一份：`canvas/agent/canvas-agent-tools.ts` 的 `CANVAS_AGENT_TOOLS`，参数校验在同文件的 `normalizeCanvasAgentAction`。新增工具需要同时改三处：工具定义与校验、`canvas-client-page.tsx` 的执行分支、`agent/skills/core.ts` 里给模型的工具说明。

**API 模式**（前端直连 OpenAI 兼容接口）：

```text
助手面板 → canvas-agent-runtime.ts 主循环（最多 12 步，含上下文压缩与 JSON 降级）
        → services/api/canvas-agent.ts 请求模型
        → executeCanvasAgentAction 执行工具 → 结果回填给模型
```

**Codex 模式**（本地 canvas-agent 服务）：

```text
网页 use-codex-agent.ts ──/events (SSE)、/connect、/rpc──→ canvas-agent 服务 ──→ codex app-server
Codex 调工具：服务 /tools/call → SSE 推给网页 → executeCanvasAgentAction → 网页 POST /result → 服务返回给 Codex
外部 MCP：`index.mjs mcp`（stdio）→ 同样走 /tools/call
```

服务鉴权：除 `GET /config` 外都要求 `x-canvas-agent-token`（`/events` 用 query 参数 `token`），并且只接受 `127.0.0.1` / `localhost` 的 Host。

视频相关的两类工具不要混用：

- **看视频内容**：上游实现的视频分析。后端用 FFmpeg 抽帧（`service/canvas_agent_video.go`，接口 `/api/v1/canvas/video-analysis`）。API 模式的工具叫 `analyze_video`，独立于 `CANVAS_AGENT_TOOLS` 定义；Codex 模式和外部 MCP 里叫 `extract_video_frames`，在 `canvas-agent/index.mjs` 中定义，只在网页连接时声明支持视频（`videoMedia`）才注册。返回的画面只供模型观察，不是画布节点。
- **把某一帧存成图片节点**：`save_video_frame`，见下方“当前进度”。

Skill：系统 Skill 文本在 `canvas/agent/skills/*.ts`，`core.ts` 是总规则；后端也有 Skill 存储（`service/agent_skill*.go`）。

## 当前进度

- 当前改动基于上游 `main` 的 `0beced6`。
- 本分支把 `save_video_frame` 工具移植到了最新 `main`：从视频节点按首帧、尾帧或指定秒数截取画面，保存为真实图片节点并连回来源视频。API 模式、Codex 模式和外部 MCP 都能调用。涉及文件：
  - `canvas-agent-tools.ts`：工具定义、参数校验、进度文案。
  - `canvas-client-page.tsx`：执行分支。来源视频未就绪（生成中、停止中、已停止、失败、无媒体）时拒绝；截帧或上传期间来源视频被删除、替换或状态变化时，不创建节点，并删除已上传的图片。
  - `canvas-assistant-panel.tsx`：把停止信号传给工具执行。
  - `utils/canvas-video-frame.ts`：截帧支持取消，有 30 秒总超时和单步 10 秒超时，指定时间超出视频时长时报错。手动截帧也走这个函数，同样受超时限制。
  - `skills/core.ts`、`skills/video-extension.ts`：工具说明，并写明它与视频分析工具的分工。
- Agent Skill 已补充按画面找帧流程。先用对应模式的分析工具粗定位，再缩小时间范围细看。按观察到的近似时间调用 `save_video_frame`，短动作或多个候选可让用户挑选。分析不可用时提示用户指定时间或选择首尾帧。API 模式的 `canvas-agent-runtime.ts` 同步补充引导，沿用现有工具与执行逻辑。
- 手动截帧新增两个入口，共用 `canvas-client-page.tsx` 的 `captureVideoNodeFrame`。视频节点悬停工具栏的相机按钮读取节点播放器的时间，截完选中新图片并打开编辑面板。全屏视频预览中的相机按钮先暂停再读取预览播放器的时间，节点在来源视频右侧避开已有节点并连回来源。预览保持打开，可连续截帧，无需进入图片编辑面板。手动截取当前帧统一命名为“视频标题 Xs 截帧”。
- 手动截帧通过 `resolveMediaUrl` 读取媒体，首帧和尾帧无需获取画布播放器时间。执行函数接受仅有 `storageKey` 的来源，悬停、右键和预览入口当前仍依赖 `metadata.content`，仅有 `storageKey` 时的入口可用性待确认。同一时间只允许一次手动截帧，进行中再点会提示稍候；入口会拦截生成中、停止中、已停止和失败状态的视频，并在上传前后校验来源视频未删除、媒体与状态未变化，若上传后失效则删除已上传的图片、不创建节点，标题取来源视频当前标题。原生全屏下 antd 提示可能被遮住，看不到截帧结果。
- Agent 通过 `get_generation_config.videoFrameReferences` 判断首尾帧能力。`generate_video` 绑定的图片必须在 `sourceNodeIds`，成功结果回传已绑定的 `firstFrameNodeId` 和 `lastFrameNodeId`。`save_video_frame` 可在目标时间附近挑选清晰帧，按秒指定时图片标题和结果的 `timeSeconds` 都取截帧函数返回的时间。默认仍用硬切，同机位续接和两段间过渡可绑定首尾帧。`skills/video.ts` 的续写规则与续写 Skill 一致，仅在把视频节点作为生成参考时要求模型支持视频参考。
- 手动续写可从右键菜单用尾帧开始，也可从全屏预览用当前帧开始。两者都会创建视频草稿并打开编辑面板，由用户填写提示词后发起生成。模型支持时绑定首帧，否则将截图作为参考图。
- 截帧图片在 metadata 中保存 `frameSourceNodeId`、`frameSourceTime` 和 `frameSourceMedia`。媒体标识优先取视频的 `storageKey`，其次取 `content`，跳过 `data:` 地址。图片悬停工具栏的“来源”按钮提示为“回到来源视频”，打开原视频并定位到截帧时刻。
- 接缝预览先查当前视频绑定的首帧，再查连入当前视频的非尾帧（排除 `lastFrameNodeId`）上游截图。截图来自另一段视频且来源媒体标识仍一致时，即可作为上一段，硬切续写的参考图也适用。连播从上一段结尾前 2 秒开始，然后播放本段及后续续写；连播结束、关闭或切换预览节点时清空 `previewPlayback`，相邻视频共用同一 `src` 时也能正常跳转与连播。全屏预览点击时间可输入秒数，悬停时间可见步进和截帧快捷键。可用的按钮从左到右依次为接缝预览、从当前帧续写、截取当前帧、下载和全屏。
- 溯源和接缝预览的已知限制是按媒体标识判断替换。来源视频上传到云存储导致 `storageKey` 变化，或无 `storageKey` 时远程地址被刷新，都会让旧截图与当前媒体不匹配。“回到来源视频”会提示视频已被替换，接缝预览会跳过该来源。两个仅用 `data:` 地址的来源都没有可比较的媒体标识，无法据此发现替换。
- 指定时间恰好等于视频时长且未开启清晰帧挑选时，截帧函数返回用于取帧的末端时间，通常为时长减 1 毫秒。
- 上述变更的手测清单见 `docs/progress/pending-test.md`，版本概要见 `CHANGELOG.md` 的 `Unreleased`。
- 原旧分支 `feat/agent-video-frames`（历史提交 `85c06d3`、`ea08fd0`，未推送）已被本分支取代并重置指向最新提交。其中“引用视频时自动均匀抽帧给模型看”与上游视频分析重叠，已放弃，没有移植。
- 历史提交 `85c06d3` 上还有两处未移植、待决定的改动：
  - `canvas-agent/index.mjs` 的 `findSession`：未指定 `CANVAS_AGENT_CLIENT_ID` 时，从“连接多个画布即报错”改为“取最后连接的画布”。如果要保留，需同步改 `canvas-agent/README.md` 的对应说明。
  - `GET /debug`（需 Token），列出当前连接会话。只用于调试。
- 已修的既有问题：API 模式下点停止时，`canvas-client-page.tsx` 的工具异常捕获会重新抛出已中断的请求，`canvas-agent-runtime.ts` 在 `executeActions` 的异常捕获及返回后会立即检查 `signal.aborted`，不再把中断写成 `tool_error` / `tool_execution_failed` 污染会话记录。

## 接手后建议的下一步

1. 跑语法检查和构建。
2. 按 `pending-test.md` 实测 API 和 Codex 的截帧、找帧与首尾帧绑定，并回归手动续写、截图溯源与全屏预览。
3. 决定历史提交 `85c06d3` 中 `findSession` 的新行为和 `/debug` 是否需要，需要的话单独移植，并同步 `canvas-agent/README.md`。
4. 测试通过后，按 `AGENTS.md` 的文档流程更新 `docs/overview/features.md` 与 `CHANGELOG.md`，再提交。
5. 确认不再需要双分支后，删除本地 `feat/agent-video-frames`。
