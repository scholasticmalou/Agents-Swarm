// Dynamic Pluggable Engine Adapter Registry
// Auto-scans built-in drivers in src/adapters/*.mjs AND user drop-in plugins in ~/.agents-swarm/adapters/*.mjs,
// manages user overrides (enabled / custom binaryPath) in ~/.agents-swarm/engines.json,
// and dynamically probes installed engines & live model lists at runtime.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DATA_DIR, ensureDataDir } from "../store.mjs";
import { formatAgyStreamEvent } from "./antigravity.mjs";
import { formatCodexJsonEvent, readCodexCatalog } from "./codex.mjs";
import { formatDshStreamEvent, readDshCatalog } from "./dsh.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HARD_MAX_INSTANCES_PER_ENGINE = 3;
export const ENGINES_CONFIG_FILE = path.join(DATA_DIR, "engines.json");
export const USER_ADAPTERS_DIR = path.join(DATA_DIR, "adapters");

// Dynamic registry map (id -> adapter object with _source metadata)
export const ADAPTERS = {};

export function loadEnginesConfig() {
  try {
    if (!fs.existsSync(ENGINES_CONFIG_FILE)) return {};
    return JSON.parse(fs.readFileSync(ENGINES_CONFIG_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}

export function saveEnginesConfig(cfg) {
  try {
    ensureDataDir();
    fs.writeFileSync(ENGINES_CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf8");
  } catch {
    // non-fatal
  }
}

export function getEngineOverride(engineId) {
  const cfg = loadEnginesConfig();
  return cfg[engineId] || {};
}

export function setEngineOverride(engineId, patch) {
  const cfg = loadEnginesConfig();
  cfg[engineId] = { ...(cfg[engineId] || {}), ...patch };
  saveEnginesConfig(cfg);
  return cfg[engineId];
}

export function registerAdapter(adapter, source = "builtin") {
  if (!adapter || typeof adapter.id !== "string" || !adapter.id.trim()) return false;
  if (typeof adapter.probe !== "function" || typeof adapter.buildWorkerSpawn !== "function") return false;
  ADAPTERS[adapter.id] = {
    order: 100,
    iconUrl: "",
    accentColor: "#67d5ff",
    supportsEffort: false,
    efforts: [],
    capabilities: "",
    ...adapter,
    _source: source,
  };
  return true;
}

async function scanDirectoryAdapters(dirPath, source, cacheBust = false) {
  if (!fs.existsSync(dirPath)) return;
  let files = [];
  try {
    files = fs
      .readdirSync(dirPath)
      .filter((f) => f.endsWith(".mjs") && f !== "index.mjs" && f !== "utils.mjs" && !f.startsWith("_"));
  } catch {
    return;
  }
  for (const file of files) {
    const full = path.join(dirPath, file);
    try {
      const url = pathToFileURL(full).href + (cacheBust ? `?t=${Date.now()}` : "");
      const mod = await import(url);
      const adapter = mod.default || Object.values(mod).find((v) => v && typeof v === "object" && typeof v.probe === "function" && v.id);
      if (adapter) registerAdapter(adapter, source);
    } catch (err) {
      process.stderr.write(`[AdapterRegistry] Failed to load ${full}: ${err?.message || err}\n`);
    }
  }
}

/**
 * Dynamically discover and load all built-in drivers + user drop-in adapter plugins.
 */
export async function reloadAdapterRegistry({ cacheBustUserPlugins = false } = {}) {
  try {
    ensureDataDir();
    fs.mkdirSync(USER_ADAPTERS_DIR, { recursive: true });
  } catch {
    // non-fatal
  }
  await scanDirectoryAdapters(__dirname, "builtin", false);
  await scanDirectoryAdapters(USER_ADAPTERS_DIR, "user-plugin", cacheBustUserPlugins);
  return listAdapters();
}

// Initial automatic discovery at module load
await reloadAdapterRegistry();

export function getAdapter(engineId) {
  return ADAPTERS[engineId] || null;
}

export function listAdapters() {
  return Object.values(ADAPTERS).sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id));
}

export function isEngineEnabled(engineId, engineStatus = {}) {
  const override = getEngineOverride(engineId);
  if (typeof override.enabled === "boolean") return override.enabled;
  const st = engineStatus?.[engineId];
  if (st && typeof st.installed === "boolean") return st.installed;
  const adapter = getAdapter(engineId);
  if (adapter?.resolveBinary) {
    return Boolean(adapter.resolveBinary(override.binaryPath || "").found);
  }
  return true;
}

export function listAdapterMeta(engineStatus = {}) {
  const cfg = loadEnginesConfig();
  return listAdapters().map((a) => {
    const ov = cfg[a.id] || {};
    const st = engineStatus?.[a.id] || null;
    const resolved = a.resolveBinary ? a.resolveBinary(ov.binaryPath || "") : { found: true, binaryPath: "" };
    const installed = st && typeof st.installed === "boolean" ? st.installed : resolved.found;
    const enabled = typeof ov.enabled === "boolean" ? ov.enabled : installed;
    return {
      id: a.id,
      displayName: a.displayName || a.id,
      engineName: a.engineName || a.id,
      order: a.order ?? 100,
      iconUrl: a.iconUrl || "",
      accentColor: a.accentColor || "#67d5ff",
      supportsEffort: Boolean(a.supportsEffort),
      efforts: a.efforts || [],
      mcpMode: a.mcpMode || "none",
      mcpRegistered: Boolean(st?.mcpRegistered ?? (a.mcpMode === "dynamic")),
      canSetupMcp: typeof a.ensureMcp === "function",
      capabilities: a.capabilities || "",
      hardMaxInstances: HARD_MAX_INSTANCES_PER_ENGINE,
      source: a._source || "builtin",
      installed,
      enabled,
      binaryPath: st?.binaryPath || resolved.binaryPath || "",
      customPath: ov.binaryPath || "",
    };
  });
}

export function clampMaxInstances(n, fallback = 3) {
  const v = Number.parseInt(String(n ?? fallback), 10);
  if (!Number.isFinite(v)) return Math.min(HARD_MAX_INSTANCES_PER_ENGINE, Math.max(1, fallback));
  return Math.max(1, Math.min(HARD_MAX_INSTANCES_PER_ENGINE, v));
}

const VALID_SCALE_MODES = new Set(["lead_auto", "fixed", "negotiated"]);

export function normalizeRoster(rawRoster, legacyRoom = null) {
  let list = [];
  if (Array.isArray(rawRoster)) {
    list = rawRoster;
  } else if (legacyRoom && legacyRoom.worker && ADAPTERS[legacyRoom.worker]) {
    list = [
      {
        engine: legacyRoom.worker,
        model: legacyRoom.workerModel || "",
        effort: legacyRoom.workerEffort || "",
        writeMode: Boolean(legacyRoom.writeMode),
        maxInstances: 3,
        scaleMode: "lead_auto",
      },
    ];
  }

  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    const eng = typeof item === "string" ? item : item?.engine;
    if (!eng || !ADAPTERS[eng] || seen.has(eng)) continue;
    seen.add(eng);
    const obj = typeof item === "object" && item ? item : {};
    normalized.push({
      engine: eng,
      model: typeof obj.model === "string" ? obj.model : "",
      effort: typeof obj.effort === "string" ? obj.effort : "",
      roleName: typeof obj.roleName === "string" ? obj.roleName.trim() : "",
      systemPrompt: typeof obj.systemPrompt === "string" ? obj.systemPrompt.trim() : "",
      writeMode: Boolean(obj.writeMode),
      maxInstances: clampMaxInstances(obj.maxInstances, 3),
      scaleMode: VALID_SCALE_MODES.has(obj.scaleMode) ? obj.scaleMode : "lead_auto",
    });
  }
  return normalized;
}

export function normalizeRoomRecord(raw) {
  if (!raw || typeof raw !== "object") return raw;
  const fallbackLead = listAdapters()[0]?.id || "antigravity";
  const lead = ADAPTERS[raw.lead] ? raw.lead : fallbackLead;
  const roster = normalizeRoster(raw.roster, raw);
  const nativeSessions = { ...(raw.nativeSessions || {}) };
  if (raw.agyConversationId && !nativeSessions.antigravity) nativeSessions.antigravity = raw.agyConversationId;
  if (raw.codexThreadId && !nativeSessions.codex) nativeSessions.codex = raw.codexThreadId;

  return {
    ...raw,
    lead,
    leadModel: typeof raw.leadModel === "string" ? raw.leadModel : "",
    leadEffort: typeof raw.leadEffort === "string" ? raw.leadEffort : (lead === "codex" ? (raw.workerEffort || "") : ""),
    leadPrompt: typeof raw.leadPrompt === "string" ? raw.leadPrompt.trim() : "",
    roleTemplateId: typeof raw.roleTemplateId === "string" ? raw.roleTemplateId.trim() : "",
    worktreeIsolation: raw.worktreeIsolation !== false,
    verifyCommand: typeof raw.verifyCommand === "string" ? raw.verifyCommand.trim() : "",
    writeMode: Boolean(raw.writeMode),
    roster,
    worker: roster[0]?.engine || "",
    nativeSessions,
    workerSlots: raw.workerSlots && typeof raw.workerSlots === "object" ? raw.workerSlots : {},
    agyConversationId: nativeSessions.antigravity || raw.agyConversationId || "",
    codexThreadId: nativeSessions.codex || raw.codexThreadId || "",
  };
}

export { formatAgyStreamEvent, formatCodexJsonEvent, formatDshStreamEvent, readCodexCatalog, readDshCatalog };
