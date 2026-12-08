---
title: 交接文档
description: 接手开发时需要先知道的项目结构、Agent 数据流、当前进度和本机环境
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

服务鉴权：除 `GET /config` 外都要求 `x-canvas-agent-token`（`/events` 用 query 参数 `token`），并且只接受 `127.0.0.1` / `localhost` 的 Host。Token 保存在 `~/.infinite-canvas/codex-agent.json`。

视频相关的两类工具不要混用：

- **看视频内容**：上游实现的视频分析。后端用 FFmpeg 抽帧（`service/canvas_agent_video.go`，接口 `/api/v1/canvas/video-analysis`）。API 模式的工具叫 `analyze_video`，独立于 `CANVAS_AGENT_TOOLS` 定义；Codex 模式和外部 MCP 里叫 `extract_video_frames`，在 `canvas-agent/index.mjs` 中定义，只在网页连接时声明支持视频（`videoMedia`）才注册。返回的画面只供模型观察，不是画布节点。
- **把某一帧存成图片节点**：`extract_video_frame`，见下方“当前进度”。

Skill：系统 Skill 文本在 `canvas/agent/skills/*.ts`，`core.ts` 是总规则；后端也有 Skill 存储（`service/agent_skill*.go`）。

## 当前进度

- 分支 `jian-in/agent-extract-video-frame`，基于上游 `main` 的 `0beced6`。`origin` 指向上游仓库，个人改动推送到自己的 fork。
- 本分支把 `extract_video_frame` 工具移植到了最新 `main`：从视频节点按首帧、尾帧或指定秒数截取画面，保存为真实图片节点并连回来源视频。API 模式、Codex 模式和外部 MCP 都能调用。涉及文件：
  - `canvas-agent-tools.ts`：工具定义、参数校验、进度文案。
  - `canvas-client-page.tsx`：执行分支。来源视频未就绪（生成中、停止中、已停止、失败、无媒体）时拒绝；截帧或上传期间来源视频被删除、替换或状态变化时，不创建节点，并删除已上传的图片。
  - `canvas-assistant-panel.tsx`：把停止信号传给工具执行。
  - `utils/canvas-video-frame.ts`：截帧支持取消，有 30 秒总超时和单步 10 秒超时，指定时间超出视频时长时报错。右键菜单的手动截帧也走这个函数，同样受超时限制。
  - `skills/core.ts`、`skills/video-extension.ts`：工具说明，并写明它与视频分析工具的分工。
- 均未实测，验证清单见 `docs/progress/pending-test.md`。按 `AGENTS.md`，语法检查和构建也未执行。
- 本地旧分支 `feat/agent-video-frames`（`85c06d3`、`ea08fd0`，未推送）已被本分支取代。它的另一个功能“引用视频时自动均匀抽帧给模型看”与上游视频分析重叠，已放弃，没有移植。
- 旧分支上还有两处未移植、待决定的改动：
  - `canvas-agent/index.mjs` 的 `findSession`：未指定 `CANVAS_AGENT_CLIENT_ID` 时，从“连接多个画布即报错”改为“取最后连接的画布”。如果要保留，需同步改 `canvas-agent/README.md` 的对应说明。
  - `GET /debug`（需 Token），列出当前连接会话。只用于调试。
- 已知未修的既有问题：API 模式下点停止时，正在执行的工具抛出的中断错误会被 `canvas-client-page.tsx` 的工具执行异常处理记成 `tool_error`，并在本轮写入会话记录（`canvas-agent-runtime.ts` 的 `executeActions` 之后没有立即检查中断）。所有工具都受影响，不是本分支引入的。
- `CHANGELOG.md` 的 `Unreleased` 还没有写这次变更。

## 本机环境

开发机相关的端口、插件、未跟踪文件等说明写在本地文件 `docs/progress/handoff.local.md`，该文件不进仓库；换机器接手时按自己的环境另写一份。

## 接手后建议的下一步

1. 跑语法检查和构建。
2. 按 `pending-test.md` 实测 `extract_video_frame`，API 与 Codex 两种模式各走一遍。
3. 决定 `findSession` 的新行为和 `/debug` 是否需要，需要的话从旧分支单独移植，并同步 `canvas-agent/README.md`。
4. 测试通过后，按 `AGENTS.md` 的文档流程更新 `docs/overview/features.md` 与 `CHANGELOG.md`，再提交。
5. 确认不再需要后，删除旧分支 `feat/agent-video-frames`。
