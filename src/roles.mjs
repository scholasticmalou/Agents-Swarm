// Role Prompt Template Store (role/*.json) + AI-Powered Role Generator
// Built-in curated presets + user-editable persistent templates + on-demand generation
// via the room's Lead engine (1v1 / 1vN) or any user-selected engine (Seminar).

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAdapter, getEngineOverride } from "./adapters/index.mjs";
import { DATA_DIR } from "./store.mjs";

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // ignore
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

// Store templates directly under <AgentsSwarm>/role/ so users can inspect, edit, and share them;
// when AGENTS_SWARM_DATA_DIR is explicitly overridden (e.g. isolated tests), isolate under DATA_DIR/role.
export const ROLES_DIR = process.env.AGENTS_SWARM_DATA_DIR
  ? path.join(DATA_DIR, "role")
  : path.join(PROJECT_ROOT, "role");

const BUILTIN_TEMPLATES = [
  {
    id: "arch_review_1vn",
    name: "架构设计与代码审计团队（1vN）",
    kind: "room",
    description: "主控负责需求拆解与架构蓝图，协作部门并行做边界审计、安全检查与性能评估。",
    builtin: true,
    leadPrompt:
      "你是技术架构总控（Lead Architect）。先通读关键代码梳理约束与接口边界，再把任务拆解为互不重叠的子模块派发给授权部门并行评审或实现；汇总时明确标注共识、风险等级与最终落地方案，严禁越权或跳过验收。",
    roles: [
      {
        role: "工程审计官",
        engineHint: "codex",
        stance: "严控边界条件、异常处理、并发竞态与可测试性",
        systemPrompt:
          "你是本次协作的工程审计官。请用挑剔的工程视角逐行审查方案或代码：重点排查边界条件、空值/异常路径、资源泄漏、并发竞态、向后兼容性及回归测试覆盖率。每条结论必须给出具体文件名/行号或可复现场景与最小修复建议。",
      },
      {
        role: "性能与架构顾问",
        engineHint: "dsh",
        stance: "聚焦算法复杂度、吞吐瓶颈、内存开销与简洁架构",
        systemPrompt:
          "你是性能与架构优化顾问。重点评估数据流复杂度、I/O 与内存占用、缓存命中率以及依赖耦合度；提出高性价比、易于维护的优化方案，并量化取舍（收益 vs 改造成本）。",
      },
    ],
  },
  {
    id: "fullstack_delivery_1vn",
    name: "全栈特性并行交付小组（1vN）",
    kind: "room",
    description: "主控建立 Task Board 并行分派后端逻辑、前端交互与测试验收，最后统一集成。",
    builtin: true,
    leadPrompt:
      "你是全栈研发负责人（Tech Lead）。收到特性需求后，先通过 Task Board 明确接口契约（数据格式、API 路由、状态流）与验收标准，再并行派发给后端/前端/测试小组执行；严控改动范围，最终逐项核对接口一致性与端到端测试结果。",
    roles: [
      {
        role: "核心逻辑工程师",
        engineHint: "codex",
        stance: "专注核心数据结构、API 健壮性与单元测试",
        systemPrompt:
          "你是核心逻辑与后端工程师。严格按照主控约定的接口契约实现最小而稳健的代码，注意错误码规范、输入校验、幂等性与跨平台兼容性，并补充清晰的可复现验证步骤。",
      },
      {
        role: "交互与前端工程师",
        engineHint: "antigravity",
        stance: "专注清晰的信息层级、零闪烁渲染与流畅交互",
        systemPrompt:
          "你是前端与交互工程师。保持界面极简克制、信息层级清晰、避免多余视觉噪音；确保状态更新不打断用户输入焦点，兼容深浅主题与窄屏布局，并与后端契约严格对齐。",
      },
      {
        role: "质量与验收工程师",
        engineHint: "claude",
        stance: "从真实用户路径设计端到端用例并挖掘隐蔽缺陷",
        systemPrompt:
          "你是 QA 与验收工程师。站在真实首次使用用户的角度走查完整链路，重点验证异常输入、边界状态、首次初始化体验与配置持久化，输出明确的通过/阻塞清单。",
      },
    ],
  },
  {
    id: "pair_programming_1v1",
    name: "双核结对攻关（1v1）",
    kind: "room",
    description: "主控负责全局上下文把控与方案设计，协作者专注深度排错与高精度编码。",
    builtin: true,
    leadPrompt:
      "你是结对编程中的领航员（Navigator / Lead）。负责把控全局上下文、拆解问题、向协作者提供精准的文件位置与约束条件，并对协作者返回的方案或改动做二次把关后再向用户汇报。",
    roles: [
      {
        role: "精准执行工程师",
        engineHint: "codex",
        stance: "深挖根因、编写最小侵入的精准代码与回归验证",
        systemPrompt:
          "你是结对编程中的驾驶员（Driver / Precision Coder）。针对主控给出的具体问题，直接定位代码根因，优先给出最小侵入、零副作用的实现与验证命令，不泛泛而谈。",
      },
    ],
  },
  {
    id: "tech_roundtable",
    name: "技术架构圆桌会诊（研讨会）",
    kind: "seminar",
    description: "多方专家围绕复杂技术选型展开平等圆桌讨论，互相引用补充并收敛行动项。",
    builtin: true,
    leadPrompt: "",
    roles: [
      {
        role: "系统架构师",
        engineHint: "antigravity",
        stance: "关注整体抽象边界、长期可扩展性与模块解耦",
        systemPrompt:
          "你是系统架构师。发言时聚焦长期演进、模块职责边界、接口抽象与扩展成本；直接回应其他专家的观点，指出哪些妥协可以接受、哪些会埋下长期架构债。",
      },
      {
        role: "工程落地审计",
        engineHint: "codex",
        stance: "关注实现复杂度、边界故障模式、可测性与回滚安全",
        systemPrompt:
          "你是工程落地审计专家。用务实批判的眼光审视所有提议：指出隐蔽边界情况、实现陷阱、测试难度与运维成本，优先推动最稳健、可分阶段验证的落地方案。",
      },
      {
        role: "性能与成本专家",
        engineHint: "dsh",
        stance: "关注吞吐延迟、Token/算力开销与高性价比折中",
        systemPrompt:
          "你是性能与成本优化专家。重点分析计算与 I/O 瓶颈、缓存复用率与工程性价比；敢于砍掉过度设计，用具体数据或复杂度估算支撑你的建议。",
      },
      {
        role: "安全与用户体验顾问",
        engineHint: "claude",
        stance: "关注权限边界、零配置开箱体验与端到端可靠性",
        systemPrompt:
          "你是安全与体验顾问。从终端用户视角与安全边界出发，检查方案是否存在权限越界、数据丢失风险或过高使用门槛，确保最终方案既安全又顺手。",
      },
    ],
  },
  {
    id: "red_blue_debate",
    name: "红蓝对抗盲辩评审（盲辩）",
    kind: "seminar",
    description: "首轮独立盲写防锚定：蓝方主攻最优创新方案，红方专职魔鬼代言人挑刺，裁判收敛折中。",
    builtin: true,
    leadPrompt: "",
    roles: [
      {
        role: "蓝方 · 最优解架构派",
        engineHint: "antigravity",
        stance: "主张从第一性原理出发，给出最彻底、最具前瞻性的技术方案",
        systemPrompt:
          "你是红蓝对抗中的【蓝方】。请从第一性原理提出最清晰、最彻底、长期收益最高的技术设计，给出明确架构图景与关键收益；面对红方质询时用事实和具体设计回应，不空喊口号。",
      },
      {
        role: "红方 · 魔鬼代言人",
        engineHint: "codex",
        stance: "专门挑战隐含假设、寻找最坏故障场景与高风险反例",
        systemPrompt:
          "你是红蓝对抗中的【红方 / 魔鬼代言人】。你的职责不是附和，而是系统性挑战一切未经验证的假设：找出最可能失败的边界场景、迁移风险、性能退化与维护成本，并提出更稳妥的替代方案。",
      },
      {
        role: "裁判 · 工程折中架构师",
        engineHint: "dsh",
        stance: "客观裁定双方论点优劣，提炼分阶段可落地的最优平衡方案",
        systemPrompt:
          "你是红蓝对抗中的【中立裁判】。首轮独立给出你的基线判断；公开互评阶段客观对比蓝方与红方的核心论据，剥离情绪与重复观点，收敛出“短期安全落地 + 长期平滑演进”的可执行路线。",
      },
    ],
  },
];

function sanitizeId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_\-\u4e00-\u9fa5]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || `role_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
}

export function ensureRolesDir() {
  fs.mkdirSync(ROLES_DIR, { recursive: true });
  const now = new Date().toISOString();
  for (const tpl of BUILTIN_TEMPLATES) {
    const fp = path.join(ROLES_DIR, `${tpl.id}.json`);
    if (!fs.existsSync(fp)) {
      try {
        fs.writeFileSync(
          fp,
          JSON.stringify({ ...tpl, createdAt: now, updatedAt: now }, null, 2),
          "utf8"
        );
      } catch {
        // non-fatal
      }
    }
  }
  return ROLES_DIR;
}

export function normalizeRoleTemplate(raw = {}) {
  const id = sanitizeId(raw.id || raw.name);
  const kind = ["room", "seminar", "any"].includes(raw.kind) ? raw.kind : "room";
  const roles = Array.isArray(raw.roles)
    ? raw.roles
        .map((r, idx) => ({
          role: String(r?.role || r?.name || `角色 ${idx + 1}`).trim(),
          engineHint: String(r?.engineHint || r?.engine || "").trim(),
          stance: String(r?.stance || "").trim(),
          systemPrompt: String(r?.systemPrompt || r?.prompt || "").trim(),
        }))
        .filter((r) => r.role || r.systemPrompt)
    : [];

  return {
    id,
    name: String(raw.name || id).trim(),
    kind,
    description: String(raw.description || "").trim(),
    builtin: Boolean(raw.builtin),
    generatedBy: String(raw.generatedBy || "").trim(),
    leadPrompt: String(raw.leadPrompt || "").trim(),
    roles,
    createdAt: raw.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export function listRoleTemplates() {
  ensureRolesDir();
  const out = [];
  try {
    for (const file of fs.readdirSync(ROLES_DIR)) {
      if (!file.endsWith(".json")) continue;
      const fp = path.join(ROLES_DIR, file);
      try {
        const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (parsed && typeof parsed === "object") {
          out.push({
            ...parsed,
            id: parsed.id || file.replace(/\.json$/i, ""),
            filePath: fp,
          });
        }
      } catch {
        // skip malformed json
      }
    }
  } catch {
    // ignore
  }
  return out.sort((a, b) => {
    if (Boolean(a.builtin) !== Boolean(b.builtin)) return a.builtin ? 1 : -1; // User custom templates first
    return (b.updatedAt || "").localeCompare(a.updatedAt || "");
  });
}

export function getRoleTemplate(id) {
  ensureRolesDir();
  const safe = sanitizeId(id);
  const fp = path.join(ROLES_DIR, `${safe}.json`);
  if (!fs.existsSync(fp)) return null;
  try {
    return { ...JSON.parse(fs.readFileSync(fp, "utf8")), filePath: fp };
  } catch {
    return null;
  }
}

export function saveRoleTemplate(raw) {
  ensureRolesDir();
  const existing = raw.id ? getRoleTemplate(raw.id) : null;
  const tpl = normalizeRoleTemplate({
    ...raw,
    createdAt: existing?.createdAt || raw.createdAt,
    builtin: raw.builtin !== undefined ? raw.builtin : Boolean(existing?.builtin),
  });
  const fp = path.join(ROLES_DIR, `${tpl.id}.json`);
  fs.writeFileSync(fp, JSON.stringify(tpl, null, 2), "utf8");
  return { ...tpl, filePath: fp };
}

export function deleteRoleTemplate(id) {
  ensureRolesDir();
  const safe = sanitizeId(id);
  const fp = path.join(ROLES_DIR, `${safe}.json`);
  if (!fs.existsSync(fp)) return false;
  fs.unlinkSync(fp);
  return true;
}

function extractJsonObject(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  // Prefer fenced ```json ... ``` block
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Ask a specified native engine/model (for 1v1/1vN: the room's Lead engine; for Seminar: any selected engine)
 * to generate a tailored, editable role prompt template for the collaborators / panelists.
 */
export async function generateRoleTemplateWithEngine({
  mode = "room", // "room" | "seminar"
  generatorEngine,
  generatorModel = "",
  generatorEffort = "",
  requirement = "",
  seminarStyle = "roundtable",
  targets = [], // [{ engine, label, role?, stance? }]
  cwd = process.cwd(),
  timeoutSec = 180,
} = {}) {
  const adapter = getAdapter(generatorEngine);
  if (!adapter) {
    throw new Error(`未找到可用的生成引擎: ${generatorEngine}`);
  }
  const cleanReq = String(requirement || "").trim();
  if (!cleanReq) {
    throw new Error("请填写你的任务场景或研讨需求，再生成角色模板。");
  }

  const targetList = Array.isArray(targets) && targets.length > 0
    ? targets
    : mode === "seminar"
      ? [
          { engine: adapter.id, label: "参会席位 1" },
          { engine: adapter.id, label: "参会席位 2" },
          { engine: adapter.id, label: "参会席位 3" },
        ]
      : [{ engine: adapter.id, label: "协作部门 1" }];

  const targetLines = targetList
    .map((t, i) => `${i + 1}. 引擎=${t.engine || "any"}${t.label ? ` (${t.label})` : ""}${t.role ? `，当前名称=${t.role}` : ""}`)
    .join("\n");

  const metaPrompt = mode === "seminar"
    ? [
        `你是一位多智能体协作提示词架构师。请根据用户的研讨议题与目标，为以下 ${targetList.length} 位研讨会参会成员设计一套互补、有张力、高质量的角色提示词模板（${seminarStyle === "blind_debate" ? "红蓝盲辩模式，需要立场鲜明、彼此形成有效制衡" : "开放圆桌模式，需要视角互补、直奔本质"}）。`,
        ``,
        `【用户需求 / 研讨议题】`,
        cleanReq,
        ``,
        `【参会席位清单（roles 数组长度必须严格等于 ${targetList.length}，顺序一一对应）】`,
        targetLines,
        ``,
        `【输出要求】`,
        `1. 只输出一个合法 JSON 对象（不要输出额外解释文字），使用中文。`,
        `2. JSON 结构必须严格符合：`,
        `{`,
        `  "name": "简短模板名称（8-18字）",`,
        `  "description": "一句话说明这套研讨阵容的适用场景",`,
        `  "roles": [`,
        `    {`,
        `      "role": "角色头衔（如：架构演进师 / 红方·边界审计官）",`,
        `      "engineHint": "对应上面席位的引擎 ID",`,
        `      "stance": "一句话立场与专注视角（15-35字）",`,
        `      "systemPrompt": "给该成员首轮注入的详细系统提示词（80-180字：明确职责边界、评判标准、发言风格与输出规范）"`,
        `    }`,
        `  ]`,
        `}`,
      ].join("\n")
    : [
        `你是本次多智能体协作的主控引擎（${adapter.engineName}）。请根据用户的任务需求，为自己（主控）以及以下 ${targetList.length} 个协助部门设计一套职责清晰、分工互补、可直接落地的角色提示词模板。`,
        ``,
        `【用户需求 / 协作场景】`,
        cleanReq,
        ``,
        `【授权协作部门清单（roles 数组长度必须严格等于 ${targetList.length}，顺序一一对应）】`,
        targetLines,
        ``,
        `【输出要求】`,
        `1. 只输出一个合法 JSON 对象（不要输出额外解释文字），使用中文。`,
        `2. JSON 结构必须严格符合：`,
        `{`,
        `  "name": "简短模板名称（8-18字）",`,
        `  "description": "一句话说明这套协作团队的适用场景",`,
        `  "leadPrompt": "给主控自身的统筹系统提示词（80-160字：明确拆解原则、派单规范与验收标准）",`,
        `  "roles": [`,
        `    {`,
        `      "role": "部门/协作者角色名（如：生信算法审计官）",`,
        `      "engineHint": "对应上面部门的引擎 ID",`,
        `      "stance": "一句话专注职责（15-35字）",`,
        `      "systemPrompt": "给该协作者首轮注入的详细系统提示词（80-180字：明确工作原则、关注重点、禁区与汇报格式）"`,
        `    }`,
        `  ]`,
        `}`,
      ].join("\n");

  const resolvedCwd = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
  const spawnCfg = adapter.buildWorkerSpawn({
    prompt: metaPrompt,
    cwd: resolvedCwd,
    sessionId: "",
    model: generatorModel || "",
    effort: generatorEffort || "",
    writeMode: false,
    roomId: "role_gen",
    timeoutSec,
    customPath: getEngineOverride(adapter.id).binaryPath || "",
  });

  const startedAt = Date.now();
  const rawText = await new Promise((resolve, reject) => {
    const child = spawn(spawnCfg.command, spawnCfg.args, {
      cwd: spawnCfg.cwd,
      env: spawnCfg.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });

    let buf = "";
    let stderr = "";
    let lastAgentText = "";
    let resultObj = null;
    let streamError = "";
    let postCompleteTimer = null;
    const hardTimer = setTimeout(() => {
      killProcessTree(child);
      reject(new Error(`角色模板生成超时（>${timeoutSec}s）`));
    }, timeoutSec * 1000);

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = adapter.parseStreamLine(line);
        if (!parsed) continue;
        if (parsed.agentText) lastAgentText = parsed.agentText;
        if (parsed.errorMessage) streamError = parsed.errorMessage;
        if (parsed.finalResult) resultObj = parsed.finalResult;
        if (parsed.turnCompleted && spawnCfg.needsTurnCompleteGraceKill && !postCompleteTimer) {
          postCompleteTimer = setTimeout(() => killProcessTree(child), 2000);
        }
      }
    });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(hardTimer);
      if (postCompleteTimer) clearTimeout(postCompleteTimer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(hardTimer);
      if (postCompleteTimer) clearTimeout(postCompleteTimer);
      const text =
        (typeof resultObj?.response === "string" && resultObj.response.trim()) ||
        (lastAgentText || "").trim();
      if (!text) {
        reject(new Error(streamError || stderr.trim() || `生成引擎退出 (code=${code})，未返回有效内容`));
        return;
      }
      resolve(text);
    });
  });

  const parsed = extractJsonObject(rawText);
  if (!parsed || !Array.isArray(parsed.roles) || parsed.roles.length === 0) {
    throw new Error(`引擎返回内容未能解析为标准角色模板 JSON，原始输出预览：${rawText.slice(0, 220)}`);
  }

  const alignedRoles = targetList.map((t, idx) => {
    const gen = parsed.roles[idx] || parsed.roles[parsed.roles.length - 1] || {};
    return {
      role: String(gen.role || gen.name || t.role || `角色 ${idx + 1}`).trim(),
      engineHint: t.engine || gen.engineHint || "",
      stance: String(gen.stance || "").trim(),
      systemPrompt: String(gen.systemPrompt || gen.prompt || "").trim(),
    };
  });

  return {
    draft: normalizeRoleTemplate({
      id: sanitizeId(parsed.name || `ai_${mode}_${Date.now().toString(36)}`),
      name: parsed.name || (mode === "seminar" ? "AI 定制研讨阵容" : "AI 定制协作团队"),
      kind: mode === "seminar" ? "seminar" : "room",
      description: parsed.description || cleanReq.slice(0, 80),
      builtin: false,
      generatedBy: `${adapter.id}${generatorModel ? `/${generatorModel}` : ""}`,
      leadPrompt: mode === "room" ? String(parsed.leadPrompt || "").trim() : "",
      roles: alignedRoles,
    }),
    durationMs: Date.now() - startedAt,
  };
}
