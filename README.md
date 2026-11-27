# Agents Swarm

> **引擎中立的本地多智能体协作桌面工作台（Electron + Node.js）**  
> 统筹编排本机多个异构 AI CLI 引擎（Antigravity / Codex / DeepSeek `dsh` / Claude Code / Grok Build 以及热插拔自定义插件），同时 **100% 保持各引擎的原生上下文、Prompt Cache 与原生压缩机制**。

---

## 核心特性

### 1. 原生上下文零破坏 & 部门常驻槽位
- **零外部上下文拼接**：每个引擎始终使用自身原生会话与缓存（`agy --resume`、`codex exec resume`、`dsh --session-id`、`claude --resume` 等），绝不破坏模型原生的上下文压缩与缓存命中率。
- **常驻协作者槽位复用**：协作室内按部门人数上限维护持久化槽位，默认自动复用空闲协作者的原生会话上下文（支持通过 `fresh_session: true` 按需开启干净盲审会话）。
- **原生会话一键定位**：顶栏与蜂群执行轨内点击会话 ID 芯片，左键复制原生续聊命令，右键 / `Shift+点击` 直接打开对应引擎的原生会话日志。

### 2. 多引擎自动发现与零配置 MCP 接入
- 自动探测本机已安装的 CLI 引擎并动态拉取最新可用模型列表（支持自定义路径与启停开关）。
- **热插拔扩展**：将自定义 `*.mjs` 适配器放入 `~/.agents-swarm/adapters/` 即可动态注册新引擎。
- **零侵入 MCP 编排**：`codex`、`dsh`、`claude` 支持运行时动态注入 `swarm_orchestrator` MCP；`antigravity` 与 `grok` 支持自动检测与一键补齐注册。

### 3. 1vN 指挥室 & 可折叠蜂群执行轨
- **严格组织阵容约束**：支持单引擎纯净模式、1v1 协作与 1vN 多部门协作，按部门设定并发上限与只读 / 可写权限边界。
- **任务看板 & 按任务执行轨**：自动维护 `communication/BOARD.md` 任务看板；蜂群面板采用单列可折叠执行轨（运行中自动展开、已完成按任务收拢并标注执行角色与槽位）。
- **流式命令去噪透视**：自动剥离 Shell 包装噪声、按 `itemId` 同行更新状态，点击任意步骤即可展开完整命令参数、输出与退出码。

### 4. Git Worktree 写隔离 & Diff 验收门禁台
- 可写 Worker 自动在独立 Git Worktree 分支内执行修改，互不污染主工作区。
- 支持配置自动 / 手动 **Verification Gate（验收门禁命令）**、可视化 Unified Diff 审查，以及一键三方合并回主工作区或一键丢弃回滚。

### 5. 多方研讨会（圆桌讨论 / 红蓝盲辩）
- 支持多个异构模型围绕同一议题进行多轮圆桌研讨或无锚定红蓝盲辩（增量 Delta 广播，保留各自原生上下文）。
- 讨论收敛后可一键生成纪要并直接晋升为 **1vN 指挥室 + Task Board** 落地执行。

### 6. 角色提示词模板库 & AI 自动生成
- 内置精选角色模板并常驻保存于 `role/` 目录，支持在线增删改查或由主控 / 指定引擎按需求自动生成角色配置，仅在首轮注入以节省 Token。

### 7. 现代桌面阅读与个性化视觉体验
- **离线排版引擎**：内置离线 **KaTeX**（完整支持 `$$...$$`、`\[...\]`、`\(...\)`、`$...$` 数学公式）、**Marked (GFM)** 与 **Highlight.js** 多语言代码高亮，支持可点击的本地 `file://` 链接与原生桌面右键菜单。
- **分层降噪对话流**：用户轻气泡 + 紧凑可折叠的内部派单/汇报过程条 + 宽幅纯净主控答复卡片。
- **多主题与材质切换**：支持深/浅色模式、「现代工作台 / 轻盈玻璃」材质切换，以及中立星阵、研讨会专属主题与基米 / 白龙 / 大肥鱼多套标准 & 二创主题。
- **细粒度记录清理**：支持单条消息删除、单条执行轨删除、单份 `communication/` 归档文件删除，以及协作室记录清空与原生会话重置。

---

## 目录结构

```text
AgentsSwarm/
├── src/
│   ├── main.mjs                  # Electron 主进程与原生右键菜单
│   ├── preload.cjs               # 安全 IPC 桥
│   ├── engine.mjs                # Local Hub (HTTP + SSE + 主控调度 + /vendor 离线托管)
│   ├── swarm-runtime.mjs         # 1vN 并行蜂群运行时、常驻槽位、并发队列与 Task Board
│   ├── seminar-runtime.mjs       # 圆桌研讨会与红蓝盲辩运行时
│   ├── worktree.mjs              # Git Worktree 写隔离、验收门禁与三方合并
│   ├── roles.mjs                 # 角色提示词模板库管理与 AI 生成
│   ├── store.mjs                 # 持久化存储 (~/.agents-swarm/) 与 communication/ 归档
│   ├── adapters/                 # 内置引擎驱动 (antigravity / codex / dsh / claude / grok)
│   ├── mcp/                      # 客户端内置 MCP 服务（swarm_orchestrator 等）
│   └── renderer/                 # 模块化前端 UI (HTML + CSS + ESM)
├── role/                         # 内置与自定义角色提示词模板 (*.json)
├── assets/                       # 应用图标 (.ico / .png / .svg)
├── icon_assets/                  # 引擎图标与主题视觉素材
└── create-shortcut.ps1           # Windows 桌面快捷方式生成脚本
```

---

## 快速开始

### 环境要求
- Node.js `>= 20`
- 至少安装一个受支持的本地 AI CLI 引擎（如 `agy`、`codex`、`dsh`、`claude`、`grok` 等）

### 安装与启动

```bash
git clone https://github.com/scholasticmalou/Agents-Swarm.git
cd Agents-Swarm
npm install
npm start
```

Windows 下可运行以下脚本创建桌面快捷方式：

```powershell
powershell -ExecutionPolicy Bypass -File .\create-shortcut.ps1
```

---

## 数据与隐私边界
- 客户端持久化配置与实时事件流保存在本机 `~/.agents-swarm/`。
- 项目级 Agent 协作归档与任务看板保存在目标项目目录下的 `communication/`。
- 各 AI 引擎的鉴权、会话记录与模型调用均完全复用本机已登录的官方 CLI，本客户端不收集或上传任何凭证与对话数据。
