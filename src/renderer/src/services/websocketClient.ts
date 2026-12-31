import { io, type Socket } from "socket.io-client";
import { reactive } from "vue";
import mitt from "mitt";
import {
  getTokenFromClient,
  logoutToken,
  getUserSetting,
  getAiSetting,
} from "../api/user";
import { stickerPsdSetApi } from "../api/stickerPsdSet";
import photoshopApi from "../api/photoshop";
import {
  type BrowserAutomationErrorDetail,
  checkUploaderBrowserHealth,
  checkUploaderStatus,
  closeUploaderBrowser,
  connectUploaderBrowser,
  createUploaderProfile,
  deleteUploaderProfile,
  executeUploaderBrowserDebug,
  focusUploaderBrowser,
  forceCloseUploaderBrowser,
  getUploaderBrowserSmallFeatures,
  getUploaderLoginStatus,
  getUploaderProfileDetail,
  getUploaderProfiles,
  getUploaderBrowserPages,
  getUploaderBrowserStatus,
  getUploaderEcomCollectCapabilities,
  getUploaderEcomCollectPlatforms,
  getUploaderPlatforms,
  getUploaderTaskDetail,
  getUploaderTaskList,
  getUploaderTaskLogs,
  isUploaderBrowserReady,
  openUploaderLink,
  openUploaderPlatform,
  publishByUploader,
  runUploaderBrowserSmallFeature,
  runUploaderEcomCollect,
  switchUploaderProfile,
  updateUploaderProfile,
  type UploaderEcomCollectCapabilitySchema,
} from "../api/uploader";
import {
  buildPublishTaskCapabilitySummary,
  executePublishQueueTask,
  stopPublishQueueTaskExecution,
  type PublishTaskRuntimeSnapshot,
} from "./publishTaskDispatch";
import {
  platformTaskAutoState,
  notifyPlatformTaskPushed,
  setPlatformTaskClientRuntimeProvider,
  setPlatformTaskRuntimeCallback,
  syncPlatformAutoDispatchConfig,
  stopPlatformTaskPolling,
} from "./platformTaskPolling";
import { executeEcomSelectionSupplyMatchTask } from "./ecomSelectionSupplyMatch";
import { getRemoteApiBase, getWsEndpoint, setServiceMode } from "../config/api";
import { logger } from "./logger";
import {
  buildPsdSmartObjectMappings,
  isSlotDisabled,
  resolveSlotFixedImageSource,
} from "./psdSmartObjectMapping";

type UploaderProfilesResponse = Awaited<ReturnType<typeof getUploaderProfiles>>;

type WsStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "error";

const CLIENT_SOURCE = "客户端";
const HEARTBEAT_INTERVAL = 10_000;
const HEARTBEAT_TIMEOUT = 35_000;
const HIDDEN_HEARTBEAT_TIMEOUT = 120_000;
const WS_STALE_RECONNECT_MS = 75_000;
const WS_RECOVERY_DEBOUNCE_MS = 5_000;
const UPLOADER_RUNTIME_SYNC_INTERVAL = 4_000;
const PHOTOSHOP_RUNTIME_SYNC_INTERVAL = 8_000;
const PHOTOSHOP_RUNTIME_FAILURE_GRACE_COUNT = 2;
const IMAGE_PROCESSING_RUNTIME_SYNC_INTERVAL = 8_000;
const VIDEO_TEMPLATE_RUNTIME_SYNC_INTERVAL = 5_000;
const IMAGE_PROCESSING_REQUEST_TIMEOUT_MS = 20_000;
const IMAGE_PROCESSING_HEALTH_TIMEOUT_MS = 2_500;
const IMAGE_PROCESSING_TASK_TIMEOUT_MS = 5 * 60_000;
const IMAGE_PROCESSING_META_CACHE_TTL_MS = 60_000;
const IMAGE_PROCESSING_LOCAL_BASE = "electron://image-tool";
const REMOTION_REQUEST_TIMEOUT_MS = 30_000;
const REMOTION_HEALTH_TIMEOUT_MS = 15_000;
const REMOTION_TEMPLATE_REQUEST_TIMEOUT_MS = 15_000;
const REMOTION_RENDER_CREATE_TIMEOUT_MS = 5 * 60_000;
const REMOTION_RENDER_QUERY_TIMEOUT_MS = 60_000;
const REMOTION_TEMPLATE_CACHE_TTL_MS = 60_000;
const REMOTION_RECORD_PROGRESS_PERSIST_STEP = 10;
const REMOTION_RECORD_PROGRESS_PERSIST_INTERVAL_MS = 15_000;
const REMOTION_LOCAL_BASE = "electron://video-template";
const DEFAULT_WS_ENDPOINT = import.meta.env.VITE_WS_ENDPOINT || getWsEndpoint();
const IDENTITY_STORAGE_KEY = "yishe.ws.identity";
const BROWSER_AUTOMATION_DISPATCH_STORAGE_KEY =
  "yishe.browserAutomation.autoDispatchEnabled";
const BROWSER_AUTOMATION_MANUAL_CLOSE_STORAGE_KEY =
  "yishe.browserAutomation.manualClosed";
const PS_AUTOMATION_DISPATCH_STORAGE_KEY =
  "yishe.psAutomation.autoDispatchEnabled";
const NETWORK_CACHE_TTL = 10 * 60 * 1000; // 10 minutes
const LOCATION_ENDPOINT = "https://ipapi.co/json/";
const PLUGIN_KEY_ALIASES: Record<string, string> = {
  photoshop: "ps-automation",
  uploader: "browser-automation",
  browser: "browser-automation",
  images: "image-processing",
  "yishe-images": "image-processing",
  remotion: "video-template",
  "remotion-video": "video-template",
  tts: "ai-tts",
  "ai-voice": "ai-tts",
};
const LEGACY_SERVICE_KEYS: Record<string, string> = {
  "ps-automation": "photoshop",
  "browser-automation": "uploader",
  "image-processing": "images",
  "local-service": "localService",
  "video-template": "video-template",
  "ai-tts": "ai-tts",
  "file-download": "fileDownload",
};

function getNativeApi() {
  if (typeof window === "undefined") {
    return undefined;
  }

  return (window as typeof window & { api?: typeof window.api }).api;
}

// 将图片文件（SVG, WebP等）转换为PNG文件
async function convertImageFileToPng(
  inputPath: string,
  pngPath: string,
  width?: number,
  height?: number,
): Promise<void> {
  try {
    // 通过IPC调用主进程进行转换
    const payload: any = {
      inputPath,
      pngPath,
    };

    // 只有在指定了尺寸时才传递width和height
    if (width !== undefined && height !== undefined) {
      payload.width = width;
      payload.height = height;
    }

    const result = await (window.api as any).convertToPng(payload);

    if (!result.success) {
      throw new Error(result.error || "图片转PNG失败");
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`图片转PNG失败: ${errorMessage}`);
  }
}

interface WsState {
  endpoint: string;
  status: WsStatus;
  connectedAt: string | null;
  lastPingAt: string | null;
  lastPongAt: string | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  retryCount: number;
}

interface DeviceIdentity {
  clientId: string;
  machineCode: string;
  deviceKey?: string;
  createdAt: string;
}

interface NetworkProfile {
  ip?: string;
  city?: string;
  region?: string;
  country?: string;
  org?: string;
  timezone?: string;
  fetchedAt?: string;
  source?: string;
}

type ClientServiceState = "connected" | "disconnected" | "error" | "unknown";
type ClientServiceRuntimeState =
  | "idle"
  | "busy"
  | "offline"
  | "error"
  | "connected";

interface ClientServiceStatus {
  key: string;
  pluginKey?: string;
  label: string;
  connected: boolean;
  available: boolean;
  status: ClientServiceState;
  state?: ClientServiceRuntimeState;
  busy?: boolean;
  message?: string;
  version?: string;
  endpoint?: string;
  lastCheckedAt?: string;
  currentTaskId?: string | null;
  dispatchToken?: string | null;
  lastError?: string | null;
  debugAvailable?: boolean;
  supportedCommands?: string[];
  supportedTaskTypes?: string[];
  autoDispatchEnabled?: boolean;
  details?: Record<string, any>;
}

interface ServiceCommandEnvelope {
  commandId: string;
  clientId?: string;
  service?: string;
  pluginKey?: string;
  action?: string;
  mode?: "production" | "debug" | "maintenance";
  payload?: Record<string, any>;
  target?: {
    clientId?: string;
    pluginKey?: string;
  };
  command?: {
    name?: string;
    payload?: Record<string, any>;
  };
  tenant?: {
    userId?: string;
    account?: string;
  };
  createdAt?: string;
  operator?: {
    id?: string | number;
    account?: string;
  };
}

interface ServiceCommandResult {
  commandId: string;
  service: string;
  action: string;
  pluginKey?: string;
  success: boolean;
  message?: string;
  data?: any;
  error?: string | null;
  errorDetail?: BrowserAutomationErrorDetail | null;
  finishedAt: string;
}

interface LocalServiceHandler {
  key: string;
  label: string;
  pluginKey?: string;
  channel?: "client-bridge";
  getRuntime?: () => Promise<Partial<ClientServiceStatus>>;
  execute?: (
    command: ServiceCommandEnvelope,
  ) => Promise<{ success: boolean; message?: string; data?: any }>;
}

interface ClientInfoPayload {
  clientId: string;
  deviceKey?: string;
  source: string;
  appVersion?: string;
  workspaceDirectory?: string;
  extension?: {
    name?: string;
    version?: string;
    manifestVersion?: number | string;
  };
  browser?: {
    name?: string;
    version?: string;
  };
  os?: {
    name?: string;
    version?: string;
  };
  platform?:
    | string
    | {
        os?: string;
        arch?: string;
        nacl_arch?: string;
      };
  locale?: string;
  timezone?: string;
  device?: {
    memory?: number;
    hardwareConcurrency?: number;
  };
  machine?: {
    code?: string;
    platform?: string;
    createdAt?: string;
  };
  location?: NetworkProfile;
  user?: {
    id?: string | number;
    account?: string;
    name?: string;
    nickname?: string;
    email?: string;
  };
  services?: Record<string, ClientServiceStatus>;
  psAutomation?: {
    enabled?: boolean;
    autoDispatchEnabled?: boolean;
    running: boolean;
    queueCount: number;
    currentPsSetId: string | null;
    currentPsSetName: string | null;
    currentStep: string | null;
    progress: number | null;
    profileId: string | null;
    dispatchToken: string | null;
    lastError: string | null;
    lastHeartbeatAt: string | null;
    updatedAt: string | null;
  };
  notes?: Record<string, unknown>;
}

function normalizePluginKey(value?: string | null) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return "";
  }

  return PLUGIN_KEY_ALIASES[normalized] || normalized;
}

function resolveCommandPluginKey(command: ServiceCommandEnvelope) {
  return normalizePluginKey(
    command.pluginKey || command.target?.pluginKey || command.service,
  );
}

function resolveCommandAction(command: ServiceCommandEnvelope) {
  return String(command.command?.name || command.action || "").trim();
}

function getLegacyServiceKey(pluginKey: string) {
  return LEGACY_SERVICE_KEYS[pluginKey] || pluginKey;
}

const identity = reactive<DeviceIdentity>(loadIdentity());

function getLocalStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function generateClientId() {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `yc_${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
}

function generateMachineCode(clientId: string) {
  return `YC-${clientId
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(-12)
    .toUpperCase()}`;
}

function loadIdentity(): DeviceIdentity {
  const storage = getLocalStorage();
  const now = new Date().toISOString();
  if (!storage) {
    const newClientId = generateClientId();
    return {
      clientId: newClientId,
      machineCode: generateMachineCode(newClientId),
      createdAt: now,
    };
  }

  try {
    const saved = storage.getItem(IDENTITY_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved) as Partial<DeviceIdentity>;
      if (parsed.clientId) {
        const identityValue: DeviceIdentity = {
          clientId: parsed.clientId,
          machineCode:
            parsed.machineCode || generateMachineCode(parsed.clientId),
          deviceKey: parsed.deviceKey,
          createdAt: parsed.createdAt || now,
        };
        storage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(identityValue));
        return identityValue;
      }
    }
  } catch (error) {
    console.warn("[ws] 读取本地 identity 失败", error);
  }

  const clientId = generateClientId();
  const newIdentity: DeviceIdentity = {
    clientId,
    machineCode: generateMachineCode(clientId),
    createdAt: now,
  };
  try {
    storage?.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(newIdentity));
  } catch (error) {
    console.warn("[ws] 保存 identity 失败", error);
  }
  return newIdentity;
}

let stableDeviceKeyPromise: Promise<void> | null = null;

async function hydrateStableDeviceKey() {
  if (stableDeviceKeyPromise) {
    return stableDeviceKeyPromise;
  }

  stableDeviceKeyPromise = (async () => {
    try {
      const apiBridge = getNativeApi() as any;
      if (!apiBridge || typeof apiBridge.getDeviceKey !== "function") {
        return;
      }

      const deviceKey = String((await apiBridge.getDeviceKey()) || "").trim();
      if (!deviceKey || identity.deviceKey === deviceKey) {
        return;
      }

      identity.deviceKey = deviceKey;
      clientInfo.deviceKey = deviceKey;

      const storage = getLocalStorage();
      if (storage) {
        storage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify({ ...identity }));
      }

      emitClientInfo();
    } catch (error) {
      console.warn("[ws] 读取稳定设备标识失败", error);
    }
  })();

  return stableDeviceKeyPromise;
}

// 初始化 endpoint，使用默认值，实际连接时会从配置动态获取
const wsState = reactive<WsState>({
  endpoint: DEFAULT_WS_ENDPOINT, // 初始值，实际连接时会从 getWsEndpoint() 动态获取
  status: "idle",
  connectedAt: null,
  lastPingAt: null,
  lastPongAt: null,
  lastLatencyMs: null,
  lastError: null,
  retryCount: 0,
});

const networkProfile = reactive<NetworkProfile>({});

const clientInfo = reactive<ClientInfoPayload>({
  clientId: identity.clientId,
  deviceKey: identity.deviceKey,
  source: CLIENT_SOURCE,
  platform: typeof navigator !== "undefined" ? navigator.platform : "unknown",
  locale: typeof navigator !== "undefined" ? navigator.language : "unknown",
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  device: {
    memory:
      typeof navigator !== "undefined"
        ? (navigator as any).deviceMemory
        : undefined,
    hardwareConcurrency:
      typeof navigator !== "undefined"
        ? navigator.hardwareConcurrency
        : undefined,
  },
  machine: {
    code: identity.machineCode,
    platform: typeof navigator !== "undefined" ? navigator.platform : undefined,
    createdAt: identity.createdAt,
  },
  location: networkProfile,
});

export type WebsocketEvents = {
  log: { level: "info" | "warn" | "error"; message: string };
  toast: { color: string; icon: string; message: string };
  adminMessage: { data: any; timestamp: string };
  serviceRuntime: {
    service: string;
    pluginKey?: string;
    runtime: ClientServiceStatus;
  };
  serviceCommandResult: ServiceCommandResult;
  publishTaskRuntime: PublishTaskRuntimeSnapshot;
  psdSetProgress: {
    psdSetId: string;
    step: string;
    message: string;
    progress?: number;
    total?: number;
  };
  psdSetProgressStart: { psdSetId: string };
  psdSetProgressEnd: { psdSetId: string; success: boolean; message?: string };
  psAutomationToggle: {
    enabled?: boolean | null;
    autoDispatchEnabled?: boolean | null;
    operator?: { id?: string | number; account?: string };
  };
  "agent-run-event": { type: string; runId: string; timestamp: number; data?: Record<string, any> };
};

const emitter = mitt<WebsocketEvents>();

const localServiceHandlers = new Map<string, LocalServiceHandler>();
registerBuiltInLocalServices();

// 热搜、资讯和素材采集是一次性调用，不是需要驻留监控的本地服务。
// 仅对具有生命周期的基础设施上报 runtime，避免重启时批量探测拖慢客户端调度。
const RUNTIME_REPORTING_SERVICE_KEYS = new Set([
  "ps-automation",
  "browser-automation",
  "uploader",
  "image-processing",
  "video-template",
  "ai-tts",
  "file-download",
  "media-collect",
  "client-log",
  "workspace-storage",
  "mcp-server",
  "local-service",
  "douyin_jingxuan",
  "client-agent",
]);

function shouldReportServiceRuntime(serviceKey: string): boolean {
  return RUNTIME_REPORTING_SERVICE_KEYS.has(normalizePluginKey(serviceKey));
}

const WS_CLIENT_INFO_REFRESH_MS = 60_000;
const WS_SERVICE_RUNTIME_REFRESH_MS = 20_000;
const WS_TRANSIENT_TOAST_DEBOUNCE_MS = 15_000;
const WS_FINGERPRINT_VOLATILE_KEYS = new Set([
  "updatedAt",
  "lastHeartbeatAt",
  "lastCheckedAt",
  "reportedAt",
  "fetchedAt",
  "timestamp",
  "lastActivity",
  "lastPingAt",
  "lastPongAt",
]);

let socket: Socket | null = null;
let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
let heartbeatTimeout: ReturnType<typeof setTimeout> | null = null;
let uploaderRuntimeSyncInterval: ReturnType<typeof setInterval> | null = null;
let photoshopRuntimeSyncInterval: ReturnType<typeof setInterval> | null = null;
let imageProcessingRuntimeSyncInterval: ReturnType<typeof setInterval> | null =
  null;
let videoTemplateRuntimeSyncInterval: ReturnType<typeof setInterval> | null =
  null;
let mcpServerRuntimeSyncInterval: ReturnType<typeof setInterval> | null = null;
let lastPingTimestamp: number | null = null;
let intentionalDisconnect = false;
let networkFetchPromise: Promise<void> | null = null;
let lastClientInfoFingerprint = "";
let lastClientInfoEmittedAt = 0;
let lastAuthToken: string | undefined;
let lastRecoveryAt = 0;
let recoveryListenersBound = false;
let photoshopRuntimeProbeFailureCount = 0;
const transientWsToastCache = new Map<string, number>();
const lastServiceRuntimeEmitCache = new Map<
  string,
  { fingerprint: string; emittedAt: number }
>();
const remotionTemplateCache = {
  items: [] as Array<Record<string, any>>,
  lastFetchedAt: 0,
};
const imageProcessingMetaCache = {
  catalog: null as Record<string, any> | null,
  operations: [] as Array<Record<string, any>>,
  variations: [] as Array<Record<string, any>>,
  processorStatus: null as Record<string, any> | null,
  lastFetchedAt: 0,
};
const activeImageProcessingTasks = new Map<
  string,
  {
    recordId: string;
    taskType: "process" | "variations";
    title: string | null;
    imageUrl: string | null;
    startedAt: string;
    updatedAt: string;
  }
>();
const remotionRecordRuntimeCache = new Map<
  string,
  {
    lastEventFingerprint: string;
    lastPersistedFingerprint: string;
    lastPersistedAt: number;
    lastPersistedProgress: number | null;
    lastPersistedStatus: string | null;
  }
>();
// 跟踪是否正在制作中
let isProductionInProgress = false;
let currentProductionTaskId: string | null = null;
let currentProductionPsdSetId: string | null = null;
let currentProductionDispatchToken: string | null = null;
let currentProductionProfileId: string | null = null;
const psAutomationControlState = reactive({
  enabled: null as boolean | null,
  autoDispatchEnabled: loadPsAutomationAutoDispatchEnabled(),
});

// 供全局展示的套图制作运行状态
export const autoPsdBatchState = reactive({
  active: false,
  running: false,
  stopping: false,
  queueCount: 0,
  currentPsSetId: null as string | null,
  currentPsSetName: null as string | null,
  currentStep: null as string | null,
  progress: null as number | null,
  profileId: null as string | null,
  dispatchToken: null as string | null,
  lastError: null as string | null,
  lastHeartbeatAt: null as string | null,
  updatedAt: null as string | null,
  autoDispatchEnabled: false,
});

const browserAutomationDispatchState = reactive({
  autoDispatchEnabled: loadBrowserAutomationAutoDispatchEnabled(),
  manualClosed: loadBrowserAutomationManualClosed(),
});

// 客户端 Agent 配置状态
export const clientAgentConfig = reactive({
  keyId: null as number | null,
  model: "",
  baseUrl: "",
  enabled: false,
  loaded: false,
});

const browserAutomationExecutionState = reactive({
  running: false,
  taskId: null as string | null,
  taskType: null as string | null,
  queue: null as string | null,
  profileId: null as string | null,
  currentStep: null as string | null,
  progress: null as number | null,
  lastError: null as string | null,
  runtime: null as Record<string, any> | null,
  startedAt: null as string | null,
  finishedAt: null as string | null,
  updatedAt: null as string | null,
});

const browserAutomationExecutionSlots = reactive<
  Record<
    string,
    {
      slotKey: string;
      running: boolean;
      taskId: string | null;
      taskType: string | null;
      queue: string | null;
      profileId: string | null;
      currentStep: string | null;
      progress: number | null;
      lastError: string | null;
      runtime: Record<string, any> | null;
      startedAt: string | null;
      finishedAt: string | null;
      updatedAt: string | null;
    }
  >
>({});

function resolveBrowserAutomationExecutionSlotKey(
  profileId?: string | null,
  fallbackTaskType?: string | null,
  subTaskType?: string | null,
) {
  const normalizedProfileId = String(profileId || "").trim();
  const normalizedTaskType = String(fallbackTaskType || "").trim();
  const normalizedSubTaskType = String(subTaskType || "").trim();
  if (normalizedProfileId) {
    return [
      `profile:${normalizedProfileId}`,
      normalizedTaskType ? `task:${normalizedTaskType}` : "",
      normalizedSubTaskType ? `sub:${normalizedSubTaskType}` : "",
    ]
      .filter(Boolean)
      .join("|");
  }
  return normalizedTaskType
    ? `task:${normalizedTaskType}${normalizedSubTaskType ? `|sub:${normalizedSubTaskType}` : ""}`
    : "task:default";
}

function getBrowserAutomationExecutionEntries() {
  return Object.values(browserAutomationExecutionSlots);
}

function syncBrowserAutomationAggregateExecutionState() {
  const entries = getBrowserAutomationExecutionEntries().sort((a, b) => {
    if (!!a.running !== !!b.running) {
      return a.running ? -1 : 1;
    }
    return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });

  const primary = entries[0] || null;
  Object.assign(browserAutomationExecutionState, {
    running: entries.some((item) => item.running),
    taskId: primary?.taskId || null,
    taskType: primary?.taskType || null,
    queue: primary?.queue || null,
    profileId: primary?.profileId || null,
    currentStep: primary?.currentStep || null,
    progress:
      typeof primary?.progress === "number"
        ? primary.progress
        : (primary?.progress ?? null),
    lastError: primary?.lastError || null,
    runtime: primary?.runtime || null,
    startedAt: primary?.startedAt || null,
    finishedAt: primary?.finishedAt || null,
    updatedAt: primary?.updatedAt || null,
  });
}

function upsertBrowserAutomationExecutionSlot(
  slotKey: string,
  patch: Partial<(typeof browserAutomationExecutionSlots)[string]>,
) {
  if (!browserAutomationExecutionSlots[slotKey]) {
    browserAutomationExecutionSlots[slotKey] = {
      slotKey,
      running: false,
      taskId: null,
      taskType: null,
      queue: null,
      profileId: null,
      currentStep: null,
      progress: null,
      lastError: null,
      runtime: null,
      startedAt: null,
      finishedAt: null,
      updatedAt: null,
    };
  }

  Object.assign(browserAutomationExecutionSlots[slotKey], patch);
  syncBrowserAutomationAggregateExecutionState();
  return browserAutomationExecutionSlots[slotKey];
}

function isBrowserAutomationExecutionSlotRunning(
  profileId?: string | null,
  fallbackTaskType?: string | null,
  subTaskType?: string | null,
) {
  const slotKey = resolveBrowserAutomationExecutionSlotKey(
    profileId,
    fallbackTaskType,
    subTaskType,
  );
  return !!browserAutomationExecutionSlots[slotKey]?.running;
}

function findBrowserAutomationExecutionSlotKeyByTaskId(taskId?: string | null) {
  const normalizedTaskId = String(taskId || "").trim();
  if (!normalizedTaskId) {
    return "";
  }

  return (
    Object.keys(browserAutomationExecutionSlots).find(
      (slotKey) =>
        String(
          browserAutomationExecutionSlots[slotKey]?.taskId || "",
        ).trim() === normalizedTaskId,
    ) || ""
  );
}

const uploaderEcomCollectCapabilityCache = {
  fetchedAt: 0,
  data: null as UploaderEcomCollectCapabilitySchema | null,
};
const uploaderProfilesCache = {
  fetchedAt: 0,
  data: null as UploaderProfilesResponse | null,
  promise: null as Promise<UploaderProfilesResponse> | null,
  revision: 0,
};

const UPLOADER_ECOM_CAPABILITY_CACHE_TTL = 60_000;
const UPLOADER_PROFILES_CACHE_TTL = 2_000;
const EMPTY_UPLOADER_PROFILES_RESPONSE: UploaderProfilesResponse = {
  success: false,
  message: "获取环境列表失败",
  data: {
    activeProfileId: null,
    workspaceDir: undefined,
    profilesRootDir: undefined,
    items: [],
  },
};

function extractUploaderEcomCollectSupportedTaskTypes(
  capability: UploaderEcomCollectCapabilitySchema | null | undefined,
) {
  const taskTypes = (
    Array.isArray(capability?.platforms) ? capability.platforms : []
  )
    .flatMap((platform) => [
      ...(Array.isArray(platform?.supportedTaskTypes)
        ? platform.supportedTaskTypes
        : []),
      ...(Array.isArray(platform?.taskTypes)
        ? platform.taskTypes.map((item) => item?.value || item?.taskType)
        : []),
    ])
    .map((item) => String(item || "").trim())
    .filter(Boolean);

  return Array.from(new Set(taskTypes));
}

function buildBrowserAutomationSupportedTaskTypes(
  capability: UploaderEcomCollectCapabilitySchema | null | undefined,
) {
  return Array.from(
    new Set([
      ...buildPublishTaskCapabilitySummary().map((item) => item.taskType),
      ...extractUploaderEcomCollectSupportedTaskTypes(capability),
    ]),
  );
}

async function getCachedUploaderEcomCollectCapabilities(
  force = false,
): Promise<UploaderEcomCollectCapabilitySchema | null> {
  const now = Date.now();
  if (
    !force &&
    uploaderEcomCollectCapabilityCache.data &&
    now - uploaderEcomCollectCapabilityCache.fetchedAt <
      UPLOADER_ECOM_CAPABILITY_CACHE_TTL
  ) {
    return uploaderEcomCollectCapabilityCache.data;
  }

  const response = await getUploaderEcomCollectCapabilities();
  if (!response.success) {
    return uploaderEcomCollectCapabilityCache.data;
  }

  uploaderEcomCollectCapabilityCache.fetchedAt = now;
  uploaderEcomCollectCapabilityCache.data = response.data || null;
  return uploaderEcomCollectCapabilityCache.data;
}

function invalidateUploaderProfilesCache() {
  uploaderProfilesCache.fetchedAt = 0;
  uploaderProfilesCache.data = null;
  uploaderProfilesCache.promise = null;
  uploaderProfilesCache.revision += 1;
}

async function getCachedUploaderProfiles(
  force = false,
): Promise<UploaderProfilesResponse> {
  const now = Date.now();
  if (
    !force &&
    uploaderProfilesCache.data &&
    now - uploaderProfilesCache.fetchedAt < UPLOADER_PROFILES_CACHE_TTL
  ) {
    return uploaderProfilesCache.data;
  }

  if (uploaderProfilesCache.promise) {
    return uploaderProfilesCache.promise;
  }

  const requestRevision = uploaderProfilesCache.revision;
  let requestPromise: Promise<UploaderProfilesResponse>;
  requestPromise = getUploaderProfiles()
    .then((response) => {
      if (
        response.success &&
        uploaderProfilesCache.revision === requestRevision
      ) {
        uploaderProfilesCache.fetchedAt = Date.now();
        uploaderProfilesCache.data = response;
      }
      return response;
    })
    .catch(() => EMPTY_UPLOADER_PROFILES_RESPONSE)
    .finally(() => {
      if (uploaderProfilesCache.promise === requestPromise) {
        uploaderProfilesCache.promise = null;
      }
    });

  uploaderProfilesCache.promise = requestPromise;
  return requestPromise;
}

function loadPsAutomationAutoDispatchEnabled(): boolean | null {
  const storage = getLocalStorage();
  if (!storage) {
    return null;
  }

  try {
    const stored = storage.getItem(PS_AUTOMATION_DISPATCH_STORAGE_KEY);
    if (!stored) {
      return null;
    }
    return stored === "true";
  } catch {
    return null;
  }
}

function persistPsAutomationAutoDispatchEnabled(enabled: boolean) {
  const storage = getLocalStorage();
  if (!storage) {
    return;
  }

  try {
    storage.setItem(PS_AUTOMATION_DISPATCH_STORAGE_KEY, String(enabled));
  } catch {
    // ignore persistence failures
  }
}

function loadBrowserAutomationAutoDispatchEnabled() {
  const storage = getLocalStorage();
  if (!storage) {
    return true;
  }

  try {
    const stored = storage.getItem(BROWSER_AUTOMATION_DISPATCH_STORAGE_KEY);
    if (!stored) {
      return true;
    }
    return stored === "true";
  } catch {
    return true;
  }
}

function loadBrowserAutomationManualClosed() {
  const storage = getLocalStorage();
  if (!storage) {
    return false;
  }

  try {
    return (
      storage.getItem(BROWSER_AUTOMATION_MANUAL_CLOSE_STORAGE_KEY) === "true"
    );
  } catch {
    return false;
  }
}

function persistBrowserAutomationManualClosed(manualClosed: boolean) {
  const storage = getLocalStorage();
  if (!storage) {
    return;
  }

  try {
    if (manualClosed) {
      storage.setItem(BROWSER_AUTOMATION_MANUAL_CLOSE_STORAGE_KEY, "true");
    } else {
      storage.removeItem(BROWSER_AUTOMATION_MANUAL_CLOSE_STORAGE_KEY);
    }
  } catch {
    // ignore persistence failures
  }
}

function setBrowserAutomationManualClosed(
  manualClosed: boolean,
  source: string,
) {
  if (browserAutomationDispatchState.manualClosed === manualClosed) {
    return;
  }

  browserAutomationDispatchState.manualClosed = manualClosed;
  persistBrowserAutomationManualClosed(manualClosed);
  logger.info("[browser-automation] manual close guard changed", {
    manualClosed,
    source,
  });
}

function updateBrowserAutomationCommandExecution(payload: {
  running: boolean;
  taskId?: string | null;
  taskType?: string | null;
  queue?: string | null;
  profileId?: string | null;
  currentStep?: string | null;
  progress?: number | null;
  lastError?: string | null;
  runtime?: Record<string, any> | null;
  updatedAt?: string | null;
}) {
  const normalizedProfileId = String(payload.profileId || "").trim() || null;
  const normalizedTaskType = String(payload.taskType || "").trim() || null;
  const slotKey = resolveBrowserAutomationExecutionSlotKey(
    normalizedProfileId,
    normalizedTaskType,
  );
  const previousSlot = browserAutomationExecutionSlots[slotKey];
  const updatedAt = payload.updatedAt || new Date().toISOString();
  // 新任务（taskId 变了）必须重置 startedAt，否则会继承旧任务的时间戳
  const isNewTask =
    payload.running === true &&
    !!payload.taskId &&
    String(payload.taskId).trim() !== String(previousSlot?.taskId || "").trim();
  const resolvedStartedAt = payload.running
    ? isNewTask
      ? updatedAt
      : (previousSlot?.startedAt || updatedAt)
    : (previousSlot?.startedAt || updatedAt);

  upsertBrowserAutomationExecutionSlot(slotKey, {
    slotKey,
    running: payload.running,
    taskId: payload.taskId ?? previousSlot?.taskId ?? null,
    taskType: normalizedTaskType ?? previousSlot?.taskType ?? null,
    queue: payload.queue ?? previousSlot?.queue ?? null,
    profileId: normalizedProfileId,
    currentStep: payload.currentStep ?? null,
    progress:
      typeof payload.progress === "number"
        ? payload.progress
        : (payload.progress ?? null),
    lastError: payload.lastError ?? null,
    runtime: payload.runtime ?? null,
    startedAt: resolvedStartedAt,
    finishedAt: payload.running ? null : updatedAt,
    updatedAt,
  });
}

function persistBrowserAutomationAutoDispatchEnabled(enabled: boolean) {
  const storage = getLocalStorage();
  if (!storage) {
    return;
  }

  try {
    storage.setItem(BROWSER_AUTOMATION_DISPATCH_STORAGE_KEY, String(enabled));
  } catch {
    // ignore persistence failures
  }
}

// ---- PS / 系统内存快照（数据来自本地 PS 自动化端 /memoryStatus，供 admin 监控） ----
export const psMemorySnapshot = reactive({
  available: null as boolean | null,
  psCommitGb: null as number | null,
  systemCommit: null as {
    used_gb?: number;
    limit_gb?: number;
    free_gb?: number;
    pct?: number;
  } | null,
  watchdogEnabled: null as boolean | null,
  fetchedAt: null as string | null,
});

let psMemoryRefreshTimer: ReturnType<typeof setInterval> | null = null;

export function refreshPsMemorySnapshot() {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  fetch("http://localhost:1595/memoryStatus", { signal: controller.signal })
    .then((res) =>
      res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`)),
    )
    .then((data) => {
      const watchdog = data?.watchdog || {};
      psMemorySnapshot.available = true;
      psMemorySnapshot.psCommitGb =
        typeof watchdog.photoshop_commit_gb === "number"
          ? watchdog.photoshop_commit_gb
          : null;
      psMemorySnapshot.systemCommit = watchdog.system_commit || null;
      psMemorySnapshot.watchdogEnabled = !!watchdog.enabled;
      psMemorySnapshot.fetchedAt = new Date().toISOString();
    })
    .catch(() => {
      // 自动化端离线：标记 unavailable，心跳照常上报，便于 admin 区分「客户端在线但 PS 自动化端未运行」
      psMemorySnapshot.available = false;
      psMemorySnapshot.psCommitGb = null;
      psMemorySnapshot.systemCommit = null;
      psMemorySnapshot.watchdogEnabled = null;
      psMemorySnapshot.fetchedAt = new Date().toISOString();
    })
    .finally(() => clearTimeout(timeoutId));
}

function startPsMemoryRefreshLoop() {
  if (psMemoryRefreshTimer) return;
  setTimeout(refreshPsMemorySnapshot, 3000);
  psMemoryRefreshTimer = setInterval(refreshPsMemorySnapshot, 30_000);
}

startPsMemoryRefreshLoop();

function buildPsAutomationSnapshot() {
  return {
    ...(psAutomationControlState.enabled === null
      ? {}
      : { enabled: psAutomationControlState.enabled }),
    ...(psAutomationControlState.autoDispatchEnabled === null
      ? {}
      : { autoDispatchEnabled: psAutomationControlState.autoDispatchEnabled }),
    running: !!autoPsdBatchState.running,
    queueCount: autoPsdBatchState.queueCount,
    currentPsSetId: autoPsdBatchState.currentPsSetId,
    currentPsSetName: autoPsdBatchState.currentPsSetName,
    currentStep: autoPsdBatchState.currentStep,
    progress: autoPsdBatchState.progress,
    profileId: autoPsdBatchState.profileId,
    dispatchToken: autoPsdBatchState.dispatchToken,
    lastError: autoPsdBatchState.lastError,
    lastHeartbeatAt: autoPsdBatchState.lastHeartbeatAt,
    updatedAt: autoPsdBatchState.updatedAt,
    memory: {
      available: psMemorySnapshot.available,
      psCommitGb: psMemorySnapshot.psCommitGb,
      systemCommit: psMemorySnapshot.systemCommit,
      watchdogEnabled: psMemorySnapshot.watchdogEnabled,
      capturedAt: psMemorySnapshot.fetchedAt,
    },
  };
}

function setPsAutomationState(patch: Partial<typeof autoPsdBatchState>) {
  const now = new Date().toISOString();
  Object.assign(autoPsdBatchState, patch, {
    lastHeartbeatAt: patch.lastHeartbeatAt ?? now,
    updatedAt: patch.updatedAt ?? now,
  });
  clientInfo.psAutomation = buildPsAutomationSnapshot();
}

function emitPsAutomationStatus(patch?: Partial<typeof autoPsdBatchState>) {
  if (patch) {
    setPsAutomationState(patch);
  } else if (!clientInfo.psAutomation) {
    setPsAutomationState({});
  } else {
    clientInfo.psAutomation = buildPsAutomationSnapshot();
  }

  if (!socket?.connected) {
    return;
  }

  socket.emit("ps-automation-status", buildPsAutomationSnapshot());
}

function clearPhotoshopProductionBusyState(message = "套图制作已结束") {
  const previous =
    clientInfo.services?.["ps-automation"] || clientInfo.services?.photoshop;
  const previousDetails =
    previous?.details && typeof previous.details === "object"
      ? previous.details
      : ({} as Record<string, any>);
  const photoshopReady = !!previousDetails.photoshopReady;
  const photonReady = !!previousDetails.photonReady;
  const engineReady = photoshopReady || photonReady;
  const photoshopRunning = !!previousDetails.photoshopRunning;
  const nextState = engineReady
    ? "idle"
    : photoshopRunning
      ? "connected"
      : previous?.state || "connected";

  // 套图完成事件先清本地 busy，避免侧边栏等到下一次 runtime 刷新才退出 loading。
  updateServiceStatus("photoshop", {
    label: resolveCanvasEngineLabel(previousDetails),
    connected: previous?.connected ?? true,
    available: previous?.available ?? photoshopReady,
    status: previous?.status || "connected",
    state: nextState,
    busy: false,
    currentTaskId: null,
    message,
    lastError: null,
    details: {
      ...previousDetails,
      photoshopStatus: photoshopReady
        ? "ready"
        : photoshopRunning
          ? "starting"
          : previousDetails.photoshopStatus,
    },
  });
}

function normalizeErrorMessage(error: unknown, fallback = "操作失败") {
  if (typeof error === "string") {
    return error.trim() || fallback;
  }
  const source = error as any;
  const candidates = [
    source?.detail?.message,
    source?.detail?.error,
    source?.response?.data?.message,
    source?.response?.data?.error,
    source?.response?.data?.detail?.message,
    source?.response?.data?.detail?.error,
    source?.message,
    source?.data?.message,
    source?.data?.error,
    source?.msg,
    source?.reason,
  ];
  for (const candidate of candidates) {
    const text = String(candidate || "").trim();
    if (text) return text;
  }
  const code = String(source?.code || source?.status || "").trim();
  if (code) return code;
  try {
    const serialized = JSON.stringify(error);
    if (serialized && serialized !== "{}") return serialized;
  } catch {
    // ignore stringify failures
  }
  const text = String(error || "").trim();
  if (text && text !== "[object Object]") return text;
  return fallback;
}

function isPhotoshopInfrastructureError(error: any) {
  const status = Number(error?.status || error?.response?.status || 0);
  if (status >= 400 && status < 500) {
    // 4xx 是请求或业务校验错误（例如 422 校验失败），PS 服务端通信正常且在线，切勿当成基础设施宕机
    return false;
  }
  const detail = error?.detail || error?.response?.data || {};
  const requestUrl = String(
    error?.requestUrl || error?.config?.url || "",
  ).toLowerCase();
  const isPhotoshopRequest =
    requestUrl.includes("localhost:1595") ||
    requestUrl.includes("/processpsd") ||
    requestUrl.includes("/photoshopstatus") ||
    requestUrl.includes("/photonstatus") ||
    requestUrl.includes("/health") ||
    requestUrl.includes("/startphotoshop") ||
    requestUrl.includes("/stopphotoshop") ||
    requestUrl.includes("/restartphotoshop") ||
    requestUrl.includes("/analyzepsd");
  const message = String(
    [
      normalizeErrorMessage(error, ""),
      detail?.message,
      detail?.error,
      detail?.type,
    ]
      .filter(Boolean)
      .join(" "),
  ).toLowerCase();
  const code = String(error?.code || error?.status || "").toLowerCase();
  const hasPhotoshopSignal = !!(
    message.includes("ps 自动化") ||
    message.includes("photoshop") ||
    message.includes("localhost:1595") ||
    message.includes("ps 处理服务") ||
    message.includes("photon") ||
    message.includes("出图服务") ||
    message.includes("出图引擎")
  );
  const hasNetworkSignal = !!(
    code.includes("econn") ||
    code.includes("err_network") ||
    code.includes("timeout") ||
    message.includes("network error") ||
    message.includes("err_network") ||
    message.includes("econnrefused") ||
    message.includes("econnreset") ||
    message.includes("econnaborted") ||
    message.includes("etimedout") ||
    message.includes("timeout") ||
    message.includes("timed out") ||
    message.includes("socket hang up") ||
    message.includes("failed to fetch") ||
    message.includes("无法连接") ||
    message.includes("服务连接失败") ||
    message.includes("ps 处理服务未启动") ||
    message.includes("出图服务未启动") ||
    message.includes("photoshop 处理请求超时") ||
    message.includes("photon cli") ||
    message.includes("网络") ||
    message.includes("连接")
  );
  if (
    message.includes("422") ||
    message.includes("参数校验") ||
    message.includes("validation error") ||
    message.includes("unprocessable") ||
    message.includes("smart_objects")
  ) {
    return false;
  }
  return hasNetworkSignal && (hasPhotoshopSignal || isPhotoshopRequest);
}

async function markPhotoshopRuntimeUnavailable(message: string) {
  const previous: Partial<ClientServiceStatus> =
    clientInfo.services?.["ps-automation"] ||
    clientInfo.services?.photoshop ||
    {};
  const supportedCommands = previous?.supportedCommands || [
    "refreshRuntime",
    "health",
    "startPhotoshop",
    "stopPhotoshop",
    "restartPhotoshop",
  ];
  const runtime = updateServiceStatus(
    "photoshop",
    {
      label: resolveCanvasEngineLabel(
        (previous?.details || {}) as Record<string, any>,
      ),
      connected: false,
      available: false,
      status: "error",
      state: "error",
      busy: false,
      currentTaskId: null,
      dispatchToken: null,
      message,
      lastError: message,
      endpoint: previous?.endpoint || "http://localhost:1595",
      lastCheckedAt: new Date().toISOString(),
      debugAvailable: true,
      supportedCommands,
      details: {
        ...(previous?.details || {}),
        serviceHealthy: false,
        serviceStatus: "error",
        photoshopReady: false,
        photoshopStatus: "unknown",
        photonReady: false,
        photonStatus: "error",
        engine: null,
        transientStatusError: message,
      },
    },
    { emitClientInfo: false },
  );
  await emitServiceRuntime("photoshop", runtime);
}

function buildBrowserAutomationExecutionSnapshot() {
  const items = getBrowserAutomationExecutionEntries()
    .map((item) => ({ ...item }))
    .sort((a, b) => {
      if (!!a.running !== !!b.running) {
        return a.running ? -1 : 1;
      }
      return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
    });

  return {
    running: browserAutomationExecutionState.running,
    taskId: browserAutomationExecutionState.taskId,
    taskType: browserAutomationExecutionState.taskType,
    queue: browserAutomationExecutionState.queue,
    profileId: browserAutomationExecutionState.profileId,
    currentStep: browserAutomationExecutionState.currentStep,
    progress: browserAutomationExecutionState.progress,
    lastError: browserAutomationExecutionState.lastError,
    runtime: browserAutomationExecutionState.runtime,
    startedAt: browserAutomationExecutionState.startedAt,
    finishedAt: browserAutomationExecutionState.finishedAt,
    updatedAt: browserAutomationExecutionState.updatedAt,
    items,
    runningCount: items.filter((item) => item.running).length,
  };
}

function normalizeWsStringArray(value: unknown) {
  if (!Array.isArray(value)) {
    return [] as string[];
  }

  return value.map((item) => String(item || "").trim()).filter(Boolean);
}

function sanitizeBrowserAutomationExecutionForWs(value: unknown) {
  const execution =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, any>)
      : {};

  return {
    running: execution.running === true,
    taskId: String(execution.taskId || "").trim() || null,
    taskType: String(execution.taskType || "").trim() || null,
    queue: String(execution.queue || "").trim() || null,
    profileId: String(execution.profileId || "").trim() || null,
    currentStep: String(execution.currentStep || "").trim() || null,
    progress:
      typeof execution.progress === "number" ? execution.progress : null,
    lastError: String(execution.lastError || "").trim() || null,
    startedAt: String(execution.startedAt || "").trim() || null,
    finishedAt: String(execution.finishedAt || "").trim() || null,
    updatedAt: String(execution.updatedAt || "").trim() || null,
  };
}

function sanitizeBrowserAutomationProfileForWs(profile: unknown) {
  const source =
    profile && typeof profile === "object" && !Array.isArray(profile)
      ? (profile as Record<string, any>)
      : {};

  return {
    id: String(source.id || "").trim() || null,
    name: String(source.name || "").trim() || null,
    remark: String(source.remark || "").trim() || null,
    account: String(source.account || "").trim() || null,
    platforms: Array.isArray(source.platforms) ? source.platforms : [],
    debugPort: typeof source.debugPort === "number" ? source.debugPort : null,
    browserVersion: String(source.browserVersion || "").trim() || null,
    loginSummary:
      source.loginSummary &&
      typeof source.loginSummary === "object" &&
      !Array.isArray(source.loginSummary)
        ? source.loginSummary
        : null,
    createdAt: String(source.createdAt || "").trim() || null,
    updatedAt: String(source.updatedAt || "").trim() || null,
    lastUsedAt: String(source.lastUsedAt || "").trim() || null,
    userDataDir: String(source.userDataDir || "").trim() || null,
    exists: source.exists === true,
    isActive: source.isActive === true,
    // 采集系统托管环境的保护标记：必须透传到服务端/管理端，否则 UI 无法禁用删除
    protected: source.protected === true,
    nonDeletable: source.nonDeletable === true,
    managedBy: String(source.managedBy || "").trim() || null,
    kind: String(source.kind || "").trim() || null,
    protectedReason: String(source.protectedReason || "").trim() || null,
  };
}

function sanitizeBrowserAutomationConnectionForWs(value: unknown) {
  const source =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, any>)
      : {};

  return {
    profileId: String(source.profileId || "").trim() || null,
    activeProfileId: String(source.activeProfileId || "").trim() || null,
    port: typeof source.port === "number" ? source.port : null,
    debugPort: typeof source.debugPort === "number" ? source.debugPort : null,
    remoteDebuggingPort:
      typeof source.remoteDebuggingPort === "number"
        ? source.remoteDebuggingPort
        : null,
    remoteDebugPort:
      typeof source.remoteDebugPort === "number"
        ? source.remoteDebugPort
        : null,
    isConnected: source.isConnected === true,
    connected: source.connected === true || source.isConnected === true,
    hasInstance: source.hasInstance === true,
    connecting: source.connecting === true,
    headless: typeof source.headless === "boolean" ? source.headless : null,
    pageCount: typeof source.pageCount === "number" ? source.pageCount : null,
    lastActivity: String(source.lastActivity || "").trim() || null,
  };
}

function sanitizeBrowserAutomationInstanceForWs(instance: unknown) {
  const source =
    instance && typeof instance === "object" && !Array.isArray(instance)
      ? (instance as Record<string, any>)
      : {};

  return {
    profileId: String(source.profileId || source.id || "").trim() || null,
    profileName: String(source.profileName || source.name || "").trim() || null,
    port: typeof source.port === "number" ? source.port : null,
    connected: source.connected === true || source.isConnected === true,
    available: source.available === true,
    busy: source.busy === true,
    currentTaskId: String(source.currentTaskId || "").trim() || null,
    taskType: String(source.taskType || "").trim() || null,
    currentStep: String(source.currentStep || "").trim() || null,
    pageCount: typeof source.pageCount === "number" ? source.pageCount : null,
    lastActivity: String(source.lastActivity || "").trim() || null,
    lastError: String(source.lastError || "").trim() || null,
    browserVersion: String(source.browserVersion || "").trim() || null,
    hasInstance: source.hasInstance === true,
    connecting: source.connecting === true,
    headless: typeof source.headless === "boolean" ? source.headless : null,
    userDataDir: String(source.userDataDir || "").trim() || null,
    isActiveProfile: source.isActiveProfile === true,
  };
}

function sanitizeClientObjectSubsetForWs(value: unknown, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const source = value as Record<string, any>;
  const result = keys.reduce<Record<string, any>>((acc, key) => {
    if (source[key] !== undefined) {
      acc[key] = source[key];
    }
    return acc;
  }, {});

  return Object.keys(result).length ? result : null;
}

function sanitizeClientExtensionForWs(value: unknown) {
  return sanitizeClientObjectSubsetForWs(value, [
    "name",
    "version",
    "manifestVersion",
  ]);
}

function sanitizeClientBrowserForWs(value: unknown) {
  return sanitizeClientObjectSubsetForWs(value, ["name", "version"]);
}

function sanitizeClientOsForWs(value: unknown) {
  return sanitizeClientObjectSubsetForWs(value, ["name", "version"]);
}

function sanitizeClientPlatformForWs(value: unknown) {
  if (typeof value === "string") {
    const normalized = value.trim();
    return normalized ? { os: normalized } : null;
  }

  return sanitizeClientObjectSubsetForWs(value, ["os", "arch", "nacl_arch"]);
}

function sanitizeClientDeviceForWs(value: unknown) {
  return sanitizeClientObjectSubsetForWs(value, [
    "memory",
    "hardwareConcurrency",
    "model",
    "touchPoints",
  ]);
}

function sanitizeClientMachineForWs(value: unknown) {
  return sanitizeClientObjectSubsetForWs(value, [
    "code",
    "platform",
    "createdAt",
  ]);
}

function sanitizeClientLocationForWs(value: unknown) {
  return sanitizeClientObjectSubsetForWs(value, [
    "ip",
    "city",
    "region",
    "country",
    "timeZone",
  ]);
}

function sanitizeClientUserForWs(value: unknown) {
  return sanitizeClientObjectSubsetForWs(value, [
    "id",
    "account",
    "name",
    "nickname",
    "companyId",
  ]);
}

function sanitizeClientPsAutomationForWs(value: unknown) {
  return sanitizeClientObjectSubsetForWs(value, [
    "enabled",
    "autoDispatchEnabled",
    "running",
    "queueCount",
    "currentPsSetId",
    "currentPsSetName",
    "currentStep",
    "progress",
    "lastError",
    "lastHeartbeatAt",
    "updatedAt",
  ]);
}

function sanitizeClientServiceRuntimeForWs(
  service: string,
  runtime: ClientServiceStatus,
): ClientServiceStatus {
  const pluginKey = normalizePluginKey(
    service || runtime.pluginKey || runtime.key,
  );

  if (pluginKey !== "browser-automation") {
    return runtime;
  }

  const details =
    runtime.details && typeof runtime.details === "object"
      ? (runtime.details as Record<string, any>)
      : {};
  const supportedTaskTypes = normalizeWsStringArray(
    details.supportedTaskTypes ?? runtime.supportedTaskTypes,
  );
  const profiles = Array.isArray(details.profiles)
    ? details.profiles
        .map((item: unknown) => sanitizeBrowserAutomationProfileForWs(item))
        .filter((item) => !!item.id)
    : [];
  const instances = Array.isArray(details.instances)
    ? details.instances
        .map((item: unknown) => sanitizeBrowserAutomationInstanceForWs(item))
        .filter((item) => !!item.profileId)
    : [];
  const activeProfile =
    details.activeProfile &&
    typeof details.activeProfile === "object" &&
    !Array.isArray(details.activeProfile)
      ? sanitizeBrowserAutomationProfileForWs(details.activeProfile)
      : null;

  return {
    ...runtime,
    supportedTaskTypes,
    details: {
      autoDispatchEnabled:
        details.autoDispatchEnabled ?? runtime.autoDispatchEnabled ?? true,
      manualClosed:
        details.manualClosed ?? browserAutomationDispatchState.manualClosed,
      browserConnected: details.browserConnected === true,
      hasInstance: details.hasInstance === true,
      pageCount:
        typeof details.pageCount === "number" ? details.pageCount : null,
      lastActivity: String(details.lastActivity || "").trim() || null,
      connection: sanitizeBrowserAutomationConnectionForWs(details.connection),
      profiles,
      instances,
      activeProfileId: String(details.activeProfileId || "").trim() || null,
      activeProfile,
      currentExecution: sanitizeBrowserAutomationExecutionForWs(
        details.currentExecution,
      ),
    },
  };
}

function buildClientInfoPayloadForWs() {
  const services = Object.entries(clientInfo.services || {}).reduce(
    (result, [serviceKey, runtime]) => {
      if (!runtime || typeof runtime !== "object") {
        return result;
      }

      result[serviceKey] = sanitizeClientServiceRuntimeForWs(
        serviceKey,
        runtime as ClientServiceStatus,
      );
      return result;
    },
    {} as Record<string, ClientServiceStatus>,
  );

  const payload: Record<string, any> = {
    clientId: clientInfo.clientId,
    deviceKey: String(clientInfo.deviceKey || "").trim() || undefined,
    source: clientInfo.source,
    appVersion: clientInfo.appVersion,
    workspaceDirectory:
      String(clientInfo.workspaceDirectory || "").trim() || undefined,
    services,
  };

  const machine = sanitizeClientMachineForWs(clientInfo.machine);
  if (machine) {
    payload.machine = machine;
  }

  const location = sanitizeClientLocationForWs(clientInfo.location);
  if (location) {
    payload.location = location;
  }

  const extension = sanitizeClientExtensionForWs(clientInfo.extension);
  if (extension) {
    payload.extension = extension;
  }

  const browser = sanitizeClientBrowserForWs(clientInfo.browser);
  if (browser) {
    payload.browser = browser;
  }

  const os = sanitizeClientOsForWs(clientInfo.os);
  if (os) {
    payload.os = os;
  }

  const platform = sanitizeClientPlatformForWs(clientInfo.platform);
  if (platform) {
    payload.platform = platform;
  }

  const device = sanitizeClientDeviceForWs(clientInfo.device);
  if (device) {
    payload.device = device;
  }

  const user = sanitizeClientUserForWs(clientInfo.user);
  if (user) {
    payload.user = user;
  }

  const psAutomation = sanitizeClientPsAutomationForWs(clientInfo.psAutomation);
  if (psAutomation) {
    payload.psAutomation = psAutomation;
  }

  return {
    ...payload,
  };
}

function stableStringifyForWs(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringifyForWs(item)).join(",")}]`;
  }

  if (typeof value === "object") {
    const source = value as Record<string, any>;
    const keys = Object.keys(source).sort();
    return `{${keys
      .map(
        (key) => `${JSON.stringify(key)}:${stableStringifyForWs(source[key])}`,
      )
      .join(",")}}`;
  }

  return JSON.stringify(value);
}

function stripVolatileWsFieldsForFingerprint(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripVolatileWsFieldsForFingerprint(item));
  }

  if (value && typeof value === "object") {
    const source = value as Record<string, any>;
    return Object.keys(source).reduce<Record<string, unknown>>(
      (result, key) => {
        if (WS_FINGERPRINT_VOLATILE_KEYS.has(key)) {
          return result;
        }
        result[key] = stripVolatileWsFieldsForFingerprint(source[key]);
        return result;
      },
      {},
    );
  }

  return value;
}

function buildWsFingerprint(value: unknown) {
  return stableStringifyForWs(stripVolatileWsFieldsForFingerprint(value));
}

function emitTransientWsToast(
  key: string,
  payload: { color: string; icon: string; message: string },
) {
  const now = Date.now();
  const lastEmittedAt = transientWsToastCache.get(key) || 0;
  if (now - lastEmittedAt < WS_TRANSIENT_TOAST_DEBOUNCE_MS) {
    return;
  }
  transientWsToastCache.set(key, now);
  emitter.emit("toast", payload);
}

function mergeBrowserAutomationInstancesWithExecutions(
  instances: Array<Record<string, any>>,
  executionSnapshot: ReturnType<typeof buildBrowserAutomationExecutionSnapshot>,
) {
  const runningExecutionMap = new Map(
    executionSnapshot.items
      .filter((item) => item.running && item.profileId)
      .map((item) => [String(item.profileId || "").trim(), item] as const),
  );

  return instances.map((instance) => {
    const profileId = String(instance?.profileId || instance?.id || "").trim();
    if (!profileId) {
      return instance;
    }

    const runningExecution = runningExecutionMap.get(profileId) || null;
    const connected =
      instance?.connected === true || instance?.isConnected === true;
    const available =
      typeof instance?.available === "boolean" ? instance.available : connected;

    return {
      ...instance,
      connected,
      isConnected: instance?.isConnected === true || connected,
      busy: !!runningExecution,
      available: runningExecution ? false : available,
      currentTaskId:
        runningExecution?.taskId || instance?.currentTaskId || null,
      taskType: runningExecution?.taskType || instance?.taskType || null,
      currentStep:
        runningExecution?.currentStep || instance?.currentStep || null,
      lastError:
        runningExecution?.lastError !== undefined
          ? runningExecution.lastError
          : instance?.lastError || null,
    };
  });
}

function buildBrowserAutomationRuntimePatch(
  payload: Partial<ClientServiceStatus> = {},
): Partial<ClientServiceStatus> {
  const previous: Record<string, any> =
    clientInfo.services?.["browser-automation"] ||
    clientInfo.services?.uploader ||
    {};
  const executionSnapshot = buildBrowserAutomationExecutionSnapshot();
  const previousDetails: Record<string, any> = previous?.details || {};
  const payloadDetails: Record<string, any> = payload.details || {};
  const ecomCollectCapability =
    payloadDetails.ecomCollect && typeof payloadDetails.ecomCollect === "object"
      ? (payloadDetails.ecomCollect as UploaderEcomCollectCapabilitySchema)
      : previousDetails.ecomCollect &&
          typeof previousDetails.ecomCollect === "object"
        ? (previousDetails.ecomCollect as UploaderEcomCollectCapabilitySchema)
        : uploaderEcomCollectCapabilityCache.data;
  const supportedTaskTypes = buildBrowserAutomationSupportedTaskTypes(
    ecomCollectCapability,
  );
  const baseProfiles = Array.isArray(payloadDetails.profiles)
    ? payloadDetails.profiles
    : Array.isArray(previousDetails.profiles)
      ? previousDetails.profiles
      : [];
  const baseInstances = Array.isArray(payloadDetails.instances)
    ? payloadDetails.instances
    : Array.isArray(previousDetails.instances)
      ? previousDetails.instances
      : baseProfiles.length
        ? buildBrowserAutomationProfileInstances(baseProfiles, null)
        : [];
  const mergedInstances = mergeBrowserAutomationInstancesWithExecutions(
    baseInstances,
    executionSnapshot,
  );
  const runningProfileIds = Array.from(
    new Set(
      [
        ...mergedInstances
          .filter((item) => item?.busy)
          .map((item) => String(item?.profileId || "").trim()),
        ...executionSnapshot.items
          .filter((item) => item.running && item.profileId)
          .map((item) => String(item.profileId || "").trim()),
      ].filter(Boolean),
    ),
  );
  const availableProfileIds = mergedInstances.length
    ? mergedInstances
        .filter((item) => item?.available)
        .map((item) => String(item?.profileId || "").trim())
        .filter(Boolean)
    : [
        ...(Array.isArray(payloadDetails.availableProfileIds)
          ? payloadDetails.availableProfileIds
          : []),
        ...(Array.isArray(previousDetails.availableProfileIds)
          ? previousDetails.availableProfileIds
          : []),
      ]
        .map((item) => String(item || "").trim())
        .filter(Boolean);
  const hasBusy = Object.prototype.hasOwnProperty.call(payload, "busy");
  const hasState = Object.prototype.hasOwnProperty.call(payload, "state");
  const hasCurrentTaskId = Object.prototype.hasOwnProperty.call(
    payload,
    "currentTaskId",
  );
  const connected = payload.connected ?? previous?.connected ?? false;
  const available = payload.available ?? previous?.available ?? false;
  const busy = executionSnapshot.running
    ? true
    : hasBusy
      ? !!payload.busy
      : false;
  const currentTaskId = executionSnapshot.running
    ? executionSnapshot.taskId ||
      (hasCurrentTaskId
        ? (payload.currentTaskId ?? null)
        : (previous?.currentTaskId ?? null))
    : hasCurrentTaskId
      ? (payload.currentTaskId ?? null)
      : null;
  const state = executionSnapshot.running
    ? "busy"
    : hasState && payload.state
      ? payload.state
      : payload.status === "error"
        ? "error"
        : connected
          ? available
            ? "idle"
            : "offline"
          : "offline";

  return {
    ...payload,
    connected,
    available,
    busy,
    state,
    currentTaskId,
    autoDispatchEnabled: browserAutomationDispatchState.autoDispatchEnabled,
    supportedTaskTypes,
    supportedCommands: Array.from(
      new Set([
        ...(Array.isArray(payload.supportedCommands)
          ? payload.supportedCommands
          : []),
        ...(Array.isArray(previous?.supportedCommands)
          ? previous.supportedCommands
          : []),
        "executePublishTask",
        "ecomCollectRun",
        "ecomSelectionSupplyMatchRun",
        "setAutoDispatch",
      ]),
    ),
    details: {
      ...previousDetails,
      ...payloadDetails,
      autoDispatchEnabled: browserAutomationDispatchState.autoDispatchEnabled,
      manualClosed: browserAutomationDispatchState.manualClosed,
      supportedTaskTypes,
      executableTaskTypes: buildPublishTaskCapabilitySummary().map(
        (item) => item.taskType,
      ),
      executableTaskLabels: buildPublishTaskCapabilitySummary(),
      currentExecution: executionSnapshot,
      executions: executionSnapshot.items,
      ecomCollect: null,
      ecomCollectCapabilities: null,
      ...(mergedInstances.length ? { instances: mergedInstances } : {}),
      runningProfileIds,
      availableProfileIds,
    },
    lastError:
      payload.lastError !== undefined
        ? payload.lastError
        : browserAutomationExecutionState.lastError ||
          previous?.lastError ||
          null,
  };
}

async function syncUploaderRuntimeFromLocalState(
  payload: Partial<ClientServiceStatus> = {},
) {
  const nextRuntime = updateServiceStatus(
    "uploader",
    buildBrowserAutomationRuntimePatch(payload),
    { emitClientInfo: false },
  );
  await emitServiceRuntime("uploader", nextRuntime);
  return nextRuntime;
}

function buildBrowserAutomationProfileInstances(
  profileItems: Array<Record<string, any>>,
  browserData?: Record<string, any> | null,
) {
  const resolveBrowserPort = (
    source: Record<string, any> | null | undefined,
  ) => {
    const candidates = [
      source?.port,
      source?.debugPort,
      source?.remoteDebuggingPort,
      source?.remoteDebugPort,
    ];

    for (const candidate of candidates) {
      const port = Number(candidate);
      if (Number.isInteger(port) && port > 0) {
        return port;
      }
    }

    return null;
  };
  const browserInstances = Array.isArray(browserData?.instances)
    ? browserData.instances
    : [];
  const activeConnection =
    browserData?.connection && typeof browserData.connection === "object"
      ? browserData.connection
      : null;
  const activeConnectionProfileId =
    String(
      activeConnection?.activeProfileId || activeConnection?.profileId || "",
    ).trim() || "";
  const browserInstanceMap = new Map(
    browserInstances
      .map((item) => [String(item?.profileId || "").trim(), item] as const)
      .filter(([profileId]) => !!profileId),
  );
  const runningExecutionMap = new Map(
    getBrowserAutomationExecutionEntries()
      .filter((item) => item.running)
      .map((item) => [String(item.profileId || "").trim(), item] as const),
  );

  return profileItems.map((profile) => {
    const profileId = String(profile?.id || "").trim();
    const browserInstance = browserInstanceMap.get(profileId) || null;
    const runningExecution = runningExecutionMap.get(profileId) || null;
    const port =
      resolveBrowserPort(browserInstance) ??
      resolveBrowserPort(profile) ??
      (activeConnectionProfileId && activeConnectionProfileId === profileId
        ? resolveBrowserPort(activeConnection)
        : null);

    return {
      profileId,
      profileName: String(profile?.name || profileId).trim() || profileId,
      port,
      connected: !!browserInstance?.isConnected,
      available: !!browserInstance?.isConnected && !runningExecution,
      busy: !!runningExecution,
      currentTaskId: runningExecution?.taskId || null,
      taskType: runningExecution?.taskType || null,
      currentStep: runningExecution?.currentStep || null,
      pageCount: browserInstance?.pageCount ?? 0,
      lastActivity: browserInstance?.lastActivity ?? null,
      pages: Array.isArray(browserInstance?.pages) ? browserInstance.pages : [],
      browserVersion:
        String(
          browserInstance?.browserVersion || profile?.browserVersion || "",
        ).trim() || "",
      hasInstance: browserInstance?.hasInstance === true,
      connecting: browserInstance?.connecting === true,
      headless:
        typeof browserInstance?.headless === "boolean"
          ? browserInstance.headless
          : null,
      lastError:
        runningExecution?.lastError || browserInstance?.lastError || null,
      userDataDir:
        String(
          browserInstance?.userDataDir || profile?.userDataDir || "",
        ).trim() || null,
      isActiveProfile: profile?.isActive === true,
    };
  });
}

async function emitPublishTaskRuntime(snapshot: PublishTaskRuntimeSnapshot) {
  const channelSnapshot: PublishTaskRuntimeSnapshot = {
    ...snapshot,
    // 运行日志通过既有任务数据落库链路同步，避免在执行中反复通过 ws 发送大包导致通道抖动。
    runtime: undefined,
  };
  const now = new Date().toISOString();
  const currentStatus =
    channelSnapshot.status === "pending" ? "pending" : channelSnapshot.status;
  const running = currentStatus === "assigned" || currentStatus === "running";
  const slotKey = resolveBrowserAutomationExecutionSlotKey(
    channelSnapshot.profileId,
    channelSnapshot.taskType,
  );
  const previousSlot = browserAutomationExecutionSlots[slotKey];
  upsertBrowserAutomationExecutionSlot(slotKey, {
    slotKey,
    running,
    taskId: channelSnapshot.taskId,
    taskType: channelSnapshot.taskType,
    queue: channelSnapshot.queue,
    profileId: String(channelSnapshot.profileId || "").trim() || null,
    currentStep: channelSnapshot.currentStep ?? channelSnapshot.message ?? null,
    progress: channelSnapshot.progress ?? null,
    lastError: channelSnapshot.error ?? null,
    runtime: null,
    startedAt: running
      ? previousSlot?.startedAt || now
      : previousSlot?.startedAt || now,
    finishedAt: running ? null : now,
    updatedAt: now,
  });

  emitter.emit("publishTaskRuntime", channelSnapshot);
  socket?.emit("publish-task-runtime", channelSnapshot);
  await syncUploaderRuntimeFromLocalState({
    busy: browserAutomationExecutionState.running,
    state: browserAutomationExecutionState.running ? "busy" : undefined,
    currentTaskId: browserAutomationExecutionState.running
      ? browserAutomationExecutionState.taskId
      : null,
    lastError: browserAutomationExecutionState.lastError,
  });
}

setPlatformTaskRuntimeCallback(emitPublishTaskRuntime);
setPlatformTaskClientRuntimeProvider(() => {
  const service =
    clientInfo.services?.["browser-automation"] ||
    clientInfo.services?.uploader ||
    null;
  const runtime = service?.details?.currentExecution || {};
  const connection = service?.details?.connection || {};
  const profiles = Array.isArray(service?.details?.profiles)
    ? service.details.profiles
    : [];
  const profileId =
    String(
      service?.details?.activeProfileId ||
        connection?.activeProfileId ||
        connection?.profileId ||
        browserAutomationExecutionState.profileId ||
        "",
    ).trim() || null;
  const profileExists =
    profileId && profiles.length > 0
      ? profiles.some(
          (item: any) => String(item?.id || "").trim() === profileId,
        )
      : null;
  return {
    clientId: identity.clientId,
    machineCode: identity.machineCode,
    profileId,
    profileExists,
    wsConnected: wsState.status === "connected",
    browserAutomationReady: !!(service?.available || service?.connected),
    browserAutomationAutoDispatchEnabled:
      service?.autoDispatchEnabled ??
      service?.details?.autoDispatchEnabled ??
      browserAutomationDispatchState.autoDispatchEnabled,
    browserAutomationManualClosed:
      service?.details?.manualClosed ??
      browserAutomationDispatchState.manualClosed,
    browserAutomationBusy:
      browserAutomationExecutionState.running === true ||
      service?.busy === true ||
      runtime?.running === true,
    browserAutomationLastError:
      String(
        service?.lastError || browserAutomationExecutionState.lastError || "",
      ).trim() || null,
  };
});

async function uploadEcomSnapshotsToCos(
  command: ServiceCommandEnvelope,
  snapshots: Array<Record<string, any>>,
  category = "ecom-collect",
) {
  const apiBridge = window.api as any;
  if (!apiBridge?.generateCosKey || !apiBridge?.uploadFileToCos) {
    return snapshots;
  }

  const userId = String(command.tenant?.userId || "").trim() || undefined;
  const account = String(command.tenant?.account || "").trim() || undefined;
  const entityId =
    String(command.payload?.runId || command.payload?.taskId || "").trim() ||
    undefined;

  const uploadedSnapshots: Array<Record<string, any>> = [];
  for (const snapshot of snapshots) {
    const localPath = String(snapshot?.path || "").trim();
    if (!localPath) {
      uploadedSnapshots.push(snapshot);
      continue;
    }

    try {
      const filename =
        localPath
          .split(/[/\\\\]/)
          .filter(Boolean)
          .pop() || `snapshot-${Date.now()}.png`;
      const keyResult = await apiBridge.generateCosKey({
        category,
        filename,
        account,
        userId,
        entityId,
      });
      if (!keyResult?.ok || !keyResult?.key) {
        throw new Error(keyResult?.msg || "生成 COS Key 失败");
      }

      const key = keyResult.key;
      const uploadResult = await apiBridge.uploadFileToCos({
        filePath: localPath,
        key,
      });

      uploadedSnapshots.push({
        ...snapshot,
        url: uploadResult?.url || null,
        key: uploadResult?.key || key || null,
        uploaded: !!uploadResult?.ok,
        uploadError:
          uploadResult?.ok === false
            ? uploadResult?.msg || "COS 上传失败"
            : null,
      });
    } catch (error) {
      uploadedSnapshots.push({
        ...snapshot,
        uploaded: false,
        uploadError: serializeError(error),
      });
    }
  }

  return uploadedSnapshots;
}

function mergeUploadedSnapshotsIntoValue(
  value: unknown,
  uploadedSnapshotMap: Map<string, Record<string, any>>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) =>
      mergeUploadedSnapshotsIntoValue(item, uploadedSnapshotMap),
    );
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  const source = value as Record<string, any>;
  const localPath = String(source.path || "").trim();
  const nextValue =
    localPath && uploadedSnapshotMap.has(localPath)
      ? {
          ...source,
          ...uploadedSnapshotMap.get(localPath),
        }
      : {
          ...source,
        };

  Object.keys(nextValue).forEach((key) => {
    const current = nextValue[key];
    if (current && typeof current === "object") {
      nextValue[key] = mergeUploadedSnapshotsIntoValue(
        current,
        uploadedSnapshotMap,
      );
    }
  });

  return nextValue;
}

async function executeEcomCollectCommand(command: ServiceCommandEnvelope) {
  const runId = String(command.payload?.runId || "").trim();
  const taskId = String(command.payload?.taskId || "").trim();
  const platform = String(command.payload?.platform || "").trim();
  const taskType = String(command.payload?.taskType || "").trim();
  const profileId = String(command.payload?.profileId || "").trim() || null;
  const timeoutMs = Number(command.payload?.timeoutMs) || 20 * 60 * 1000;
  const taskLabel = taskType || platform;
  const runtimeTaskType = taskType || platform || "ecom-collect";

  if (!runId) {
    throw new Error("缺少 runId");
  }
  if (!platform && !taskType) {
    throw new Error("缺少 platform/taskType");
  }
  if (!taskType && !platform) {
    throw new Error("缺少 platform");
  }

  const now = new Date().toISOString();
  updateBrowserAutomationCommandExecution({
    running: true,
    taskId: runId,
    taskType: runtimeTaskType,
    queue: taskLabel,
    profileId,
    currentStep: `执行电商采集：${taskLabel || platform}`,
    progress: null,
    lastError: null,
    runtime: {
      runId,
      taskId,
      platform,
      taskType,
      profileId,
    },
    updatedAt: now,
  });

  await syncUploaderRuntimeFromLocalState({
    busy: true,
    state: "busy",
    currentTaskId: runId,
    lastError: null,
  });

  const workspaceDir =
    typeof (window.api as any)?.getWorkspaceDirectory === "function"
      ? String((await (window.api as any).getWorkspaceDirectory()) || "").trim()
      : "";

  const response = await runUploaderEcomCollect({
    runId,
    taskId,
    platform,
    taskType,
    ...(profileId ? { profileId } : {}),
    workspaceDir,
    timeoutMs,
    configData:
      command.payload?.configData &&
      typeof command.payload.configData === "object"
        ? command.payload.configData
        : {},
  });

  const uploadedSnapshots = await uploadEcomSnapshotsToCos(
    command,
    Array.isArray(response.data?.snapshots) ? response.data.snapshots : [],
    "ecom-collect",
  );
  const uploadedSnapshotMap = new Map(
    uploadedSnapshots
      .map((item) => [String(item?.path || "").trim(), item] as const)
      .filter(([path]) => !!path),
  );
  const uploadedRecords = Array.isArray(response.data?.records)
    ? response.data.records.map((item) =>
        mergeUploadedSnapshotsIntoValue(item, uploadedSnapshotMap),
      )
    : [];

  const finishedAt = new Date().toISOString();
  updateBrowserAutomationCommandExecution({
    running: false,
    taskId: runId,
    taskType: runtimeTaskType,
    queue: taskLabel,
    profileId,
    currentStep: response.success ? "电商采集完成" : "电商采集失败",
    progress: response.success ? 100 : null,
    lastError: response.success ? null : response.message || "电商采集失败",
    runtime: {
      runId,
      taskId,
      platform,
      taskType,
      profileId,
      status: response.status || (response.success ? "success" : "failed"),
      summary: response.data?.summary || null,
    },
    updatedAt: finishedAt,
  });

  await syncUploaderRuntimeFromLocalState({
    busy: false,
    state: undefined,
    currentTaskId: null,
    lastError: response.success ? null : response.message || "电商采集失败",
  });

  return {
    success: response.success,
    message:
      response.message || (response.success ? "电商采集完成" : "电商采集失败"),
    data: {
      ...(response.data || {}),
      records: uploadedRecords,
      runId,
      taskId,
      platform,
      taskType,
      status: response.status || (response.success ? "success" : "failed"),
      snapshots: uploadedSnapshots,
    },
  };
}

async function executeEcomSelectionSupplyMatchCommand(
  command: ServiceCommandEnvelope,
) {
  const runId = String(command.payload?.runId || "").trim();
  const taskId = String(command.payload?.taskId || "").trim();
  const profileId = String(command.payload?.profileId || "").trim() || null;
  const matchType = String(command.payload?.matchType || "supply_match").trim();
  const timeoutMs = Number(command.payload?.timeoutMs) || 30 * 60 * 1000;
  const sourceProducts = Array.isArray(command.payload?.sourceProducts)
    ? command.payload.sourceProducts
    : [];
  const optionsData =
    command.payload?.optionsData &&
    typeof command.payload.optionsData === "object"
      ? command.payload.optionsData
      : {};
  const supplierPlatforms = Array.isArray(optionsData?.supplierPlatforms)
    ? optionsData.supplierPlatforms
    : [];

  if (!runId) {
    throw new Error("缺少 runId");
  }
  if (!sourceProducts.length) {
    throw new Error("缺少 sourceProducts");
  }

  const queueLabel = supplierPlatforms.length
    ? supplierPlatforms.join(",")
    : "supply-match";
  const now = new Date().toISOString();
  updateBrowserAutomationCommandExecution({
    running: true,
    taskId: runId,
    taskType: "ecom-selection-supply-match",
    queue: queueLabel,
    profileId,
    currentStep: `执行找同款：${queueLabel}`,
    progress: null,
    lastError: null,
    runtime: {
      runId,
      taskId,
      matchType,
      profileId,
      supplierPlatforms,
      sourceCount: sourceProducts.length,
    },
    updatedAt: now,
  });

  await syncUploaderRuntimeFromLocalState({
    busy: true,
    state: "busy",
    currentTaskId: runId,
    lastError: null,
  });

  const workspaceDir =
    typeof (window.api as any)?.getWorkspaceDirectory === "function"
      ? String((await (window.api as any).getWorkspaceDirectory()) || "").trim()
      : "";

  try {
    const response = await executeEcomSelectionSupplyMatchTask({
      runId,
      taskId,
      matchType,
      sourceProducts,
      sourceSummary:
        command.payload?.sourceSummary &&
        typeof command.payload.sourceSummary === "object"
          ? command.payload.sourceSummary
          : null,
      optionsData,
      timeoutMs,
      workspaceDir,
      runCollect: runUploaderEcomCollect,
    });

    const uploadedSnapshots = await uploadEcomSnapshotsToCos(
      command,
      Array.isArray(response.data?.snapshots) ? response.data.snapshots : [],
      "ecom-selection-supply-match",
    );
    const uploadedSnapshotMap = new Map(
      uploadedSnapshots
        .map((item) => [String(item?.path || "").trim(), item] as const)
        .filter(([path]) => !!path),
    );
    const uploadedMatchedItems = Array.isArray(response.data?.matchedItems)
      ? response.data.matchedItems.map((item) =>
          mergeUploadedSnapshotsIntoValue(item, uploadedSnapshotMap),
        )
      : [];

    const finishedAt = new Date().toISOString();
    updateBrowserAutomationCommandExecution({
      running: false,
      taskId: runId,
      taskType: "ecom-selection-supply-match",
      queue: queueLabel,
      profileId,
      currentStep: response.success ? "找同款完成" : "找同款失败",
      progress: response.success ? 100 : null,
      lastError: response.success ? null : response.message || "找同款失败",
      runtime: {
        runId,
        taskId,
        matchType,
        profileId,
        supplierPlatforms,
        status: response.status || (response.success ? "success" : "failed"),
        summary: response.data?.summary || null,
      },
      updatedAt: finishedAt,
    });

    await syncUploaderRuntimeFromLocalState({
      busy: false,
      state: undefined,
      currentTaskId: null,
      lastError: response.success ? null : response.message || "找同款失败",
    });

    return {
      success: response.success,
      message:
        response.message || (response.success ? "找同款完成" : "找同款失败"),
      data: {
        ...(response.data || {}),
        matchedItems: uploadedMatchedItems,
        runId,
        taskId,
        matchType,
        status: response.status || (response.success ? "success" : "failed"),
        snapshots: uploadedSnapshots,
      },
    };
  } catch (error) {
    const finishedAt = new Date().toISOString();
    const errorMessage = serializeError(error);

    updateBrowserAutomationCommandExecution({
      running: false,
      taskId: runId,
      taskType: "ecom-selection-supply-match",
      queue: queueLabel,
      profileId,
      currentStep: "找同款失败",
      progress: null,
      lastError: errorMessage,
      runtime: {
        runId,
        taskId,
        matchType,
        profileId,
        supplierPlatforms,
        status: "failed",
      },
      updatedAt: finishedAt,
    });

    await syncUploaderRuntimeFromLocalState({
      busy: false,
      state: undefined,
      currentTaskId: null,
      lastError: errorMessage,
    });

    return {
      success: false,
      message: errorMessage,
      data: {
        runId,
        taskId,
        matchType,
        status: "failed",
      },
    };
  }
}

async function fetchNetworkProfile(force = false) {
  if (typeof fetch === "undefined") {
    return;
  }
  const lastFetched = networkProfile.fetchedAt
    ? Date.parse(networkProfile.fetchedAt)
    : 0;
  if (!force && lastFetched && Date.now() - lastFetched < NETWORK_CACHE_TTL) {
    return;
  }
  if (networkFetchPromise) {
    return networkFetchPromise;
  }

  networkFetchPromise = (async () => {
    try {
      const response = await fetch(LOCATION_ENDPOINT, { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await response.json();
      const patch: NetworkProfile = {
        ip: data.ip,
        city: data.city,
        region: data.region,
        country: data.country_name || data.country,
        org: data.org,
        timezone: data.timezone,
        fetchedAt: new Date().toISOString(),
        source: "ipapi.co",
      };
      Object.assign(networkProfile, patch);
      if (socket?.connected) {
        emitClientInfo();
      }
      emitter.emit("log", {
        level: "info",
        message: `[ws] 网络信息刷新: ${patch.ip || "unknown"}`,
      });
    } catch (error) {
      emitter.emit("log", {
        level: "warn",
        message: `[ws] 获取网络信息失败: ${serializeError(error)}`,
      });
    } finally {
      networkFetchPromise = null;
    }
  })();

  await networkFetchPromise;
}

function updateState(patch: Partial<WsState>) {
  Object.assign(wsState, patch);
  emitter.emit("log", {
    level: "info",
    message: `[ws] state updated ${JSON.stringify(patch)}`,
  });
}

function registerLocalService(handler: LocalServiceHandler) {
  const pluginKey = normalizePluginKey(handler.pluginKey || handler.key);
  localServiceHandlers.set(pluginKey, {
    ...handler,
    key: pluginKey,
    pluginKey,
    channel: handler.channel || "client-bridge",
  });
}

async function emitServiceRuntime(
  service: string,
  runtime: ClientServiceStatus,
) {
  const pluginKey = normalizePluginKey(service);
  const legacyServiceKey = getLegacyServiceKey(pluginKey);
  const normalizedRuntime = sanitizeClientServiceRuntimeForWs(pluginKey, {
    ...runtime,
    key: pluginKey,
    pluginKey,
  });
  emitter.emit("serviceRuntime", {
    service: legacyServiceKey,
    pluginKey,
    runtime: normalizedRuntime,
  });
  if (!socket?.connected) {
    return;
  }
  const now = Date.now();
  const fingerprint = buildWsFingerprint(normalizedRuntime);
  const previousEmit = lastServiceRuntimeEmitCache.get(pluginKey);
  if (
    previousEmit &&
    previousEmit.fingerprint === fingerprint &&
    now - previousEmit.emittedAt < WS_SERVICE_RUNTIME_REFRESH_MS
  ) {
    return;
  }
  socket.emit("service-runtime", {
    service: legacyServiceKey,
    pluginKey,
    runtime: normalizedRuntime,
  });
  lastServiceRuntimeEmitCache.set(pluginKey, {
    fingerprint,
    emittedAt: now,
  });
}

async function syncServiceRuntime(serviceKey: string) {
  const pluginKey = normalizePluginKey(serviceKey);
  if (!shouldReportServiceRuntime(pluginKey)) {
    return null;
  }
  const handler = localServiceHandlers.get(pluginKey);
  if (!handler?.getRuntime) {
    return null;
  }

  try {
    const runtimePatch = await handler.getRuntime();
    const nextRuntime = updateServiceStatus(pluginKey, runtimePatch, {
      emitClientInfo: false,
    });
    await emitServiceRuntime(pluginKey, nextRuntime);
    if (
      pluginKey === "ps-automation" &&
      nextRuntime.available === true &&
      !nextRuntime.lastError &&
      autoPsdBatchState.lastError
    ) {
      emitPsAutomationStatus({
        lastError: null,
        currentStep: autoPsdBatchState.running
          ? autoPsdBatchState.currentStep
          : null,
      });
    }
    return nextRuntime;
  } catch (error) {
    const failedRuntime = updateServiceStatus(
      pluginKey,
      {
        label: handler.label,
        connected: false,
        available: false,
        status: "error",
        state: "error",
        busy: false,
        message: serializeError(error),
        lastError: serializeError(error),
        supportedCommands: clientInfo.services?.[pluginKey]
          ?.supportedCommands || ["refreshRuntime"],
      },
      { emitClientInfo: false },
    );
    await emitServiceRuntime(pluginKey, failedRuntime);
    return failedRuntime;
  }
}

let uploaderRuntimeSyncPromise: Promise<Partial<ClientServiceStatus> | null> | null =
  null;

function queueUploaderRuntimeSync() {
  if (uploaderRuntimeSyncPromise) {
    return uploaderRuntimeSyncPromise;
  }

  uploaderRuntimeSyncPromise = syncServiceRuntime("uploader").finally(() => {
    uploaderRuntimeSyncPromise = null;
  });
  return uploaderRuntimeSyncPromise;
}

async function fetchRemotionJson(
  path: string,
  init?: RequestInit & { timeoutMs?: number },
) {
  const { timeoutMs = REMOTION_REQUEST_TIMEOUT_MS, ...requestInit } =
    init || {};
  const nativeApi = getNativeApi() as any;
  if (!nativeApi) {
    throw new Error("当前环境未注入桌面端 video-template 能力");
  }

  const bodyPayload =
    typeof requestInit.body === "string" && requestInit.body.trim()
      ? JSON.parse(requestInit.body)
      : requestInit.body && typeof requestInit.body === "object"
        ? requestInit.body
        : {};

  const action = async () => {
    if (path === "/api/health") {
      return nativeApi.getVideoTemplateStatus?.();
    }
    if (path === "/api/templates") {
      return nativeApi.getVideoTemplateCatalog?.();
    }
    if (path === "/api/renders") {
      if (String(requestInit.method || "GET").toUpperCase() === "POST") {
        return nativeApi.enqueueVideoTemplateRender?.(bodyPayload || {});
      }
      return nativeApi.listVideoTemplateRenders?.();
    }
    if (path.startsWith("/api/renders/")) {
      const jobId = decodeURIComponent(
        path.replace("/api/renders/", "").trim(),
      );
      if (!jobId) {
        throw new Error("缺少 jobId");
      }
      if (String(requestInit.method || "GET").toUpperCase() === "DELETE") {
        return nativeApi.cancelVideoTemplateRender?.(jobId);
      }
      return nativeApi.getVideoTemplateRender?.(jobId);
    }

    throw new Error(`未实现的 video-template 路径: ${path}`);
  };

  try {
    const result = await Promise.race([
      action(),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error(`Video Template 心跳超时 (${timeoutMs}ms)`)),
          timeoutMs,
        ),
      ),
    ]);
    return result;
  } catch (error: any) {
    throw error;
  }
}

async function getCachedRemotionTemplates(force = false) {
  const now = Date.now();
  if (
    !force &&
    remotionTemplateCache.items.length > 0 &&
    now - remotionTemplateCache.lastFetchedAt < REMOTION_TEMPLATE_CACHE_TTL_MS
  ) {
    return remotionTemplateCache.items;
  }

  const templatesRes = await fetchRemotionJson("/api/templates", {
    timeoutMs: REMOTION_TEMPLATE_REQUEST_TIMEOUT_MS,
  });
  const templatesPayload = templatesRes?.data || templatesRes;
  const templates = Array.isArray(templatesPayload?.templates)
    ? templatesPayload.templates
    : Array.isArray(templatesPayload?.list)
      ? templatesPayload.list
      : Array.isArray(templatesPayload?.records)
        ? templatesPayload.records
        : Array.isArray(templatesPayload?.data)
          ? templatesPayload.data
          : Array.isArray(templatesPayload)
            ? templatesPayload
            : [];

  remotionTemplateCache.items = templates;
  remotionTemplateCache.lastFetchedAt = now;

  return remotionTemplateCache.items;
}

function normalizeRemotionQueueJobStatus(status: unknown) {
  const normalized = String(status || "")
    .trim()
    .toLowerCase();

  if (!normalized) {
    return "queued";
  }
  if (normalized === "in-progress" || normalized === "processing") {
    return "in-progress";
  }
  if (normalized === "completed" || normalized === "success") {
    return "completed";
  }
  if (normalized === "failed" || normalized === "error") {
    return "failed";
  }
  if (normalized === "queued" || normalized === "pending") {
    return "queued";
  }
  return normalized;
}

function normalizeRemotionQueueJob(job: any) {
  const numericProgress = Number(job?.progress);

  return {
    id: String(job?.id || job?.jobId || "").trim(),
    status: normalizeRemotionQueueJobStatus(job?.status),
    progress: Number.isFinite(numericProgress)
      ? Math.max(0, Math.min(1, numericProgress))
      : null,
    stage: String(job?.stage || "").trim() || null,
    message: String(job?.message || "").trim() || null,
    createdAt:
      typeof job?.createdAt === "number" ? Number(job.createdAt) : null,
    startedAt:
      typeof job?.startedAt === "number" ? Number(job.startedAt) : null,
    completedAt:
      typeof job?.completedAt === "number" ? Number(job.completedAt) : null,
    updatedAt:
      typeof job?.updatedAt === "number" ? Number(job.updatedAt) : null,
    lastHeartbeatAt:
      typeof job?.lastHeartbeatAt === "number"
        ? Number(job.lastHeartbeatAt)
        : null,
    elapsedMs:
      typeof job?.elapsedMs === "number" ? Number(job.elapsedMs) : null,
    videoUrl: String(job?.videoUrl || "").trim() || null,
    localPath: String(job?.localPath || "").trim() || null,
    data:
      job?.data && typeof job.data === "object" && !Array.isArray(job.data)
        ? job.data
        : {},
  };
}

function toRemotionIsoTimestamp(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }

  const normalized = String(value || "").trim();
  return normalized || null;
}

function resolveRemotionResponseMessage(
  payload: Record<string, any> | null | undefined,
  fallbackMessage: string,
) {
  const candidates = [
    payload?.message,
    payload?.error,
    payload?.error?.message,
    payload?.data?.message,
    payload?.data?.error,
    payload?.data?.error?.message,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return fallbackMessage;
}

function ensureRemotionResponseOk(
  payload: Record<string, any> | null | undefined,
  fallbackMessage: string,
) {
  if (payload?.success === false) {
    throw new Error(resolveRemotionResponseMessage(payload, fallbackMessage));
  }

  return payload;
}

async function getRemotionQueueSnapshot(targetJobId?: string | null) {
  const response = ensureRemotionResponseOk(
    await fetchRemotionJson("/api/renders", {
      timeoutMs: REMOTION_HEALTH_TIMEOUT_MS,
    }),
    "获取本地视频渲染队列失败",
  );
  const jobList = Array.isArray(response?.data)
    ? response.data
    : Array.isArray(response)
      ? response
      : [];
  const jobs = jobList
    .map((job: any) => normalizeRemotionQueueJob(job))
    .filter((job: ReturnType<typeof normalizeRemotionQueueJob>) => !!job.id);

  const activeJobs = jobs
    .filter((job) => job.status === "queued" || job.status === "in-progress")
    .sort((left, right) => {
      const leftPriority = left.status === "in-progress" ? 0 : 1;
      const rightPriority = right.status === "in-progress" ? 0 : 1;
      if (leftPriority !== rightPriority) {
        return leftPriority - rightPriority;
      }

      const leftTimestamp =
        left.status === "in-progress"
          ? (left.startedAt ?? left.createdAt ?? 0)
          : (left.createdAt ?? 0);
      const rightTimestamp =
        right.status === "in-progress"
          ? (right.startedAt ?? right.createdAt ?? 0)
          : (right.createdAt ?? 0);

      return leftTimestamp - rightTimestamp;
    });

  const normalizedTargetJobId = String(targetJobId || "").trim();
  const targetIndex = normalizedTargetJobId
    ? activeJobs.findIndex((job) => job.id === normalizedTargetJobId)
    : -1;

  return {
    jobs,
    activeJobs,
    activeJobsCount: activeJobs.length,
    queuedJobsCount: activeJobs.filter((job) => job.status === "queued").length,
    processingJobsCount: activeJobs.filter(
      (job) => job.status === "in-progress",
    ).length,
    currentJob: activeJobs.find((job) => job.status === "in-progress") || null,
    currentJobId:
      activeJobs.find((job) => job.status === "in-progress")?.id || null,
    targetJob: targetIndex >= 0 ? activeJobs[targetIndex] : null,
    queuePosition: targetIndex >= 0 ? targetIndex + 1 : null,
    queueAheadCount: targetIndex >= 0 ? targetIndex : null,
  };
}

function buildRemotionQueuePayload(
  snapshot:
    | Awaited<ReturnType<typeof getRemotionQueueSnapshot>>
    | null
    | undefined,
  fallbackJob?: any,
) {
  const targetJob =
    snapshot?.targetJob ||
    (fallbackJob ? normalizeRemotionQueueJob(fallbackJob) : null);

  return {
    queueStatus: targetJob?.status || null,
    queuePosition:
      typeof snapshot?.queuePosition === "number"
        ? snapshot.queuePosition
        : null,
    queueAheadCount:
      typeof snapshot?.queueAheadCount === "number"
        ? snapshot.queueAheadCount
        : null,
    queueActiveCount:
      typeof snapshot?.activeJobsCount === "number"
        ? snapshot.activeJobsCount
        : null,
    queueQueuedCount:
      typeof snapshot?.queuedJobsCount === "number"
        ? snapshot.queuedJobsCount
        : null,
    queueProcessingCount:
      typeof snapshot?.processingJobsCount === "number"
        ? snapshot.processingJobsCount
        : null,
    localJobStatus: targetJob?.status || null,
    localJobStage: targetJob?.stage || null,
    localJobMessage: targetJob?.message || null,
    createdAt: toRemotionIsoTimestamp(targetJob?.createdAt),
    startedAt: toRemotionIsoTimestamp(targetJob?.startedAt),
    completedAt: toRemotionIsoTimestamp(targetJob?.completedAt),
    lastHeartbeatAt: toRemotionIsoTimestamp(targetJob?.lastHeartbeatAt),
    updatedAt: toRemotionIsoTimestamp(targetJob?.updatedAt),
    elapsedMs:
      typeof targetJob?.elapsedMs === "number" ? targetJob.elapsedMs : null,
  };
}

function buildRemotionQueuedMessage(
  snapshot:
    | Awaited<ReturnType<typeof getRemotionQueueSnapshot>>
    | null
    | undefined,
) {
  const aheadCount = Number(snapshot?.queueAheadCount);
  if (Number.isFinite(aheadCount)) {
    if (aheadCount <= 0) {
      return "排队中，即将开始";
    }
    return `排队中，前方 ${aheadCount} 个任务`;
  }

  return "排队中";
}

function getRemotionPayloadMetaValue(
  payload: Record<string, any>,
  key: string,
) {
  if (Object.prototype.hasOwnProperty.call(payload, key)) {
    return payload[key];
  }

  const responseData =
    payload.responseData &&
    typeof payload.responseData === "object" &&
    !Array.isArray(payload.responseData)
      ? payload.responseData
      : null;

  return responseData && Object.prototype.hasOwnProperty.call(responseData, key)
    ? responseData[key]
    : null;
}

async function getRemotionRuntime() {
  const checkedAt = new Date().toISOString();
  const startedAt = Date.now();
  const previousRuntime = clientInfo.services?.["video-template"];
  const previousDetails =
    previousRuntime?.details && typeof previousRuntime.details === "object"
      ? (previousRuntime.details as Record<string, any>)
      : {};

  try {
    const health = await fetchRemotionJson("/api/health", {
      timeoutMs: REMOTION_HEALTH_TIMEOUT_MS,
    });
    const healthPayload = (health?.data || health || null) as Record<
      string,
      any
    > | null;
    const isIdleNotLoaded =
      healthPayload?.status === "idle" || healthPayload?.warmed === false;

    if (isIdleNotLoaded) {
      const templates = await getCachedRemotionTemplates(true).catch(() =>
        Array.isArray(healthPayload?.templates)
          ? healthPayload.templates
          : Array.isArray(previousDetails.templates)
            ? previousDetails.templates
            : remotionTemplateCache.items,
      );
      return {
        label: "Video Template 视频引擎",
        connected: false,
        available: false,
        status: "disconnected" as const,
        state: "offline" as const,
        busy: false,
        message: "Video Template 未启动",
        endpoint: REMOTION_LOCAL_BASE,
        lastCheckedAt: checkedAt,
        lastError: null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "start",
          "stop",
          "enqueueRender",
        ],
        details: {
          templates,
          health: healthPayload,
          engines: healthPayload?.engines || {
            remotion: { available: true },
            hyperframes: { available: false },
          },
          processStatus: "stopped",
          serviceHealthy: false,
          warmed: false,
          lastHeartbeatAt: checkedAt,
          templateCount:
            templates.length || Number(healthPayload?.templateCount || 0),
          queueCount: 0,
          activeJobsCount: 0,
          queuedJobsCount: 0,
          processingJobsCount: 0,
          currentExecution: {
            running: false,
          },
        },
      };
    }

    if (
      health?.success === false ||
      (healthPayload &&
        typeof healthPayload === "object" &&
        "status" in healthPayload &&
        healthPayload.status !== "ok")
    ) {
      throw new Error(
        resolveRemotionResponseMessage(
          healthPayload || health,
          "Video Template 健康检查返回异常",
        ),
      );
    }

    const healthTemplates = Array.isArray(healthPayload?.templates)
      ? healthPayload.templates
      : [];
    const templateCount = Number(
      healthPayload?.templateCount ??
        (healthTemplates.length > 0 ? healthTemplates.length : undefined) ??
        previousDetails.templateCount ??
        remotionTemplateCache.items.length,
    );
    const previousTemplates = Array.isArray(previousDetails.templates)
      ? previousDetails.templates
      : remotionTemplateCache.items;
    const shouldRefreshTemplates =
      !healthTemplates.length ||
      !previousTemplates.length ||
      (Number.isFinite(templateCount) &&
        templateCount >= 0 &&
        templateCount !== previousTemplates.length);
    const catalogTemplates = await getCachedRemotionTemplates(
      shouldRefreshTemplates,
    ).catch(() => []);
    const templates = catalogTemplates.length
      ? catalogTemplates
      : healthTemplates.length
        ? healthTemplates
        : previousTemplates;
    const queueSnapshot = await getRemotionQueueSnapshot().catch(() => null);
    const heartbeatLatencyMs = Date.now() - startedAt;
    const activeJobsCount =
      typeof queueSnapshot?.activeJobsCount === "number"
        ? queueSnapshot.activeJobsCount
        : 0;
    const queuedJobsCount =
      typeof queueSnapshot?.queuedJobsCount === "number"
        ? queueSnapshot.queuedJobsCount
        : 0;
    const processingJobsCount =
      typeof queueSnapshot?.processingJobsCount === "number"
        ? queueSnapshot.processingJobsCount
        : 0;
    const currentExecution =
      queueSnapshot?.currentJob || queueSnapshot?.activeJobs?.[0] || null;
    const isBusy = activeJobsCount > 0;

    return {
      label: "Video Template 视频引擎",
      connected: true,
      available: true,
      status: "connected" as const,
      state: isBusy ? ("busy" as const) : ("idle" as const),
      busy: isBusy,
      message: "服务可用",
      endpoint: REMOTION_LOCAL_BASE,
      lastCheckedAt: checkedAt,
      lastError: null,
      currentTaskId: currentExecution?.id || null,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "start",
        "stop",
        "enqueueRender",
      ],
      details: {
          templates,
          health: healthPayload,
          // 渲染引擎能力：服务端据此把 hyperframes 任务只派给支持的客户端
          engines: healthPayload?.engines || {
            remotion: { available: true },
            hyperframes: { available: false },
          },
          processStatus: "embedded",
        serviceHealthy: true,
        heartbeatLatencyMs,
        lastHeartbeatAt: checkedAt,
        templateCount:
          templates.length ||
          (Number.isFinite(templateCount) ? templateCount : 0),
        queueCount: activeJobsCount,
        activeJobsCount,
        queuedJobsCount,
        processingJobsCount,
        currentExecution: currentExecution
          ? {
              running: currentExecution.status === "in-progress",
              jobId: currentExecution.id,
              templateId: currentExecution.data?.templateId || null,
              progress:
                typeof currentExecution.progress === "number"
                  ? Math.round(currentExecution.progress * 100)
                  : null,
              createdAt: toRemotionIsoTimestamp(currentExecution.createdAt),
              startedAt: toRemotionIsoTimestamp(currentExecution.startedAt),
              elapsedMs:
                typeof currentExecution.elapsedMs === "number"
                  ? currentExecution.elapsedMs
                  : null,
            }
          : {
              running: false,
            },
      },
    };
  } catch (error) {
    const errorMessage = serializeError(error);

    return {
      label: "Video Template 视频引擎",
      connected: false,
      available: false,
      status: "error" as const,
      state: "error" as const,
      busy: false,
      message: errorMessage,
      endpoint: REMOTION_LOCAL_BASE,
      lastCheckedAt: checkedAt,
      lastError: errorMessage,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "start",
        "stop",
        "enqueueRender",
      ],
      details: {
        templates: Array.isArray(previousDetails.templates)
          ? previousDetails.templates
          : remotionTemplateCache.items,
        processStatus: "embedded",
        serviceHealthy: false,
        lastHeartbeatAt: checkedAt,
        heartbeatError: errorMessage,
      },
    };
  }
}

async function reportRemotionRecordStatus(
  recordId: string,
  payload: Record<string, any>,
) {
  const token = await getTokenFromClient();
  const response = await fetch(
    `${getRemoteApiBase()}/remotion-video-record/${encodeURIComponent(recordId)}/status`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    },
  );

  if (!response.ok) {
    const json = await response.json().catch(() => ({}));
    throw new Error(
      String(json?.message || json?.msg || `状态回传失败: ${response.status}`),
    );
  }

  return response.json().catch(() => null);
}

async function getAiTtsRuntime() {
  const checkedAt = new Date().toISOString();
  const startedAt = Date.now();
  try {
    const nativeApi = getNativeApi() as any;
    if (!nativeApi?.getAiTtsStatus) {
      return {
        label: "AI 语音处理引擎",
        connected: false,
        available: false,
        status: "disconnected" as const,
        state: "offline" as const,
        busy: false,
        message: "当前客户端不支持 AI 语音本地处理",
        endpoint: "electron://ai-tts",
        lastCheckedAt: checkedAt,
        lastError: "missing ipc handler",
        supportedCommands: ["refreshRuntime", "processAudio"],
        details: {},
      };
    }
    const status = await nativeApi.getAiTtsStatus();
    const busy = Boolean(status?.busy);
    return {
      label: "AI 语音处理引擎",
      connected: true,
      available: Boolean(status?.available !== false),
      status: "connected" as const,
      state: (busy ? "busy" : "idle") as "busy" | "idle",
      busy,
      message: String(status?.message || "AI 语音客户端引擎就绪"),
      endpoint: "electron://ai-tts",
      lastCheckedAt: checkedAt,
      lastError: status?.lastError || null,
      supportedCommands: ["refreshRuntime", "processAudio"],
      details: {
        ffmpegAvailable: Boolean(status?.ffmpegAvailable),
        ffprobeAvailable: Boolean(status?.ffprobeAvailable),
        workspaceDir: status?.workspaceDir || null,
        activeJobs: Number(status?.activeJobs || 0),
        completedCount: Number(status?.completedCount || 0),
        failedCount: Number(status?.failedCount || 0),
        heartbeatLatencyMs: Date.now() - startedAt,
      },
    };
  } catch (error: any) {
    return {
      label: "AI 语音处理引擎",
      connected: false,
      available: false,
      status: "error" as const,
      state: "error" as const,
      busy: false,
      message: error?.message || "获取 AI 语音引擎状态失败",
      endpoint: "electron://ai-tts",
      lastCheckedAt: checkedAt,
      lastError: error?.message || String(error),
      supportedCommands: ["refreshRuntime", "processAudio"],
      details: {},
    };
  }
}

async function reportAiTtsRecordStatus(
  recordId: string,
  payload: Record<string, any>,
) {
  const token = await getTokenFromClient();
  const response = await fetch(
    `${getRemoteApiBase()}/ai/tts-record/${encodeURIComponent(recordId)}/client-report`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    },
  );
  if (!response.ok) {
    const json = await response.json().catch(() => ({}));
    throw new Error(
      String(json?.message || json?.msg || `AI 语音状态回传失败: ${response.status}`),
    );
  }
  return response.json().catch(() => null);
}

async function executeAiTtsProcessAudio(command: ServiceCommandEnvelope) {
  const payload = command.payload || {};
  const recordId = String(payload.recordId || "").trim();
  if (!recordId) {
    throw new Error("缺少 recordId");
  }
  const nativeApi = getNativeApi() as any;
  if (!nativeApi?.processAiTtsAudio) {
    throw new Error("客户端未提供 ai-tts:process-audio 能力");
  }

  if (socket?.connected) {
    socket.emit("ai-tts-record-status", {
      recordId,
      commandId: command.commandId || null,
      status: "processing",
      reportedAt: new Date().toISOString(),
    });
  }

  const result = await nativeApi.processAiTtsAudio({
    recordId,
    text: payload.text || "",
    audioBase64: payload.audioBase64 || null,
    sourceUrl: payload.sourceUrl || null,
    format: payload.format || "wav",
    options: payload.options || {},
  });

  const reportBody = {
    commandId: command.commandId || null,
    status: result?.status || "failed",
    url: result?.url || null,
    resultUrl: result?.resultUrl || null,
    localPath: result?.localPath || null,
    format: result?.format || payload.format || "wav",
    duration: typeof result?.duration === "number" ? result.duration : null,
    subtitle: result?.subtitle || null,
    elapsedMs: typeof result?.elapsedMs === "number" ? result.elapsedMs : null,
    engine: result?.engine || "yishe-client-ai-tts",
    errorMessage: result?.errorMessage || null,
  };

  await reportAiTtsRecordStatus(recordId, reportBody);

  if (socket?.connected) {
    socket.emit("ai-tts-record-status", {
      recordId,
      ...reportBody,
      reportedAt: new Date().toISOString(),
    });
  }

  return {
    success: reportBody.status === "success",
    message:
      reportBody.status === "success"
        ? `AI 语音客户端处理完成 (${reportBody.elapsedMs ?? 0}ms)`
        : reportBody.errorMessage || "AI 语音客户端处理失败",
    data: reportBody,
  };
}

function normalizeRemotionRecordProgress(progress: unknown) {
  const numericValue = Number(progress);
  if (!Number.isFinite(numericValue)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(numericValue)));
}

function buildRemotionRecordRealtimePayload(
  recordId: string,
  payload: Record<string, any>,
) {
  return {
    recordId,
    status: payload.status || "processing",
    progress: normalizeRemotionRecordProgress(payload.progress),
    message: payload.message || "",
    errorMessage: payload.errorMessage || null,
    remotionJobId: payload.remotionJobId || null,
    remotionVideoUrl: payload.remotionVideoUrl || null,
    resultUrl: payload.resultUrl || null,
    url: payload.url || null,
    queueStatus: getRemotionPayloadMetaValue(payload, "queueStatus"),
    queuePosition: getRemotionPayloadMetaValue(payload, "queuePosition"),
    queueAheadCount: getRemotionPayloadMetaValue(payload, "queueAheadCount"),
    queueActiveCount: getRemotionPayloadMetaValue(payload, "queueActiveCount"),
    queueQueuedCount: getRemotionPayloadMetaValue(payload, "queueQueuedCount"),
    queueProcessingCount: getRemotionPayloadMetaValue(
      payload,
      "queueProcessingCount",
    ),
    localJobStatus: getRemotionPayloadMetaValue(payload, "localJobStatus"),
    localJobStage: getRemotionPayloadMetaValue(payload, "localJobStage"),
    localJobMessage: getRemotionPayloadMetaValue(payload, "localJobMessage"),
    createdAt: getRemotionPayloadMetaValue(payload, "createdAt"),
    startedAt: getRemotionPayloadMetaValue(payload, "startedAt"),
    completedAt: getRemotionPayloadMetaValue(payload, "completedAt"),
    lastHeartbeatAt: getRemotionPayloadMetaValue(payload, "lastHeartbeatAt"),
    elapsedMs: getRemotionPayloadMetaValue(payload, "elapsedMs"),
    reportedAt: new Date().toISOString(),
  };
}

function shouldPersistRemotionRecordStatus(
  recordId: string,
  payload: Record<string, any>,
) {
  const normalizedStatus = String(payload.status || "")
    .trim()
    .toLowerCase();
  if (!normalizedStatus) {
    return false;
  }

  if (normalizedStatus === "success" || normalizedStatus === "failed") {
    return true;
  }

  const cacheEntry = remotionRecordRuntimeCache.get(recordId);
  if (!cacheEntry) {
    return true;
  }

  const currentFingerprint = buildWsFingerprint({
    status: normalizedStatus,
    progress: normalizeRemotionRecordProgress(payload.progress),
    message: payload.message || null,
    remotionJobId: payload.remotionJobId || null,
    remotionVideoUrl: payload.remotionVideoUrl || null,
    resultUrl: payload.resultUrl || null,
    url: payload.url || null,
    storageType: payload.storageType || null,
    localPath: payload.localPath || null,
    queueStatus: getRemotionPayloadMetaValue(payload, "queueStatus"),
    queuePosition: getRemotionPayloadMetaValue(payload, "queuePosition"),
    queueAheadCount: getRemotionPayloadMetaValue(payload, "queueAheadCount"),
    queueActiveCount: getRemotionPayloadMetaValue(payload, "queueActiveCount"),
    queueQueuedCount: getRemotionPayloadMetaValue(payload, "queueQueuedCount"),
    queueProcessingCount: getRemotionPayloadMetaValue(
      payload,
      "queueProcessingCount",
    ),
    localJobStage: getRemotionPayloadMetaValue(payload, "localJobStage"),
    localJobMessage: getRemotionPayloadMetaValue(payload, "localJobMessage"),
  });

  if (currentFingerprint === cacheEntry.lastPersistedFingerprint) {
    return false;
  }

  if (normalizedStatus !== cacheEntry.lastPersistedStatus) {
    return true;
  }

  const currentProgress = normalizeRemotionRecordProgress(payload.progress);
  if (
    currentProgress !== null &&
    cacheEntry.lastPersistedProgress !== null &&
    currentProgress - cacheEntry.lastPersistedProgress >=
      REMOTION_RECORD_PROGRESS_PERSIST_STEP
  ) {
    return true;
  }

  return (
    Date.now() - cacheEntry.lastPersistedAt >=
    REMOTION_RECORD_PROGRESS_PERSIST_INTERVAL_MS
  );
}

async function syncRemotionRecordStatus(
  recordId: string,
  payload: Record<string, any>,
  options?: {
    persist?: "always" | "auto" | "never";
  },
) {
  const persistMode = options?.persist || "auto";
  const normalizedProgress = normalizeRemotionRecordProgress(payload.progress);
  const realtimePayload = buildRemotionRecordRealtimePayload(recordId, payload);
  const eventFingerprint = buildWsFingerprint(realtimePayload);
  const cacheEntry = remotionRecordRuntimeCache.get(recordId) || {
    lastEventFingerprint: "",
    lastPersistedFingerprint: "",
    lastPersistedAt: 0,
    lastPersistedProgress: null,
    lastPersistedStatus: null,
  };

  if (
    socket?.connected &&
    eventFingerprint !== cacheEntry.lastEventFingerprint
  ) {
    socket.emit("remotion-video-record-status", realtimePayload);
    cacheEntry.lastEventFingerprint = eventFingerprint;
  }

  const shouldPersist =
    persistMode === "always"
      ? true
      : persistMode === "never"
        ? false
        : shouldPersistRemotionRecordStatus(recordId, payload);

  if (shouldPersist) {
    await reportRemotionRecordStatus(recordId, payload);
    cacheEntry.lastPersistedFingerprint = buildWsFingerprint({
      status: payload.status || null,
      progress: normalizedProgress,
      message: payload.message || null,
      errorMessage: payload.errorMessage || null,
      remotionJobId: payload.remotionJobId || null,
      remotionVideoUrl: payload.remotionVideoUrl || null,
      resultUrl: payload.resultUrl || null,
      url: payload.url || null,
      queueStatus: getRemotionPayloadMetaValue(payload, "queueStatus"),
      queuePosition: getRemotionPayloadMetaValue(payload, "queuePosition"),
      queueAheadCount: getRemotionPayloadMetaValue(payload, "queueAheadCount"),
      queueActiveCount: getRemotionPayloadMetaValue(
        payload,
        "queueActiveCount",
      ),
      queueQueuedCount: getRemotionPayloadMetaValue(
        payload,
        "queueQueuedCount",
      ),
      queueProcessingCount: getRemotionPayloadMetaValue(
        payload,
        "queueProcessingCount",
      ),
      localJobStage: getRemotionPayloadMetaValue(payload, "localJobStage"),
      localJobMessage: getRemotionPayloadMetaValue(payload, "localJobMessage"),
    });
    cacheEntry.lastPersistedAt = Date.now();
    cacheEntry.lastPersistedProgress = normalizedProgress;
    cacheEntry.lastPersistedStatus = String(payload.status || "")
      .trim()
      .toLowerCase();
  }

  const normalizedStatus = String(payload.status || "")
    .trim()
    .toLowerCase();
  if (normalizedStatus === "success" || normalizedStatus === "failed") {
    remotionRecordRuntimeCache.delete(recordId);
    return;
  }

  remotionRecordRuntimeCache.set(recordId, cacheEntry);
}

async function executeRemotionRender(command: ServiceCommandEnvelope) {
  const recordId = String(command.payload?.recordId || "").trim();
  const templateId = String(command.payload?.templateId || "").trim();
  const storageType: "local" | "cloud" =
    String(command.payload?.storageType || "").trim().toLowerCase() === "cloud"
      ? "cloud"
      : "local";
  if (!recordId) {
    throw new Error("缺少 recordId");
  }
  if (!templateId) {
    throw new Error("缺少 templateId");
  }

  await syncRemotionRecordStatus(
    recordId,
    {
      status: "assigned",
      message: "客户端已接单，等待加入本地队列",
      responseData: {
        commandId: command.commandId,
        acceptedAt: new Date().toISOString(),
      },
    },
    { persist: "always" },
  );

  try {
    const createRes = await fetchRemotionJson("/api/renders", {
      method: "POST",
      timeoutMs: REMOTION_RENDER_CREATE_TIMEOUT_MS,
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        templateId,
        inputProps: command.payload?.inputProps || {},
        ...(command.payload?.engine
          ? { engine: command.payload.engine }
          : {}),
        ...(command.payload?.html ? { html: command.payload.html } : {}),
      }),
    }).then((result) =>
      ensureRemotionResponseOk(result, "本地 Video Template 创建渲染任务失败"),
    );

    const jobId = String(
      createRes?.data?.jobId || createRes?.jobId || "",
    ).trim();
    if (!jobId) {
      throw new Error("本地 Video Template 未返回 jobId");
    }

    const initialQueueSnapshot = await getRemotionQueueSnapshot(jobId).catch(
      () => null,
    );
    const initialQueuePayload = buildRemotionQueuePayload(
      initialQueueSnapshot,
      createRes?.data || createRes,
    );

    await syncRemotionRecordStatus(
      recordId,
      {
        status: "queued",
        remotionJobId: jobId,
        message: buildRemotionQueuedMessage(initialQueueSnapshot),
        ...initialQueuePayload,
        responseData: {
          commandId: command.commandId,
          jobCreatedAt: new Date().toISOString(),
          ...initialQueuePayload,
        },
      },
      { persist: "always" },
    );
    void syncServiceRuntime("video-template");

    let queryFailures = 0;
    while (true) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      let jobRes;
      try {
        jobRes = ensureRemotionResponseOk(
          await fetchRemotionJson(`/api/renders/${encodeURIComponent(jobId)}`, {
            timeoutMs: REMOTION_RENDER_QUERY_TIMEOUT_MS,
          }),
          "查询本地视频渲染任务失败",
        );
        queryFailures = 0;
      } catch (err) {
        // 重渲染期间主进程事件 loop 可能单次卡顿 >60s，单次查询超时不应判死整条渲染
        queryFailures += 1;
        if (queryFailures < 3) {
          logger.warn("[ws] remotion render query transient failure", {
            jobId,
            attempt: queryFailures,
            error: String((err as Error)?.message || err),
          });
          continue;
        }
        throw err;
      }
      const payload = jobRes?.data || jobRes || {};
      const status = normalizeRemotionQueueJobStatus(payload?.status);
      const progress = Number.isFinite(Number(payload?.progress))
        ? Math.round(Number(payload.progress) * 100)
        : null;

      if (status === "completed") {
        const completedQueuePayload = buildRemotionQueuePayload(null, payload);
        const renderedLocalPath =
          String(payload?.localPath || payload?.videoUrl || "").trim() || null;

        if (storageType === "local") {
          if (!renderedLocalPath) {
            throw new Error("视频渲染完成，但未获取到本地文件路径");
          }
          await syncRemotionRecordStatus(
            recordId,
            {
              status: "success",
              progress: 100,
              message: "视频渲染完成（已存至客户端本地目录）",
              storageType: "local",
              localPath: renderedLocalPath,
              remotionJobId: jobId,
              ...completedQueuePayload,
              responseData: {
                ...payload,
                ...completedQueuePayload,
                storageType: "local",
                localPath: renderedLocalPath,
                serviceUrl: payload?.videoUrl || null,
              },
            },
            { persist: "always" },
          );
          void syncServiceRuntime("video-template");
          return {
            success: true,
            message: "Video Template 视频渲染完成（本地存储）",
            data: {
              recordId,
              jobId,
              storageType: "local",
              localPath: renderedLocalPath,
            },
          };
        }

        try {
          const uploadedVideo = await uploadRemotionResultFileToCos(command, {
            recordId,
            jobId,
            localPath: payload?.localPath || null,
            serviceUrl: payload?.videoUrl || null,
          });
          await syncRemotionRecordStatus(
            recordId,
            {
              status: "success",
              progress: 100,
              message: "视频渲染完成（已上传云端 COS）",
              storageType: "cloud",
              localPath: uploadedVideo.localPath,
              remotionJobId: jobId,
              remotionVideoUrl: uploadedVideo.url,
              resultUrl: uploadedVideo.url,
              url: uploadedVideo.url,
              ...completedQueuePayload,
              responseData: {
                ...payload,
                ...completedQueuePayload,
                storageType: "cloud",
                cosUrl: uploadedVideo.url,
                cosKey: uploadedVideo.key,
                localPath: uploadedVideo.localPath,
                serviceUrl: uploadedVideo.serviceUrl,
              },
            },
            { persist: "always" },
          );
          void syncServiceRuntime("video-template");
          return {
            success: true,
            message: "Video Template 视频渲染完成",
            data: {
              recordId,
              jobId,
              storageType: "cloud",
              videoUrl: uploadedVideo.url,
              localPath: uploadedVideo.localPath,
              cosKey: uploadedVideo.key,
            },
          };
        } catch (error) {
          const errorMessage = `视频渲染完成，但上传 COS 失败: ${serializeError(error)}`;
          await syncRemotionRecordStatus(
            recordId,
            {
              status: "failed",
              progress: 100,
              message: errorMessage,
              errorMessage,
              remotionJobId: jobId,
              ...completedQueuePayload,
              responseData: {
                ...payload,
                ...completedQueuePayload,
                localPath: payload?.localPath || null,
                serviceUrl: payload?.videoUrl || null,
                uploadError: serializeError(error),
              },
            },
            { persist: "always" },
          );
          void syncServiceRuntime("video-template");
          throw new Error(errorMessage);
        }
      }

      if (status === "failed") {
        const errorMessage = String(
          payload?.error?.message || payload?.message || "本地视频渲染失败",
        );
        const failedQueuePayload = buildRemotionQueuePayload(null, payload);
        await syncRemotionRecordStatus(
          recordId,
          {
            status: "failed",
            progress,
            message: errorMessage,
            errorMessage,
            remotionJobId: jobId,
            ...failedQueuePayload,
            responseData: {
              ...payload,
              ...failedQueuePayload,
            },
          },
          { persist: "always" },
        );
        void syncServiceRuntime("video-template");
        throw new Error(errorMessage);
      }

      if (status === "queued") {
        const queueSnapshot = await getRemotionQueueSnapshot(jobId).catch(
          () => null,
        );
        const queuedPayload = buildRemotionQueuePayload(queueSnapshot, payload);
        await syncRemotionRecordStatus(
          recordId,
          {
            status: "queued",
            progress: null,
            message: buildRemotionQueuedMessage(queueSnapshot),
            remotionJobId: jobId,
            ...queuedPayload,
            responseData: {
              ...payload,
              ...queuedPayload,
            },
          },
          { persist: "auto" },
        );
        continue;
      }

      const processingQueuePayload = buildRemotionQueuePayload(null, payload);
      await syncRemotionRecordStatus(
        recordId,
        {
          status: "processing",
          progress,
          message: payload?.message || "本地渲染中",
          remotionJobId: jobId,
          ...processingQueuePayload,
          responseData: {
            ...payload,
            ...processingQueuePayload,
          },
        },
        { persist: "auto" },
      );
    }
  } catch (error) {
    // 捕获所有未处理的异常（如 template not found、网络错误等）
    // 确保错误状态能上报到服务端，防止前端一直卡在 0 进度
    const errorMessage = String(
      error instanceof Error
        ? error.message
        : JSON.stringify(error) || "视频渲染异常",
    );
    console.error(
      `[video-template:executeRemotionRender] 渲染失败: ${errorMessage}`,
      error,
    );

    await syncRemotionRecordStatus(
      recordId,
      {
        status: "failed",
        progress: 0,
        message: errorMessage,
        errorMessage,
        responseData: {
          commandId: command.commandId,
          error:
            error instanceof Error
              ? { message: error.message, stack: error.stack }
              : String(error),
          failedAt: new Date().toISOString(),
        },
      },
      { persist: "always" },
    );
    void syncServiceRuntime("video-template");

    throw new Error(errorMessage);
  }
}

async function fetchImageProcessingJson(
  path: string,
  init?: RequestInit & { timeoutMs?: number },
) {
  const { timeoutMs = IMAGE_PROCESSING_REQUEST_TIMEOUT_MS, ...requestInit } =
    init || {};
  const nativeApi = getNativeApi() as any;
  if (!nativeApi) {
    throw new Error("当前环境未注入桌面端 image-tool 能力");
  }

  const bodyPayload =
    typeof requestInit.body === "string" && requestInit.body.trim()
      ? JSON.parse(requestInit.body)
      : requestInit.body && typeof requestInit.body === "object"
        ? requestInit.body
        : {};

  const action = async () => {
    if (path === "/api/health") {
      const status = await nativeApi.getImageToolStatus?.();
      const processors = Array.isArray(status?.processors)
        ? status.processors
        : [];
      const imageProcessor = processors.find(
        (item: any) => item?.id === status?.defaultProcessorId,
      ) ||
        processors[0] || {
          installed: false,
          message: status?.lastError || "未检测到图像处理引擎",
        };
      return {
        success: !!status?.success,
        status: status?.success ? "healthy" : "unhealthy",
        defaultImageProcessorId: status?.defaultProcessorId || "",
        availableImageProcessors: processors,
        imageProcessor,
        data: {
          ...(status && typeof status === "object" ? status : {}),
          runtimeStatus: status?.status || "unknown",
          status: status?.success ? "healthy" : "unhealthy",
          defaultImageProcessorId: status?.defaultProcessorId || "",
          availableImageProcessors: processors,
          imageProcessor,
        },
      };
    }

    if (path === "/api/catalog") {
      return nativeApi.getImageToolCatalog?.();
    }
    if (path === "/api/operations") {
      return nativeApi.getImageToolOperations?.();
    }
    if (path === "/api/variations-config") {
      return nativeApi.getImageToolVariationsConfig?.();
    }
    if (path === "/api/image-processor-status") {
      const status = await nativeApi.getImageToolStatus?.();
      return {
        success: true,
        defaultProcessorId: status?.defaultProcessorId || "",
        processors: status?.processors || [],
      };
    }
    if (path === "/api/process") {
      return nativeApi.processImageTool?.(bodyPayload || {});
    }
    if (path === "/api/variations") {
      return nativeApi.generateImageToolVariations?.(bodyPayload || {});
    }
    if (path === "/api/files/delete") {
      return nativeApi.deleteImageToolFile?.({
        directory: bodyPayload?.directory || "output",
        fileName: bodyPayload?.filename || bodyPayload?.fileName,
      });
    }

    throw new Error(`未实现的 image-tool 路径: ${path}`);
  };

  return Promise.race([
    action(),
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error(`图片处理服务心跳超时 (${timeoutMs}ms)`)),
        timeoutMs,
      ),
    ),
  ]).catch((error: any) => {
    throw new Error(serializeError(error));
  });
}

async function getCachedImageProcessingMeta(force = false) {
  const now = Date.now();
  if (
    !force &&
    imageProcessingMetaCache.catalog &&
    imageProcessingMetaCache.operations.length > 0 &&
    imageProcessingMetaCache.variations.length > 0 &&
    now - imageProcessingMetaCache.lastFetchedAt <
      IMAGE_PROCESSING_META_CACHE_TTL_MS
  ) {
    return {
      catalog: imageProcessingMetaCache.catalog,
      operations: imageProcessingMetaCache.operations,
      variations: imageProcessingMetaCache.variations,
      processorStatus: imageProcessingMetaCache.processorStatus,
    };
  }

  const [catalogRes, operationsRes, variationsRes, processorStatusRes] =
    await Promise.all([
      fetchImageProcessingJson("/api/catalog"),
      fetchImageProcessingJson("/api/operations"),
      fetchImageProcessingJson("/api/variations-config"),
      fetchImageProcessingJson("/api/image-processor-status"),
    ]);

  imageProcessingMetaCache.catalog =
    catalogRes?.catalog && typeof catalogRes.catalog === "object"
      ? catalogRes.catalog
      : catalogRes?.data?.catalog && typeof catalogRes.data.catalog === "object"
        ? catalogRes.data.catalog
        : null;
  imageProcessingMetaCache.operations = Array.isArray(operationsRes?.operations)
    ? operationsRes.operations
    : Array.isArray(operationsRes?.data?.operations)
      ? operationsRes.data.operations
      : [];
  imageProcessingMetaCache.variations = Array.isArray(variationsRes?.variations)
    ? variationsRes.variations
    : Array.isArray(variationsRes?.data?.variations)
      ? variationsRes.data.variations
      : [];
  imageProcessingMetaCache.processorStatus =
    processorStatusRes && typeof processorStatusRes === "object"
      ? processorStatusRes
      : null;
  imageProcessingMetaCache.lastFetchedAt = now;

  return {
    catalog: imageProcessingMetaCache.catalog,
    operations: imageProcessingMetaCache.operations,
    variations: imageProcessingMetaCache.variations,
    processorStatus: imageProcessingMetaCache.processorStatus,
  };
}

function buildImageProcessingActiveTaskList() {
  return Array.from(activeImageProcessingTasks.values()).sort((left, right) =>
    String(left.startedAt || "").localeCompare(String(right.startedAt || "")),
  );
}

async function getImageProcessingRuntime() {
  const checkedAt = new Date().toISOString();
  const startedAt = Date.now();
  const activeTasks = buildImageProcessingActiveTaskList();
  const previousRuntime = clientInfo.services?.["image-processing"];
  const previousDetails =
    previousRuntime?.details && typeof previousRuntime.details === "object"
      ? (previousRuntime.details as Record<string, any>)
      : {};

  try {
    const health = await fetchImageProcessingJson("/api/health", {
      timeoutMs: IMAGE_PROCESSING_HEALTH_TIMEOUT_MS,
    });
    const healthPayload = (health?.data || health || {}) as Record<string, any>;
    const isIdleNotLoaded =
      healthPayload?.loaded === false ||
      (health?.success === false && healthPayload?.status === "idle");

    if (isIdleNotLoaded) {
      return {
        label: "Image Tool 图片处理",
        connected: false,
        available: false,
        status: "disconnected" as const,
        state: "offline" as const,
        busy: false,
        message: "Image Tool 未启动",
        endpoint: IMAGE_PROCESSING_LOCAL_BASE,
        lastCheckedAt: checkedAt,
        lastError: null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "start",
          "stop",
          "createTask",
        ],
        supportedTaskTypes: ["process", "variations"],
        details: {
          catalog:
            previousDetails.catalog &&
            typeof previousDetails.catalog === "object"
              ? previousDetails.catalog
              : imageProcessingMetaCache.catalog,
          operations: Array.isArray(previousDetails.operations)
            ? previousDetails.operations
            : imageProcessingMetaCache.operations,
          variations: Array.isArray(previousDetails.variations)
            ? previousDetails.variations
            : imageProcessingMetaCache.variations,
          processorStatus: null,
          executable: false,
          processStatus: "stopped",
          serviceHealthy: false,
          loaded: false,
          lastHeartbeatAt: checkedAt,
          activeJobsCount: activeTasks.length,
          currentExecutions: activeTasks,
        },
      };
    }

    const processorStatusFromHealth =
      healthPayload?.imageProcessor &&
      typeof healthPayload.imageProcessor === "object"
        ? healthPayload.imageProcessor
        : null;
    const processorInstalled = processorStatusFromHealth?.installed !== false;

    if (health?.success === false || healthPayload?.status !== "healthy") {
      throw new Error(
        String(
          processorStatusFromHealth?.message ||
            healthPayload?.message ||
            "图片处理服务未就绪",
        ),
      );
    }

    let meta = {
      catalog:
        previousDetails.catalog && typeof previousDetails.catalog === "object"
          ? previousDetails.catalog
          : imageProcessingMetaCache.catalog,
      operations: Array.isArray(previousDetails.operations)
        ? previousDetails.operations
        : imageProcessingMetaCache.operations,
      variations: Array.isArray(previousDetails.variations)
        ? previousDetails.variations
        : imageProcessingMetaCache.variations,
      processorStatus:
        previousDetails.processorStatus &&
        typeof previousDetails.processorStatus === "object"
          ? previousDetails.processorStatus
          : imageProcessingMetaCache.processorStatus,
    };

    try {
      meta = await getCachedImageProcessingMeta(
        !previousDetails.catalog ||
          !Array.isArray(previousDetails.operations) ||
          !Array.isArray(previousDetails.variations),
      );
    } catch (metaError) {
      emitter.emit("log", {
        level: "warn",
        message: `[image-processing] meta fallback: ${serializeError(metaError)}`,
      });
    }

    const activeTaskCount = activeTasks.length;
    const currentTask = activeTasks[0] || null;

    const processorStatus =
      processorStatusFromHealth ||
      meta.processorStatus ||
      healthPayload?.imageProcessor ||
      null;
    const runtimeAvailable =
      processorInstalled && processorStatus?.installed !== false;
    const runtimeStatus: "connected" | "error" = processorInstalled
      ? "connected"
      : "error";
    const runtimeState: "idle" | "busy" | "error" = !processorInstalled
      ? "error"
      : activeTaskCount > 0
        ? "busy"
        : "idle";
    const runtimeMessage = !processorInstalled
      ? String(
          processorStatus?.message || "图片处理插件已连接，但当前引擎不可执行",
        )
      : activeTaskCount > 0
        ? `图片处理中，当前执行 ${activeTaskCount} 个任务`
        : String(processorStatus?.message || "图片处理能力可用");

    return {
      label: "Image Tool 图片处理",
      connected: true,
      available: runtimeAvailable,
      status: runtimeStatus,
      state: runtimeState,
      busy: activeTaskCount > 0,
      message: runtimeMessage,
      endpoint: IMAGE_PROCESSING_LOCAL_BASE,
      lastCheckedAt: checkedAt,
      lastError: runtimeAvailable ? null : runtimeMessage,
      currentTaskId: currentTask?.recordId || null,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "start",
        "stop",
        "createTask",
      ],
      supportedTaskTypes: ["process", "variations"],
      details: {
        health: healthPayload,
        catalog: meta.catalog,
        operations: meta.operations,
        variations: meta.variations,
        processorStatus,
        executable: runtimeAvailable,
        processStatus: activeTaskCount > 0 ? "running" : "ready",
        serviceHealthy: runtimeAvailable,
        heartbeatLatencyMs: Date.now() - startedAt,
        lastHeartbeatAt: checkedAt,
        activeJobsCount: activeTaskCount,
        currentExecutions: activeTasks.map((task) => ({
          recordId: task.recordId,
          taskType: task.taskType,
          title: task.title,
          imageUrl: task.imageUrl,
          startedAt: task.startedAt,
          updatedAt: task.updatedAt,
        })),
      },
    };
  } catch (error) {
    const errorMessage = serializeError(error);
    const looksOffline = true;

    return {
      label: "Image Tool 图片处理",
      connected: false,
      available: false,
      status: looksOffline ? ("disconnected" as const) : ("error" as const),
      state: looksOffline ? ("offline" as const) : ("error" as const),
      busy: false,
      message: "图片处理插件未就绪，当前不可执行",
      endpoint: IMAGE_PROCESSING_LOCAL_BASE,
      lastCheckedAt: checkedAt,
      lastError: errorMessage,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "start",
        "stop",
        "createTask",
      ],
      supportedTaskTypes: ["process", "variations"],
      details: {
        catalog:
          previousDetails.catalog && typeof previousDetails.catalog === "object"
            ? previousDetails.catalog
            : imageProcessingMetaCache.catalog,
        operations: Array.isArray(previousDetails.operations)
          ? previousDetails.operations
          : imageProcessingMetaCache.operations,
        variations: Array.isArray(previousDetails.variations)
          ? previousDetails.variations
          : imageProcessingMetaCache.variations,
        processorStatus:
          previousDetails.processorStatus &&
          typeof previousDetails.processorStatus === "object"
            ? previousDetails.processorStatus
            : imageProcessingMetaCache.processorStatus,
        executable: false,
        processStatus: "error",
        serviceHealthy: false,
        lastHeartbeatAt: checkedAt,
        heartbeatError: errorMessage,
        activeJobsCount: activeTasks.length,
        currentExecutions: activeTasks.map((task) => ({
          recordId: task.recordId,
          taskType: task.taskType,
          title: task.title,
          imageUrl: task.imageUrl,
          startedAt: task.startedAt,
          updatedAt: task.updatedAt,
        })),
      },
    };
  }
}

async function reportImageProcessingRecordStatus(
  recordId: string,
  payload: Record<string, any>,
) {
  const token = await getTokenFromClient();
  const response = await fetch(
    `${getRemoteApiBase()}/image-processing-record/${encodeURIComponent(recordId)}/status`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    },
  );

  if (!response.ok) {
    const json = await response.json().catch(() => ({}));
    throw new Error(
      String(json?.message || json?.msg || `状态回传失败: ${response.status}`),
    );
  }

  return response.json().catch(() => null);
}

async function cleanupImageProcessingOutputFile(outputFile?: string | null) {
  const normalizedOutputFile = String(outputFile || "").trim();
  if (!normalizedOutputFile) {
    return;
  }

  try {
    await fetchImageProcessingJson("/api/files/delete", {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        directory: "output",
        filename: normalizedOutputFile,
      }),
      timeoutMs: IMAGE_PROCESSING_HEALTH_TIMEOUT_MS,
    });
  } catch (error) {
    emitter.emit("log", {
      level: "warn",
      message: `[image-processing] cleanup failed: ${serializeError(error)}`,
    });
  }
}

async function uploadImageProcessingResultFileToCos(
  command: ServiceCommandEnvelope,
  options: {
    recordId: string;
    localPath?: string | null;
    outputFile?: string | null;
    name?: string | null;
    description?: string | null;
    serviceUrl?: string | null;
    engine?: Record<string, any> | null;
    extra?: Record<string, any> | null;
  },
) {
  const apiBridge = window.api as any;
  if (!apiBridge?.generateCosKey || !apiBridge?.uploadFileToCos) {
    throw new Error("当前环境未注入 COS 上传能力");
  }

  const localPath = String(options.localPath || "").trim();
  if (!localPath) {
    throw new Error("缺少本地结果文件路径");
  }

  const fileName =
    String(options.outputFile || "").trim() ||
    localPath
      .split(/[/\\\\]/)
      .filter(Boolean)
      .pop() ||
    `image-processing-${Date.now()}.png`;
  const keyResult = await apiBridge.generateCosKey({
    category: "image-processing-record",
    filename: fileName,
    account: String(command.tenant?.account || "").trim() || undefined,
    userId: String(command.tenant?.userId || "").trim() || undefined,
    entityId: options.recordId,
  });
  if (!keyResult?.ok || !keyResult?.key) {
    throw new Error(keyResult?.msg || "生成 COS Key 失败");
  }

  const uploadResult = await apiBridge.uploadFileToCos({
    filePath: localPath,
    key: keyResult.key,
  });
  if (!uploadResult?.ok || !uploadResult?.url) {
    throw new Error(uploadResult?.msg || "COS 上传失败");
  }

  return {
    success: true,
    name: String(options.name || "").trim() || "图片处理结果",
    description: String(options.description || "").trim() || "",
    outputFile: fileName,
    serviceUrl: String(options.serviceUrl || "").trim() || null,
    url: uploadResult.url,
    key: uploadResult.key || keyResult.key || null,
    owned: true,
    engine: options.engine || null,
    extra: options.extra || null,
  };
}

async function uploadRemotionResultFileToCos(
  command: ServiceCommandEnvelope,
  options: {
    recordId: string;
    jobId?: string | null;
    localPath?: string | null;
    serviceUrl?: string | null;
  },
) {
  const apiBridge = window.api as any;
  if (!apiBridge?.generateCosKey || !apiBridge?.uploadFileToCos) {
    throw new Error("当前环境未注入 COS 上传能力");
  }

  const localPath = String(options.localPath || "").trim();
  if (!localPath) {
    throw new Error("缺少本地视频文件路径");
  }

  const fileName =
    localPath
      .split(/[/\\\\]/)
      .filter(Boolean)
      .pop() ||
    `${String(options.jobId || options.recordId || "video-template").trim() || "video-template"}.mp4`;

  const keyResult = await apiBridge.generateCosKey({
    category: "video-template-record",
    filename: fileName,
    account: String(command.tenant?.account || "").trim() || undefined,
    userId: String(command.tenant?.userId || "").trim() || undefined,
    entityId: options.recordId,
  });
  if (!keyResult?.ok || !keyResult?.key) {
    throw new Error(keyResult?.msg || "生成 COS Key 失败");
  }

  const uploadResult = await apiBridge.uploadFileToCos({
    filePath: localPath,
    key: keyResult.key,
  });
  if (!uploadResult?.ok || !uploadResult?.url) {
    throw new Error(uploadResult?.msg || "COS 上传失败");
  }

  return {
    url: String(uploadResult.url || "").trim(),
    key: String(uploadResult.key || keyResult.key || "").trim() || null,
    fileName,
    localPath,
    serviceUrl: String(options.serviceUrl || "").trim() || null,
  };
}

function resolveImageProcessingResultStatus(
  resultFiles: Array<Record<string, any>>,
) {
  const successCount = resultFiles.filter((item) => item?.success).length;
  const total = resultFiles.length;
  if (!total || successCount <= 0) {
    return "failed" as const;
  }
  if (successCount < total) {
    return "partial" as const;
  }
  return "success" as const;
}

function buildImageProcessingFailedMessage(
  resultFiles: Array<Record<string, any>>,
  fallback = "图片处理失败",
) {
  return String(
    resultFiles.find((item) => !item?.success)?.error ||
      resultFiles.find((item) => !item?.success)?.uploadError ||
      fallback,
  );
}

async function archiveImageProcessingExecutionPayload(
  command: ServiceCommandEnvelope,
  recordId: string,
  taskType: "process" | "variations",
  payload: Record<string, any>,
) {
  if (taskType === "variations") {
    const results = Array.isArray(payload?.results) ? payload.results : [];
    const archivedResults: Array<Record<string, any>> = [];

    for (const item of results) {
      try {
        if (!item?.success) {
          archivedResults.push({
            success: false,
            name: item?.name || "未命名预设",
            description: item?.description || "",
            error: item?.error || "裂变执行失败",
            outputFile: item?.outputFile || "",
            serviceUrl: item?.url || null,
            engine: item?.engine || null,
          });
          continue;
        }

        const archived = await uploadImageProcessingResultFileToCos(command, {
          recordId,
          localPath: item?.localPath || null,
          outputFile: item?.outputFile || null,
          name: item?.name || "裂变结果",
          description: item?.description || "",
          serviceUrl: item?.url || null,
          engine: item?.engine || null,
        });
        archivedResults.push(archived);
      } catch (error) {
        archivedResults.push({
          success: false,
          name: item?.name || "未命名预设",
          description: item?.description || "",
          error: serializeError(error),
          outputFile: item?.outputFile || "",
          serviceUrl: item?.url || null,
          engine: item?.engine || null,
        });
      } finally {
        await cleanupImageProcessingOutputFile(item?.outputFile || null);
      }
    }

    return {
      resultFiles: archivedResults,
      processorId: String(payload?.engine?.id || "").trim() || null,
      processorLabel: String(payload?.engine?.label || "").trim() || null,
      responseData: {
        execution: {
          successCount: payload?.successCount ?? null,
          failCount: payload?.failCount ?? null,
        },
      },
    };
  }

  const archived = await uploadImageProcessingResultFileToCos(command, {
    recordId,
    localPath: payload?.localPath || null,
    outputFile: payload?.outputFile || null,
    name: "处理结果",
    description: "链式处理输出",
    serviceUrl: payload?.url || null,
    engine: payload?.engine || null,
    extra: {
      commands: Array.isArray(payload?.commands) ? payload.commands : [],
      durationMs:
        typeof payload?.durationMs === "number" ? payload.durationMs : null,
    },
  });

  await cleanupImageProcessingOutputFile(payload?.outputFile || null);

  return {
    resultFiles: [archived],
    processorId: String(payload?.engine?.id || "").trim() || null,
    processorLabel: String(payload?.engine?.label || "").trim() || null,
    responseData: {
      execution: {
        durationMs:
          typeof payload?.durationMs === "number" ? payload.durationMs : null,
        commands: Array.isArray(payload?.commands) ? payload.commands : [],
      },
    },
  };
}

export async function mirrorSourceImageToCos(
  command: ServiceCommandEnvelope,
  recordId: string,
  downloadedPath?: string | null,
  originalFilename?: string | null,
) {
  if (!downloadedPath) return null;
  const apiBridge = window.api as any;
  if (!apiBridge?.generateCosKey || !apiBridge?.uploadFileToCos) {
    return null;
  }

  try {
    const fileName =
      String(originalFilename || "").trim() ||
      downloadedPath
        .split(/[/\\\\]/)
        .filter(Boolean)
        .pop() ||
      `source_${Date.now()}.jpg`;

    const keyResult = await apiBridge.generateCosKey({
      category: "image-processing-record",
      filename: `source_${fileName}`,
      account: String(command.tenant?.account || "").trim() || undefined,
      userId: String(command.tenant?.userId || "").trim() || undefined,
      entityId: recordId,
    });

    if (!keyResult?.ok || !keyResult?.key) return null;

    const uploadResult = await apiBridge.uploadFileToCos({
      filePath: downloadedPath,
      key: keyResult.key,
    });

    if (!uploadResult?.ok || !uploadResult?.url) return null;

    return {
      sourceImageUrl: uploadResult.url,
      sourceImageOwned: true,
    };
  } catch (error) {
    emitter.emit("log", {
      level: "warn",
      message: `[image-processing] source mirror to COS failed: ${serializeError(error)}`,
    });
    return null;
  }
}

async function executeImageProcessingTask(command: ServiceCommandEnvelope) {
  const recordId = String(command.payload?.recordId || "").trim();
  const taskType =
    String(command.payload?.taskType || "").trim() === "variations"
      ? "variations"
      : "process";
  const imageUrl = String(command.payload?.imageUrl || "").trim();
  const operations = Array.isArray(command.payload?.operations)
    ? command.payload.operations
    : [];
  const processorId = String(command.payload?.processorId || "").trim() || null;

  if (!recordId) {
    throw new Error("缺少 recordId");
  }
  if (!imageUrl) {
    throw new Error("缺少 imageUrl");
  }
  if (taskType === "process" && operations.length <= 0) {
    throw new Error("缺少 operations");
  }

  const now = new Date().toISOString();
  activeImageProcessingTasks.set(recordId, {
    recordId,
    taskType,
    title: String(command.payload?.title || "").trim() || null,
    imageUrl,
    startedAt: now,
    updatedAt: now,
  });
  void syncServiceRuntime("image-processing");

  try {
    await reportImageProcessingRecordStatus(recordId, {
      status: "processing",
      message:
        taskType === "variations"
          ? "客户端正在执行图片裂变"
          : "客户端正在执行图片处理",
      responseData: {
        startedAt: now,
        clientRuntime: {
          clientId: identity.clientId,
          machineCode: identity.machineCode,
          reportedAt: now,
        },
      },
    });

    const executionPayload = await fetchImageProcessingJson(
      taskType === "variations" ? "/api/variations" : "/api/process",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          imageUrl,
          ...(taskType === "process" ? { operations } : {}),
          ...(processorId ? { engine: processorId } : {}),
        }),
        timeoutMs: IMAGE_PROCESSING_TASK_TIMEOUT_MS,
      },
    );

    if (executionPayload?.success === false) {
      throw new Error(
        String(
          executionPayload?.error ||
            executionPayload?.message ||
            "图片处理执行失败",
        ),
      );
    }

    const archivedPayload = await archiveImageProcessingExecutionPayload(
      command,
      recordId,
      taskType,
      executionPayload,
    );
    const finalStatus = resolveImageProcessingResultStatus(
      archivedPayload.resultFiles,
    );
    const finalMessage =
      finalStatus === "success"
        ? taskType === "variations"
          ? "图片裂变完成"
          : "图片处理完成"
        : finalStatus === "partial"
          ? taskType === "variations"
            ? "部分裂变预设执行失败，其余已完成"
            : "部分结果上传失败"
          : buildImageProcessingFailedMessage(archivedPayload.resultFiles);

    await reportImageProcessingRecordStatus(recordId, {
      status: finalStatus,
      message: finalMessage,
      errorMessage:
        finalStatus === "failed"
          ? finalMessage
          : finalStatus === "partial"
            ? finalMessage
            : null,
      processorId: archivedPayload.processorId,
      processorLabel: archivedPayload.processorLabel,
      resultFiles: archivedPayload.resultFiles,
      responseData: {
        ...(archivedPayload.responseData || {}),
        completedAt: new Date().toISOString(),
        source: executionPayload?.source || null,
        originalFilename: executionPayload?.originalFilename || null,
      },
    });

    return {
      success: finalStatus !== "failed",
      message: finalMessage,
      data: {
        recordId,
        status: finalStatus,
        resultFiles: archivedPayload.resultFiles,
      },
    };
  } catch (error) {
    const errorMessage = serializeError(error);
    await reportImageProcessingRecordStatus(recordId, {
      status: "failed",
      message: errorMessage,
      errorMessage,
      responseData: {
        completedAt: new Date().toISOString(),
      },
    }).catch(() => undefined);
    throw error;
  } finally {
    activeImageProcessingTasks.delete(recordId);
    void syncServiceRuntime("image-processing");
  }
}

async function handleServiceCommand(command: ServiceCommandEnvelope) {
  const pluginKey = resolveCommandPluginKey(command);
  const action = resolveCommandAction(command);
  const payload = command.command?.payload ?? command.payload ?? {};
  const normalizedCommand: ServiceCommandEnvelope = {
    ...command,
    pluginKey,
    service: pluginKey,
    action,
    payload,
    target: {
      clientId: command.target?.clientId || command.clientId,
      pluginKey,
    },
    command: {
      name: action,
      payload,
    },
  };
  const legacyServiceKey = getLegacyServiceKey(pluginKey);
  const handler = localServiceHandlers.get(pluginKey);
  logger.info("[ws] received service-command", {
    commandId: normalizedCommand.commandId,
    pluginKey,
    action,
    service: normalizedCommand.service,
  });
  if (pluginKey === "ps-automation" && action === "processPsdSet") {
    psdSetConsoleDebug("service-command.received", {
      commandId: normalizedCommand.commandId || null,
      pluginKey,
      action,
      payload,
      target: normalizedCommand.target,
    });
  }
  const emitServiceCommandResult = (result: ServiceCommandResult) => {
    const emitStartedAt = Date.now();
    let resultBytes = 0;
    try {
      resultBytes = new Blob([JSON.stringify(result)]).size;
    } catch {
      resultBytes = 0;
    }
    logger.info("[ws] service-command result emit start", {
      commandId: result.commandId,
      pluginKey,
      action,
      success: result.success,
      bytes: resultBytes,
    });
    socket?.emit("service-command-result", result);
    logger.info("[ws] service-command result emit done", {
      commandId: result.commandId,
      pluginKey,
      action,
      success: result.success,
      bytes: resultBytes,
      elapsedMs: Date.now() - emitStartedAt,
    });
    emitter.emit("serviceCommandResult", result);
  };

  if (!handler) {
    const result: ServiceCommandResult = {
      commandId: normalizedCommand.commandId,
      service: legacyServiceKey || normalizedCommand.service || "unknown",
      pluginKey,
      action: action || "unknown",
      success: false,
      message: "客户端不支持该服务",
      error: "unsupported_service",
      finishedAt: new Date().toISOString(),
    };
    emitServiceCommandResult(result);
    logger.warn("[ws] service-command unsupported", result);
    return;
  }

  try {
    if (action === "refreshRuntime" || action === "health") {
      const runtime = await syncServiceRuntime(pluginKey);
      const result: ServiceCommandResult = {
        commandId: normalizedCommand.commandId,
        service: legacyServiceKey,
        pluginKey,
        action,
        success: !!runtime,
        message: runtime?.message || `${handler.label} 状态已刷新`,
        data: runtime,
        finishedAt: new Date().toISOString(),
      };
      socket?.emit("service-command-result", result);
      emitter.emit("serviceCommandResult", result);
      logger.info("[ws] service-command runtime refreshed", {
        commandId: result.commandId,
        pluginKey,
        action,
        success: result.success,
        message: result.message,
      });
      return;
    }

    if (!handler.execute) {
      throw new Error("服务未实现该命令");
    }

    const response = await handler.execute(normalizedCommand);
    const errorDetail =
      !response.success &&
      response.data &&
      typeof response.data === "object" &&
      !Array.isArray(response.data) &&
      "errorDetail" in response.data
        ? ((
            response.data as {
              errorDetail?: BrowserAutomationErrorDetail | null;
            }
          ).errorDetail ?? null)
        : null;
    const result: ServiceCommandResult = {
      commandId: normalizedCommand.commandId,
      service: legacyServiceKey,
      pluginKey,
      action,
      success: response.success,
      message: response.message,
      data: response.data,
      error: response.success ? null : response.message || "command_failed",
      errorDetail,
      finishedAt: new Date().toISOString(),
    };
    emitServiceCommandResult(result);
    if (result.success) {
      logger.info("[ws] service-command completed", {
        commandId: result.commandId,
        pluginKey,
        action,
        message: result.message,
      });
    } else {
      logger.error("[ws] service-command failed", {
        commandId: result.commandId,
        pluginKey,
        action,
        message: result.message,
        error: result.error,
        errorDetail: result.errorDetail,
      });
    }
  } catch (error) {
    const result: ServiceCommandResult = {
      commandId: normalizedCommand.commandId,
      service: legacyServiceKey || normalizedCommand.service || "unknown",
      pluginKey,
      action: action || "unknown",
      success: false,
      message: serializeError(error),
      error: serializeError(error),
      finishedAt: new Date().toISOString(),
    };
    socket?.emit("service-command-result", result);
    emitter.emit("serviceCommandResult", result);
    logger.error("[ws] service-command exception", result);
  }
}

function clearHeartbeatInterval() {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
}

function clearHeartbeatTimeout() {
  if (heartbeatTimeout) {
    clearTimeout(heartbeatTimeout);
    heartbeatTimeout = null;
  }
}

function clearUploaderRuntimeSyncInterval() {
  if (uploaderRuntimeSyncInterval) {
    clearInterval(uploaderRuntimeSyncInterval);
    uploaderRuntimeSyncInterval = null;
  }
}

function clearPhotoshopRuntimeSyncInterval() {
  if (photoshopRuntimeSyncInterval) {
    clearInterval(photoshopRuntimeSyncInterval);
    photoshopRuntimeSyncInterval = null;
  }
}

function clearImageProcessingRuntimeSyncInterval() {
  if (imageProcessingRuntimeSyncInterval) {
    clearInterval(imageProcessingRuntimeSyncInterval);
    imageProcessingRuntimeSyncInterval = null;
  }
}

function clearVideoTemplateRuntimeSyncInterval() {
  if (videoTemplateRuntimeSyncInterval) {
    clearInterval(videoTemplateRuntimeSyncInterval);
    videoTemplateRuntimeSyncInterval = null;
  }
}

function clearMcpServerRuntimeSyncInterval() {
  if (mcpServerRuntimeSyncInterval) {
    clearInterval(mcpServerRuntimeSyncInterval);
    mcpServerRuntimeSyncInterval = null;
  }
}

function stopHeartbeat() {
  clearHeartbeatInterval();
  clearHeartbeatTimeout();
  clearUploaderRuntimeSyncInterval();
  clearPhotoshopRuntimeSyncInterval();
  clearImageProcessingRuntimeSyncInterval();
  clearVideoTemplateRuntimeSyncInterval();
  clearMcpServerRuntimeSyncInterval();
  lastPingTimestamp = null;
}

function isPageHidden() {
  return (
    typeof document !== "undefined" && document.visibilityState === "hidden"
  );
}

async function refreshSocketAuth() {
  let token: string | undefined;
  try {
    token = await getTokenFromClient();
    lastAuthToken = token;
  } catch (error) {
    logger.warn("[ws] refresh socket auth failed", {
      message: serializeError(error),
    });
  }
  lastAuthToken = token;
  if (socket) {
    socket.auth = token ? { token } : {};
  }
  return token;
}

function recoverConnection(reason: string) {
  if (intentionalDisconnect) {
    return;
  }
  const now = Date.now();
  if (now - lastRecoveryAt < WS_RECOVERY_DEBOUNCE_MS) {
    return;
  }
  lastRecoveryAt = now;
  logger.warn("[ws] recover connection", {
    reason,
    endpoint: wsState.endpoint,
    clientId: identity.clientId,
  });
  reconnect();
}

async function ensureConnectionFresh(reason: string) {
  if (intentionalDisconnect) {
    return;
  }
  const previousToken = lastAuthToken;
  const token = await refreshSocketAuth();
  if (!token) {
    disconnect();
    return;
  }
  const lastPongAt = wsState.lastPongAt ? Date.parse(wsState.lastPongAt) : 0;
  const stale =
    wsState.status === "connected" &&
    (!lastPongAt || Date.now() - lastPongAt > WS_STALE_RECONNECT_MS);
  const tokenChanged = previousToken !== undefined && previousToken !== token;
  if (!socket || !socket.connected || stale || tokenChanged) {
    recoverConnection(
      tokenChanged
        ? `${reason}:token_changed`
        : stale
          ? `${reason}:stale`
          : reason,
    );
    return;
  }
  emitClientInfo();
  emitPsAutomationStatus();
  void Promise.all(
    Array.from(localServiceHandlers.keys())
      .filter(shouldReportServiceRuntime)
      .map((key) => syncServiceRuntime(key)),
  );
}

function bindConnectionRecoveryListeners() {
  if (recoveryListenersBound || typeof window === "undefined") {
    return;
  }
  recoveryListenersBound = true;

  window.addEventListener("focus", () => {
    void ensureConnectionFresh("window_focus");
  });
  window.addEventListener("online", () => {
    void ensureConnectionFresh("browser_online");
  });
  window.addEventListener("storage", (event) => {
    if (
      !event.key ||
      event.key.includes("yishe.ws") ||
      event.key.includes("token")
    ) {
      void ensureConnectionFresh("storage_changed");
    }
  });

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (!isPageHidden()) {
        void ensureConnectionFresh("visibility_visible");
      } else {
        void ensureConnectionFresh("visibility_hidden");
      }
    });
  }

  const appRuntimeListener = window.api?.onAppRuntimeEvent;
  if (typeof appRuntimeListener === "function") {
    appRuntimeListener((event: any) => {
      const type = String(event?.type || "app-runtime-event");
      if (
        type === "window-hidden" ||
        type === "window-minimized" ||
        type === "system-resume" ||
        type === "screen-unlocked"
      ) {
        void ensureConnectionFresh(type);
      }
    });
  }
}

function startUploaderRuntimeSyncLoop() {
  clearUploaderRuntimeSyncInterval();
  uploaderRuntimeSyncInterval = setInterval(() => {
    if (!socket || !socket.connected) return;
    void syncServiceRuntime("uploader");
  }, UPLOADER_RUNTIME_SYNC_INTERVAL);
}

function startPhotoshopRuntimeSyncLoop() {
  clearPhotoshopRuntimeSyncInterval();
  photoshopRuntimeSyncInterval = setInterval(() => {
    if (!socket || !socket.connected) return;
    void syncServiceRuntime("photoshop");
  }, PHOTOSHOP_RUNTIME_SYNC_INTERVAL);
}

function startImageProcessingRuntimeSyncLoop() {
  clearImageProcessingRuntimeSyncInterval();
  imageProcessingRuntimeSyncInterval = setInterval(() => {
    if (!socket || !socket.connected) return;
    void syncServiceRuntime("image-processing");
  }, IMAGE_PROCESSING_RUNTIME_SYNC_INTERVAL);
}

function startVideoTemplateRuntimeSyncLoop() {
  clearVideoTemplateRuntimeSyncInterval();
  videoTemplateRuntimeSyncInterval = setInterval(() => {
    if (!socket || !socket.connected) return;
    void syncServiceRuntime("video-template");
  }, VIDEO_TEMPLATE_RUNTIME_SYNC_INTERVAL);
}

function scheduleHeartbeatTimeout() {
  clearHeartbeatTimeout();
  heartbeatTimeout = setTimeout(
    () => {
      const isHidden =
        typeof document !== "undefined" &&
        document.visibilityState !== "visible";

      emitter.emit("log", {
        level: "warn",
        message: isHidden
          ? "[ws] heartbeat timeout while hidden"
          : "[ws] heartbeat timeout",
      });

      if (isHidden) {
        void ensureConnectionFresh("heartbeat_timeout_hidden");
        return;
      }

      if (!socket || !socket.connected) {
        updateState({
          status: "error",
          lastError: "Heartbeat timeout",
        });
        recoverConnection("heartbeat_timeout_disconnected");
        return;
      }

      updateState({
        lastError: "Heartbeat timeout",
      });
      recoverConnection("heartbeat_timeout_no_pong");
    },
    isPageHidden() ? HIDDEN_HEARTBEAT_TIMEOUT : HEARTBEAT_TIMEOUT,
  );
}

function emitHeartbeat() {
  if (!socket || !socket.connected) return;
  lastPingTimestamp = Date.now();
  updateState({
    lastPingAt: new Date(lastPingTimestamp).toISOString(),
  });
  socket.emit("ping");
  scheduleHeartbeatTimeout();
}

function startHeartbeatLoop() {
  clearHeartbeatInterval();
  clearHeartbeatTimeout();
  lastPingTimestamp = null;
  heartbeatInterval = setInterval(emitHeartbeat, HEARTBEAT_INTERVAL);
  emitHeartbeat();
}

function cleanupSocket() {
  if (socket) {
    socket.removeAllListeners();
    socket.io.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
  lastClientInfoFingerprint = "";
  lastClientInfoEmittedAt = 0;
  transientWsToastCache.clear();
  lastServiceRuntimeEmitCache.clear();
  stopHeartbeat();
  stopWorkerHeartbeat();
  // 断开连接时停止轮询和配置同步
  stopPsdSetPolling();
  stopPsConfigSync();
}

function buildQuery() {
  return {
    clientSource: CLIENT_SOURCE,
    clientId: identity.clientId,
    machineCode: identity.machineCode,
    ...(identity.deviceKey ? { deviceKey: identity.deviceKey } : {}),
  };
}

let workerHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

async function registerAsWorker(targetSocket: Socket) {
  try {
    const nativeApi = getNativeApi();
    const appVersion = (await nativeApi?.getAppVersion?.()) || "1.0.0";
    const workerId = identity.machineCode
      ? `electron_${identity.machineCode}`
      : `electron_${identity.clientId || "client"}`;
    const workerName = `Electron-${identity.machineCode?.slice(0, 8) || "Desktop"}`;

    let capabilities = [
      "client.system.info",
      "client.screen.capture",
      "client.filesystem.read",
      "client.filesystem.write",
      "system.info",
      "screen.capture_screen",
    ];

    if (nativeApi?.listWorkerCapabilities) {
      try {
        const caps = await nativeApi.listWorkerCapabilities();
        if (Array.isArray(caps) && caps.length > 0) {
          capabilities = Array.from(new Set([...capabilities, ...caps]));
        }
      } catch (err) {
        console.warn("[Worker] listWorkerCapabilities 异常:", err);
      }
    }

    targetSocket.emit("worker:register", {
      workerId,
      workerName,
      workerType: "electron",
      capabilities,
      platform: typeof window !== "undefined" ? window.navigator.platform : "darwin",
      appVersion,
      metadata: {
        machineCode: identity.machineCode,
        clientId: identity.clientId,
      },
    });

    console.log(`[Worker] 已发送 worker:register: workerId=${workerId}, caps=${capabilities.length}`);

    // 启动 Worker 心跳循环 (每 20 秒)
    if (workerHeartbeatTimer) clearInterval(workerHeartbeatTimer);
    workerHeartbeatTimer = setInterval(() => {
      if (targetSocket.connected) {
        targetSocket.emit("worker:heartbeat", {
          workerId,
          status: "online",
          capabilities,
        });
      }
    }, 20_000);
  } catch (e) {
    console.error("[Worker] 注册 Worker 异常:", e);
  }
}

function stopWorkerHeartbeat() {
  if (workerHeartbeatTimer) {
    clearInterval(workerHeartbeatTimer);
    workerHeartbeatTimer = null;
  }
}

function bindSocketEvents(currentSocket: Socket) {
  currentSocket.on("connect", () => {
    photoshopRuntimeProbeFailureCount = 0;
    void refreshSocketAuth();
    emitter.emit("log", { level: "info", message: "[ws] connected" });
    logger.info("[ws] connected", {
      endpoint: wsState.endpoint,
      clientId: identity.clientId,
      machineCode: identity.machineCode,
    });
    updateState({
      status: "connected",
      connectedAt: new Date().toISOString(),
      lastError: null,
      retryCount: 0,
    });
    emitClientInfo();
    emitPsAutomationStatus();
    void Promise.all(
      Array.from(localServiceHandlers.keys())
        .filter(shouldReportServiceRuntime)
        .map((key) => syncServiceRuntime(key)),
    );
    startUploaderRuntimeSyncLoop();
    startPhotoshopRuntimeSyncLoop();
    startImageProcessingRuntimeSyncLoop();
    startVideoTemplateRuntimeSyncLoop();
    startHeartbeatLoop();
    // 连接成功后启动配置定时同步
    startPsConfigSync();
    // 同步客户端 Agent 配置
    startClientAgentConfigSync();
    // WebSocket 重连后重新拉取平台任务自动执行配置，避免断连期间遗漏事件
    void syncPlatformAutoDispatchConfig();
    // 注册成为 Agent Run Worker 节点并启动心跳
    void registerAsWorker(currentSocket);
  });

  currentSocket.on("disconnect", (reason) => {
    emitter.emit("log", {
      level: "warn",
      message: `[ws] disconnected: ${reason}`,
    });
    logger.warn("[ws] disconnected", {
      reason,
      endpoint: wsState.endpoint,
      intentionalDisconnect,
      clientId: identity.clientId,
    });
    if (!intentionalDisconnect) {
      emitTransientWsToast(`disconnect:${reason || "unknown"}`, {
        color: "warning",
        icon: "mdi-plug",
        message: `通道断开：${reason || "未知原因"}`,
      });
    }
    stopHeartbeat();
    stopWorkerHeartbeat();
    updateState({
      status: intentionalDisconnect ? "disconnected" : "error",
      lastError: reason || null,
      connectedAt: null,
    });
  });

  currentSocket.on("pong", () => {
    clearHeartbeatTimeout();
    const now = Date.now();
    updateState({
      status: "connected",
      lastPongAt: new Date(now).toISOString(),
      lastLatencyMs: lastPingTimestamp ? now - lastPingTimestamp : null,
      lastError: null,
    });
    lastPingTimestamp = null;
  });

  currentSocket.on("connect_error", (error) => {
    const message = serializeError(error);
    emitter.emit("log", {
      level: "error",
      message: `[ws] connect_error: ${message}`,
    });
    logger.error("[ws] connect_error", {
      endpoint: wsState.endpoint,
      message,
      clientId: identity.clientId,
    });
    emitTransientWsToast(`connect_error:${message}`, {
      color: "error",
      icon: "mdi-alert-circle-outline",
      message: "服务连接错误",
    });
    updateState({
      status: "error",
      lastError: message,
    });
  });

  currentSocket.on("auth-error", (data: any) => {
    const message =
      data?.message || data?.reason || "登录状态已失效，请重新登录";
    emitter.emit("log", {
      level: "error",
      message: `[ws] auth-error: ${message}`,
    });
    logger.error("[ws] auth-error", {
      message,
      clientId: identity.clientId,
    });
    updateState({
      status: "error",
      lastError: message,
    });
    // 容错：网络不佳时 auth-error 可能是暂时的，连续 3 次才登出
    if (typeof window !== "undefined") {
      (window as any).__wsAuthErrorCount = ((window as any).__wsAuthErrorCount || 0) + 1;
      const count = (window as any).__wsAuthErrorCount;
      if (count >= 3) {
        logger.error("[ws] 连续 3 次 auth-error，清除登录态", { count });
        void logoutToken().catch(() => undefined);
        window.dispatchEvent(new CustomEvent("auth:logout"));
        disconnect();
      } else {
        logger.warn(`[ws] auth-error 第 ${count}/3 次，暂不登出，稍后重连`, { message });
        // 5 秒后重连（不登出）
        setTimeout(() => {
          if (typeof window !== "undefined") {
            (window as any).__wsAuthErrorCount = 0;
          }
          try {
            disconnect();
            reconnect();
          } catch (e) {
            logger.warn("[ws] auth-error 后重连失败", e);
          }
        }, 5000);
      }
    } else {
      void logoutToken().catch(() => undefined);
      disconnect();
    }
  });

  currentSocket.on("error", (error) => {
    emitter.emit("log", {
      level: "error",
      message: `[ws] error: ${serializeError(error)}`,
    });
    logger.error("[ws] socket error", {
      endpoint: wsState.endpoint,
      message: serializeError(error),
      clientId: identity.clientId,
    });
    updateState({
      status: "error",
      lastError: serializeError(error),
    });
  });

  currentSocket.io.on("reconnect_attempt", (attempt) => {
    void refreshSocketAuth();
    emitter.emit("log", {
      level: "info",
      message: `[ws] reconnect attempt #${attempt}`,
    });
    logger.info("[ws] reconnect attempt", {
      attempt,
      endpoint: wsState.endpoint,
      clientId: identity.clientId,
    });
    updateState({
      status: "reconnecting",
      retryCount: attempt,
    });
  });

  currentSocket.io.on("reconnect_failed", () => {
    emitter.emit("log", { level: "error", message: "[ws] reconnect failed" });
    logger.error("[ws] reconnect failed", {
      endpoint: wsState.endpoint,
      clientId: identity.clientId,
    });
    emitTransientWsToast("reconnect_failed", {
      color: "error",
      icon: "mdi-alert-circle-outline",
      message: "实时通道重连失败",
    });
    updateState({
      status: "error",
      lastError: "Reconnect failed",
    });
  });

  currentSocket.io.on("reconnect_error", (error) => {
    emitter.emit("log", {
      level: "error",
      message: `[ws] reconnect_error: ${serializeError(error)}`,
    });
    logger.error("[ws] reconnect_error", {
      endpoint: wsState.endpoint,
      message: serializeError(error),
      clientId: identity.clientId,
    });
    updateState({
      status: "error",
      lastError: serializeError(error),
    });
  });

  currentSocket.on("service-command", (command: ServiceCommandEnvelope) => {
    if (resolveCommandPluginKey(command) === "ps-automation") {
      psdSetConsoleDebug("socket.service-command.received", {
        commandId: command.commandId || null,
        action: resolveCommandAction(command),
        pluginKey: resolveCommandPluginKey(command),
        payload: command.command?.payload ?? command.payload ?? {},
      });
    }
    void handleServiceCommand(command);
  });

  currentSocket.on(
    "ps-automation-toggle",
    (payload: {
      enabled?: boolean;
      autoDispatchEnabled?: boolean;
      operator?: { id?: string | number; account?: string };
    }) => {
      const requestedAutoDispatchEnabled =
        typeof payload?.autoDispatchEnabled === "boolean"
          ? payload.autoDispatchEnabled
          : null;
      const enabled =
        typeof payload?.enabled === "boolean"
          ? payload.enabled
          : psAutomationControlState.enabled;
      const previousAutoDispatchEnabled =
        psAutomationControlState.autoDispatchEnabled;
      psAutomationControlState.enabled = enabled ?? null;
      psdSetConsoleDebug("toggle.received", {
        payload,
        enabled,
        requestedAutoDispatchEnabled,
        previousAutoDispatchEnabled,
      });

      if (requestedAutoDispatchEnabled === false) {
        psAutomationControlState.autoDispatchEnabled = false;
        autoPsdBatchState.autoDispatchEnabled = false;
        persistPsAutomationAutoDispatchEnabled(false);
        stopPsdSetPolling();
        psdSetConsoleDebug("toggle.auto-dispatch.disabled", {
          payload,
        });
      } else if (requestedAutoDispatchEnabled === true) {
        psdSetConsoleDebug("toggle.auto-dispatch.enabled", {
          payload,
        });
        void fetchPsAutomationDispatchConfig();
      }

      emitter.emit("log", {
        level: "info",
        message: `[ws] received ps-automation-toggle: enabled=${enabled} autoDispatch=${requestedAutoDispatchEnabled}`,
      });

      // 当服务被禁用时，清除制作状态（避免显示"制作中"但实际未制作）
      if (enabled === false && isProductionInProgress) {
        psdSetConsoleDebug("toggle.force-clear-production-state", {
          payload,
          currentProductionTaskId,
          currentProductionPsdSetId,
          currentProductionDispatchToken,
          currentProductionProfileId,
        });
        isProductionInProgress = false;
        currentProductionTaskId = null;
        currentProductionPsdSetId = null;
        currentProductionDispatchToken = null;
        currentProductionProfileId = null;
        emitPsAutomationStatus({
          running: false,
          progress: null,
          queueCount: 0,
          currentPsSetId: null,
          currentPsSetName: null,
          profileId: null,
          dispatchToken: null,
          currentStep: "服务已关闭",
          lastError: null,
        });
        clearPhotoshopProductionBusyState("服务已关闭");
      }

      emitter.emit("psAutomationToggle", {
        enabled,
        autoDispatchEnabled:
          requestedAutoDispatchEnabled ??
          psAutomationControlState.autoDispatchEnabled,
        operator: payload?.operator,
      });
      if (requestedAutoDispatchEnabled !== true) {
        emitPsAutomationStatus();
      }
    },
  );

  // 监听来自管理后台的消息
  currentSocket.on("admin-message", async (data: any) => {
    emitter.emit("log", {
      level: "info",
      message: `[ws] received admin-message: ${JSON.stringify(data)}`,
    });
    emitter.emit("adminMessage", {
      data,
      timestamp: new Date().toISOString(),
    });

    // 默认显示 toast 通知
    const messageText =
      typeof data === "string"
        ? data
        : data?.message || data?.text || "收到管理消息";
    emitter.emit("toast", {
      color: "info",
      icon: "mdi-message-text-outline",
      message: messageText,
    });
  });

  // 监听测试消息并响应
  currentSocket.on("test-message", (data: any) => {
    emitter.emit("log", {
      level: "info",
      message: `[ws] received test-message: ${JSON.stringify(data)}`,
    });
    // 发送响应确认收到
    currentSocket.emit("test-message-ack", {
      received: true,
      timestamp: new Date().toISOString(),
      originalData: data,
    });
  });

  // ── Agent Run Worker 协议 ───────────────────────────────────

  currentSocket.on("worker:registered", (data: any) => {
    console.log("[Worker] 注册成功回执:", data);
    emitter.emit("log", {
      level: "info",
      message: `[ws] worker registered successfully: ${data?.workerId}`,
    });
  });

  currentSocket.on("worker:heartbeat-ack", () => {
    // 心跳成功回执
  });

  // 服务端配置变更推送：省去 30s 常驻轮询，改由这里即时同步。
  // 三个消费方分别对应 browserAutomation / psAutomation / aiSetting。
  currentSocket.on("user-setting-changed", (payload: any) => {
    const scope = payload?.scope;
    emitter.emit("log", {
      level: "info",
      message: `[ws] 收到配置变更推送 scope=${scope || "all"}，立即同步`,
    });
    if (scope !== "aiSetting") {
      void fetchPsAutomationDispatchConfig();
      void syncPlatformAutoDispatchConfig();
    }
    if (scope !== "setting") {
      void fetchClientAgentConfig();
    }
  });

  // 图片裁剪审核：服务端创建批次后按 userId 推送，通知主进程执行引擎立即拉取
  currentSocket.on("crop-task:available", (payload: any) => {
    emitter.emit("log", {
      level: "info",
      message: `[ws] 收到裁剪任务推送 count=${payload?.count || 0}，通知执行引擎拉取`,
    });
    try {
      const api = (window as any).api;
      if (api && typeof api.triggerCropTaskPoll === "function") {
        void api.triggerCropTaskPoll();
      }
    } catch {
      /* 渲染层环境不可用时忽略，主进程有 60s 兜底轮询 */
    }
  });

  // 定时采集调度配置推送：服务端 WS 推全量 schedules，转发给主进程更新本地 CronScheduler
  currentSocket.on("cron-collect:schedules", (payload: any) => {
    const schedules = payload?.schedules || [];
    emitter.emit("log", {
      level: "info",
      message: `[ws] 收到定时采集调度推送 count=${schedules.length}`,
    });
    try {
      const api = (window as any).api;
      if (api && typeof api.updateCronSchedules === "function") {
        void api.updateCronSchedules(schedules);
      }
    } catch {
      /* 渲染层环境不可用时忽略 */
    }
  });

  currentSocket.on("worker:task", async (task: any) => {
    const taskId = task?.taskId;
    const capabilityId = task?.capabilityId || "";
    console.log(`[Worker] 收到来自服务端的执行任务: taskId=${taskId} capability=${capabilityId}`, task);
    emitter.emit("log", {
      level: "info",
      message: `[ws] worker task received: ${taskId} (${capabilityId})`,
    });

    const startTime = Date.now();
    const nativeApi = getNativeApi();
    const electronApi = typeof window !== "undefined" ? (window as any).electron : undefined;

    const mergedArgs = { ...(task?.inputs || {}), ...(task?.params || {}) };
    if (mergedArgs.encoding && typeof mergedArgs.encoding === "string") {
      mergedArgs.encoding = mergedArgs.encoding.replace("-", "").toLowerCase();
    }

    try {
      let result: any = null;

      // 路径 1: 如果已注入 executeWorkerTask
      if (typeof nativeApi?.executeWorkerTask === "function") {
        try {
          result = await nativeApi.executeWorkerTask(task);
        } catch (e: any) {
          console.warn("[Worker] executeWorkerTask 尝试失败，尝试 fallback:", e);
        }
      }

      // 路径 2: 如果存在 electron.ipcRenderer.invoke
      if (!result && typeof electronApi?.ipcRenderer?.invoke === "function") {
        try {
          result = await electronApi.ipcRenderer.invoke("worker:execute-task", task);
        } catch (e: any) {
          console.warn("[Worker] ipcRenderer invoke worker:execute-task 尝试失败:", e);
        }
      }

      // 路径 3: 映射到本地已有的 CapabilityRegistry (通过 executeCapability)
      if (!result && typeof nativeApi?.executeCapability === "function") {
        const CAPABILITY_MAPPINGS: Record<string, { namespace: string; name: string }> = {
          "client.system.info": { namespace: "system", name: "info" },
          "system.info": { namespace: "system", name: "info" },
          "client.system.screen": { namespace: "system", name: "screen_info" },
          "system.screen": { namespace: "system", name: "screen_info" },
          "client.screen.capture": { namespace: "screen", name: "capture_screen" },
          "screen.capture": { namespace: "screen", name: "capture_screen" },
          "screen.capture_screen": { namespace: "screen", name: "capture_screen" },
          "client.filesystem.read": { namespace: "filesystem", name: "file_read" },
          "filesystem.read": { namespace: "filesystem", name: "file_read" },
          "filesystem.file_read": { namespace: "filesystem", name: "file_read" },
          "client.filesystem.write": { namespace: "filesystem", name: "file_write" },
          "filesystem.write": { namespace: "filesystem", name: "file_write" },
          "filesystem.file_write": { namespace: "filesystem", name: "file_write" },
        };

        let target = CAPABILITY_MAPPINGS[capabilityId];
        if (!target) {
          const stripped = capabilityId.replace(/^client\./, "");
          const dotIdx = stripped.indexOf(".");
          if (dotIdx !== -1) {
            target = {
              namespace: stripped.substring(0, dotIdx),
              name: stripped.substring(dotIdx + 1),
            };
          }
        }

        if (target) {
          try {
            console.log(`[Worker] 调用本地 Capability: ${target.namespace}.${target.name}`, mergedArgs);
            const capRes = await nativeApi.executeCapability(target.namespace, target.name, mergedArgs);
            console.log(`[Worker] 本地 Capability 执行返回:`, capRes);
            if (capRes && (capRes.success !== false && capRes.ok !== false)) {
              result = {
                success: true,
                output: capRes.data ?? capRes.output ?? capRes,
                logs: [`[Worker] 本地能力 ${target.namespace}.${target.name} 执行成功`],
              };
            } else {
              result = {
                success: false,
                error: capRes?.error || capRes?.message || "Capability 执行失败",
                logs: [`[Worker] 本地能力执行报错: ${capRes?.error || capRes?.message}`],
              };
            }
          } catch (e: any) {
            console.warn("[Worker] executeCapability 异常:", e);
          }
        }
      }

      // 路径 4: 回退到 MCP 工具
      if (!result && typeof nativeApi?.callMcpTool === "function") {
        try {
          const toolName = capabilityId.replace(/^client\./, "");
          const mcpRes = await nativeApi.callMcpTool(toolName, mergedArgs, {
            runId: task?.runId,
          });
          if (mcpRes?.isError) {
            const errText = mcpRes.content?.map((c: any) => c.text).join("; ") || "MCP 执行失败";
            result = { success: false, error: errText };
          } else {
            let parsedData: any = {};
            try {
              const textContent = mcpRes.content?.find((c: any) => c.type === "text")?.text;
              parsedData = textContent ? JSON.parse(textContent) : mcpRes;
            } catch {
              parsedData = mcpRes;
            }
            result = {
              success: true,
              output: parsedData,
              logs: [`[Worker] MCP 工具 ${toolName} 执行成功`],
            };
          }
        } catch (e: any) {
          console.warn("[Worker] MCP 工具调用异常:", e);
        }
      }

      if (!result) {
        console.error(`[Worker] 未能找到任何执行器来处理能力: ${capabilityId}`);
        currentSocket.emit("worker:result", {
          taskId,
          success: false,
          error: `客户端未找到可用的执行通道来执行能力: ${capabilityId}`,
          errorCode: "NO_EXECUTOR",
          logs: [`[Worker] 客户端缺少 capability=${capabilityId} 的可用执行器`],
        });
        return;
      }

      const durationMs = Date.now() - startTime;
      console.log(`[Worker] 任务 ${taskId} 执行完毕: success=${result.success} (${durationMs}ms)`, result);

      currentSocket.emit("worker:result", {
        taskId,
        success: !!result.success,
        output: result.output ?? result.data ?? {},
        error: result.error,
        errorCode: result.success ? undefined : (result.errorCode || "WORKER_FAILED"),
        logs: result.logs || [`[Worker] 任务执行完成 (耗时 ${durationMs}ms)`],
      });
    } catch (err: any) {
      console.error(`[Worker] 任务 ${taskId} 异常:`, err);
      currentSocket.emit("worker:result", {
        taskId,
        success: false,
        error: err?.message || String(err),
        errorCode: "WORKER_EXCEPTION",
        logs: [`[Worker 异常] ${err?.message || err}`],
      });
    }
  });

  // MCP 工具调用：服务端请求客户端执行本地 MCP 工具
  currentSocket.on(
    "mcp-call",
    async (data: {
      requestId: string;
      payload: {
        toolName: string;
        toolArgs?: Record<string, any>;
        context?: { sessionId?: string; runId?: string };
      };
    }) => {
      const { requestId, payload } = data || {};
      const toolName = payload?.toolName || "";
      const toolArgs = payload?.toolArgs || {};
      const context = payload?.context;
      console.log(`[WS] 收到服务端 mcp-call 请求: requestId=${requestId} tool=${toolName}`, toolArgs);
      // 先回执，再执行耗时工具；服务端可据此区分“消息未到客户端”和“工具正在执行”。
      if (requestId) {
        socket?.emit("mcp-ack", { requestId, toolName });
      }
      // 这是客户端真正收到工具消息的落盘日志，不依赖 DevTools 控制台，便于排查“服务端已发但客户端无反应”。
      void getNativeApi()?.writeClientLog?.({
        level: "INFO",
        module: "mcp-client",
        message: "客户端收到 MCP 工具调用",
        context: {
          requestId,
          toolName,
          toolArgKeys: Object.keys(toolArgs || {}),
          context,
        },
      });
      emitter.emit("log", {
        level: "info",
        message: `[ws] received mcp-call: requestId=${requestId} tool=${toolName}`,
      });
      if (toolName.startsWith("svgrepo_")) {
        emitTransientWsToast(`mcp-start:${requestId}`, {
          color: "info",
          icon: "mdi-vector-square",
          message: "SVGRepo 采集任务已开始，正在启动浏览器环境…",
        });
      }
      if (toolName.startsWith("googleArt_")) {
        emitTransientWsToast(`mcp-start:${requestId}`, {
          color: "info",
          icon: "mdi-palette-outline",
          message:
            toolName === "googleArt_collect"
              ? "Google Arts 正在拼接高清作品并入库…"
              : "Google Arts 采集任务已开始，正在查询作品与分辨率…",
        });
      }
      const reportMcpFailure = (failure: unknown) => {
        const result = failure as any;
        const errorText =
          result?.content?.find?.((item: any) => item?.type === "text")?.text ||
          serializeError(failure);
        const message = String(errorText || "客户端工具执行失败").replace(/\s+/g, " ").slice(0, 240);
        console.error(`[WS] MCP 工具执行失败: tool=${toolName} requestId=${requestId}`, message);
        emitter.emit("log", {
          level: "error",
          message: `[ws] mcp-call failed: requestId=${requestId} tool=${toolName}: ${message}`,
        });
        emitTransientWsToast(`mcp-failure:${toolName}:${message}`, {
          color: "error",
          icon: "mdi-alert-circle-outline",
          message: `${toolName} 执行失败：${message}`,
        });
      };

      // 热搜类工具：立即返回"采集中"，后台异步执行，完成后推送结果
      if (toolName.startsWith("hotsearch_")) {
        socket?.emit("mcp-result", {
          requestId,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  success: true,
                  message: "热搜采集中，请稍候...",
                  async: true,
                }),
              },
            ],
          },
        });
        // 后台异步执行
        (async () => {
          try {
            const nativeApi = getNativeApi() as any;
            const result = await nativeApi.callMcpTool(toolName, toolArgs, context);
            void nativeApi.writeClientLog?.({
              level: result?.isError ? "ERROR" : "INFO",
              module: "mcp-client",
              message: result?.isError ? "MCP 异步工具执行返回错误" : "MCP 异步工具执行完成",
              context: { requestId, toolName, isError: !!result?.isError },
            });
            if (result?.isError) reportMcpFailure(result);
            socket?.emit("mcp-async-result", {
              requestId,
              toolName,
              result,
            });
          } catch (error) {
            reportMcpFailure(error);
            socket?.emit("mcp-async-result", {
              requestId,
              toolName,
              result: {
                content: [{ type: "text", text: serializeError(error) }],
                isError: true,
              },
            });
          }
        })();
        return;
      }

      try {
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.callMcpTool) {
          throw new Error("当前环境未注入 MCP 工具执行能力");
        }
        const result = await nativeApi.callMcpTool(toolName, toolArgs, context);
        void nativeApi.writeClientLog?.({
          level: result?.isError ? "ERROR" : "INFO",
          module: "mcp-client",
          message: result?.isError ? "MCP 工具执行返回错误" : "MCP 工具执行完成",
          context: { requestId, toolName, isError: !!result?.isError },
        });
        if (result?.isError) reportMcpFailure(result);
        socket?.emit("mcp-result", {
          requestId,
          result,
        });
      } catch (error) {
        reportMcpFailure(error);
        socket?.emit("mcp-result", {
          requestId,
          result: {
            content: [{ type: "text", text: serializeError(error) }],
            isError: true,
          },
        });
      }
    },
  );

  // MCP 工具列表：服务端请求客户端返回可用的 MCP 工具列表
  currentSocket.on("mcp-list-tools", async (data: { requestId: string }) => {
    const requestId = data?.requestId || "";
    emitter.emit("log", {
      level: "info",
      message: `[ws] received mcp-list-tools: requestId=${requestId}`,
    });
    try {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.listMcpTools) {
        throw new Error("当前环境未注入 MCP 工具列表能力");
      }
      const tools = await nativeApi.listMcpTools();
      socket?.emit("mcp-result", {
        requestId,
        result: { tools },
      });
    } catch (error) {
      socket?.emit("mcp-result", {
        requestId,
        result: {
          tools: [],
          error: serializeError(error),
        },
      });
    }
  });

  currentSocket.on(
    "browser-automation-auto-dispatch",
    (payload: {
      clientId?: string;
      machineCode?: string | null;
      autoDispatchEnabled?: boolean;
    }) => {
      const targetClientId = String(payload?.clientId || "").trim();
      const targetMachineCode = String(payload?.machineCode || "").trim();
      if (
        (targetClientId && targetClientId !== identity.clientId) ||
        (targetMachineCode && targetMachineCode !== identity.machineCode)
      ) {
        emitter.emit("log", {
          level: "info",
          message: `[ws] ignored browser-automation-auto-dispatch for another client: clientId=${targetClientId || "-"} machineCode=${targetMachineCode || "-"}`,
        });
        return;
      }
      const enabled = payload?.autoDispatchEnabled === true;
      emitter.emit("log", {
        level: "info",
        message: `[ws] received browser-automation-auto-dispatch: ${enabled ? "enabled" : "disabled"}`,
      });
      if (enabled) {
        void syncPlatformAutoDispatchConfig();
      } else {
        platformTaskAutoState.enabled = false;
        stopPlatformTaskPolling();
        platformTaskAutoState.running = false;
      }
    },
  );

  // Agent Run Engine 事件
  currentSocket.on(
    "agent-run.event",
    (data: { type: string; runId: string; timestamp: number; data?: Record<string, any> }) => {
      emitter.emit("agent-run-event", data);
    },
  );
}

function serializeError(error: unknown) {
  return normalizeErrorMessage(error, "未知错误");
}

/**
 * 判断路径是否为 Windows 风格路径（盘符路径或 UNC 路径）
 */
function isWindowsStylePath(path: string): boolean {
  return path.startsWith("\\\\") || /^[A-Za-z]:(?:[\\/]|$)/.test(path);
}

/**
 * 规范化本地路径，去除首尾空格/引号并按路径风格/平台统一分隔符
 * - Windows 路径（UNC 或盘符路径）：统一为 `\`
 * - POSIX 路径（macOS / Linux 以 `/` 开头）：统一为 `/`
 */
function normalizeWindowsPath(input: string) {
  if (!input) return input;
  let path = input.trim();
  // 去掉首尾引号
  path = path.replace(/^["']|["']$/g, "");

  // UNC 前缀保留
  if (path.startsWith("\\\\")) {
    const rest = path.slice(2).replace(/[\\/]+/g, "\\");
    return "\\\\" + rest;
  }

  // Windows 盘符路径
  if (/^[A-Za-z]:[\\/]/.test(path)) {
    path = path.replace(/[\\/]+/g, "\\");
    path = path.replace(
      /^([A-Za-z]):[\\/]+/,
      (_, drive) => `${drive.toUpperCase()}:\\`,
    );
    return path;
  }

  // POSIX 绝对路径（macOS / Linux）
  if (path.startsWith("/")) {
    return path.replace(/[\\/]+/g, "/");
  }

  // 相对路径按当前运行平台处理
  const isWinPlatform =
    typeof navigator !== "undefined" && /win/i.test(navigator.platform || "");
  return path.replace(/[\\/]+/g, isWinPlatform ? "\\" : "/");
}

function buildPsdTestExportDir(workspaceDir: string) {
  const normalizedWorkspaceDir = normalizeWindowsPath(
    workspaceDir || "",
  ).replace(/[\\/]+$/, "");
  if (!normalizedWorkspaceDir) return "";
  const separator = isWindowsStylePath(normalizedWorkspaceDir) ? "\\" : "/";
  return `${normalizedWorkspaceDir}${separator}psd-test`;
}

function buildLocalPublishExportDir(workspaceDir: string) {
  const normalizedWorkspaceDir = normalizeWindowsPath(
    workspaceDir || "",
  ).replace(/[\\/]+$/, "");
  if (!normalizedWorkspaceDir) return "";
  const separator = isWindowsStylePath(normalizedWorkspaceDir) ? "\\" : "/";
  return `${normalizedWorkspaceDir}${separator}publish-local`;
}

// 图片存储方式由管理端写入套图 meta，客户端只按该任务配置执行，默认沿用 COS。
function resolvePsdSetImageStorageMode(meta: unknown): "cos" | "local" {
  let parsed = meta;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return "cos";
    }
  }
  if (!parsed || typeof parsed !== "object") {
    return "cos";
  }
  return (parsed as { imageStorageMode?: unknown }).imageStorageMode === "local"
    ? "local"
    : "cos";
}

function writePsdSetFileLog(
  level: "info" | "warn" | "error",
  message: string,
  context?: Record<string, any>,
) {
  logger[level](`[psd-set] ${message}`, {
    module: "psd-set-production",
    ...context,
  });
}

function normalizePsdSetDebugValue(
  value: any,
  depth = 0,
  seen = new WeakSet<object>(),
): any {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length > 1200
      ? `${value.slice(0, 1200)}...(truncated)`
      : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  if (typeof value === "function")
    return `[Function ${value.name || "anonymous"}]`;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }
  if (depth >= 5) return "[DepthLimit]";
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    const items = value
      .slice(0, 30)
      .map((item) => normalizePsdSetDebugValue(item, depth + 1, seen));
    if (value.length > items.length) {
      items.push(`...(truncated ${value.length - items.length} more)`);
    }
    return items;
  }

  const result: Record<string, any> = {};
  const keys = Object.keys(value).slice(0, 80);
  for (const key of keys) {
    result[key] = normalizePsdSetDebugValue(value[key], depth + 1, seen);
  }
  if (Object.keys(value).length > keys.length) {
    result.__truncatedKeys = Object.keys(value).length - keys.length;
  }
  return result;
}

function getPsdSetConsoleDebugRuntime() {
  const psService =
    clientInfo.services?.["ps-automation"] ||
    clientInfo.services?.photoshop ||
    null;
  let psReady: boolean | string = "unknown";
  let runtimeError: boolean | string = "unknown";
  try {
    psReady = isPhotoshopReadyForPoll();
  } catch (error) {
    psReady = `error:${serializeError(error)}`;
  }
  try {
    runtimeError = hasRuntimeError();
  } catch (error) {
    runtimeError = `error:${serializeError(error)}`;
  }

  return {
    clientId: identity.clientId || null,
    machineCode: identity.machineCode || null,
    wsStatus: wsState.status,
    socketConnected: !!socket?.connected,
    autoDispatchEnabled: psAutomationControlState.autoDispatchEnabled,
    isProductionInProgress,
    currentProductionTaskId,
    currentProductionPsdSetId,
    currentProductionDispatchToken,
    currentProductionProfileId,
    pollTimerRunning: !!psdSetPollTimer,
    pollInFlight: psdSetPollInFlight,
    psReady,
    runtimeError,
    psService: psService
      ? {
          status: psService.status || null,
          state: psService.state || null,
          available: psService.available ?? null,
          busy: psService.busy ?? null,
          message: psService.message || null,
          lastError: psService.lastError || null,
          lastCheckedAt: psService.lastCheckedAt || null,
          details: {
            photoshopReady: psService.details?.photoshopReady ?? null,
            rawPhotoshopReady: psService.details?.rawPhotoshopReady ?? null,
            photonReady: psService.details?.photonReady ?? null,
            photonInstalled: psService.details?.photonInstalled ?? null,
            engine: psService.details?.engine ?? null,
            processBusy: psService.details?.processBusy ?? null,
          },
        }
      : null,
  };
}

/**
 * PS 自动化调试轨迹开关：默认关闭。
 * 开启后每个阶段都会写一条带完整运行时上下文的日志（此前占客户端日志量 80% 以上，
 * 且每条都要 JSON.stringify 一遍运行时快照）。仅在排查 PS 自动上架问题时临时置 true。
 * error 级别不受此开关影响，始终记录。
 */
const PS_AUTO_DEBUG_LOG_ENABLED = false;

function psdSetConsoleDebug(
  stage: string,
  context?: Record<string, any>,
  level: "log" | "warn" | "error" = "log",
) {
  if (!PS_AUTO_DEBUG_LOG_ENABLED && level !== "error") return;
  const payload = normalizePsdSetDebugValue({
    tag: "PS_AUTO_DEBUG",
    stage,
    at: new Date().toISOString(),
    context: context || {},
    runtime: getPsdSetConsoleDebugRuntime(),
  });
  const line = `[PS_AUTO_DEBUG] ${JSON.stringify(payload)}`;
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
  try {
    void window.api?.writeClientLog?.({
      level: level === "error" ? "ERROR" : level === "warn" ? "WARN" : "INFO",
      module: "ps-auto-debug",
      message: `[PS_AUTO_DEBUG] ${stage}`,
      context: payload,
    });
  } catch {
    // ignore logging bridge failures
  }
}

async function syncPsdSetProductionStatus(event: {
  psdSetId: string;
  status: "pending" | "processing" | "completed" | "failed";
  message?: string;
  progress?: number;
  total?: number;
  images?: string[];
  imageStorageMode?: "cos" | "local";
  dispatchToken?: string | null;
  profileId?: string | null;
  logs?: Array<{
    time: string;
    step: string;
    level: "info" | "warn" | "error";
    message: string;
    details?: string;
  }>;
}) {
  const statusMessage = String(event.message || "").trim();
  const dispatchToken = String(
    event.dispatchToken || currentProductionDispatchToken || "",
  ).trim();
  const profileId = String(
    event.profileId || currentProductionProfileId || "",
  ).trim();
  const payload = {
    psdSetId: event.psdSetId,
    status: event.status,
    message: statusMessage,
    statusMessage: statusMessage || undefined,
    progress: event.progress,
    total: event.total,
    images: Array.isArray(event.images) ? event.images : undefined,
    imageStorageMode: event.imageStorageMode,
    dispatchToken: dispatchToken || undefined,
    profileId: profileId || undefined,
    clientId: identity.clientId,
    machineCode: identity.machineCode,
    assignedClientId: identity.clientId,
    assignedMachineCode: identity.machineCode,
    logs: Array.isArray(event.logs) ? event.logs : undefined,
  };

  psdSetConsoleDebug("sync-status.prepare", {
    event,
    payload,
    shouldReportByHttp:
      event.status === "completed" ||
      event.status === "failed" ||
      event.status === "processing",
  });

  try {
    if (socket && socket.connected) {
      socket.emit("production-status", payload);
      psdSetConsoleDebug("sync-status.socket-emitted", {
        psdSetId: event.psdSetId,
        status: event.status,
        dispatchToken,
        profileId,
      });
    }
  } catch (error) {
    psdSetConsoleDebug(
      "sync-status.socket-error",
      {
        psdSetId: event.psdSetId,
        status: event.status,
        error: serializeError(error),
      },
      "error",
    );
    emitter.emit("log", {
      level: "warn",
      message: `[ws] 发送 production-status 失败: ${serializeError(error)}`,
    });
  }

  if (!socket?.connected) {
    psdSetConsoleDebug(
      "sync-status.socket-disconnected",
      {
        psdSetId: event.psdSetId,
        status: event.status,
      },
      "warn",
    );
    emitter.emit("log", {
      level: "warn",
      message: `[psd-set] WebSocket 未连接，套图状态暂未上报: ${event.status} ${event.psdSetId}`,
    });
  }

  const shouldReportByHttp =
    event.status === "completed" ||
    event.status === "failed" ||
    event.status === "processing";
  if (!shouldReportByHttp) {
    psdSetConsoleDebug("sync-status.http-skipped", {
      psdSetId: event.psdSetId,
      status: event.status,
    });
    return;
  }

  try {
    const reportResult = await stickerPsdSetApi.reportProductionStatus(
      event.psdSetId,
      payload,
    );
    psdSetConsoleDebug("sync-status.http-reported", {
      psdSetId: event.psdSetId,
      status: event.status,
      result: reportResult,
    });
  } catch (error) {
    psdSetConsoleDebug(
      "sync-status.http-error",
      {
        psdSetId: event.psdSetId,
        status: event.status,
        error: serializeError(error),
      },
      "error",
    );
    emitter.emit("log", {
      level: "warn",
      message: `[psd-set] HTTP 同步套图状态失败: ${event.status} ${event.psdSetId} ${serializeError(error)}`,
    });
  }
}

/**
 * 处理套图制作流程
 * 1. 查询套图完整信息
 * 2. 下载贴纸和PSD模板到本地
 * 3. 调用PS服务处理PSD
 * 4. 上传生成的图片到COS
 * 5. 更新套图的images字段
 */
async function handlePsdSetProduction(
  psdSetId: string,
  taskId?: string,
  dispatchToken?: string | null,
  profileId?: string | null,
) {
  // 记录制作开始时间
  const productionStartTime = Date.now();
  let productionEndMessage = "套图制作已结束";
  let productionInfrastructureErrorMessage: string | null = null;
  const normalizedDispatchToken = String(dispatchToken || "").trim() || null;
  const normalizedProfileId = String(profileId || "").trim() || null;

  psdSetConsoleDebug("production.start", {
    psdSetId,
    taskId: taskId || null,
    dispatchToken: normalizedDispatchToken,
    profileId: normalizedProfileId,
  });

  // 设置制作状态为进行中
  isProductionInProgress = true;
  currentProductionTaskId = taskId || psdSetId;
  currentProductionPsdSetId = psdSetId;
  currentProductionDispatchToken = normalizedDispatchToken;
  currentProductionProfileId = normalizedProfileId;
  emitPsAutomationStatus({
    running: true,
    currentPsSetId: psdSetId,
    profileId: normalizedProfileId,
    dispatchToken: normalizedDispatchToken,
    currentStep: "客户端处理中",
    progress: 0,
    lastError: null,
  });
  void syncServiceRuntime("photoshop");

  // 初始化精简制作日志列表（保留最新关键节点，控制体积）
  const productionLogs: Array<{
    time: string;
    step: string;
    level: "info" | "warn" | "error";
    message: string;
    details?: string;
  }> = [];
  const addProductionLog = (
    step: string,
    message: string,
    level: "info" | "warn" | "error" = "info",
    details?: string,
  ) => {
    const entry = {
      time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      step: String(step).slice(0, 50),
      level,
      message: String(message).slice(0, 300),
      details: details ? String(details).slice(0, 500) : undefined,
    };
    if (productionLogs.length >= 30) {
      productionLogs.shift();
    }
    productionLogs.push(entry);
  };

  addProductionLog("开始制作", `开始处理套图制作 (ID: ${psdSetId})`);

  // 发送开始事件，触发全局loading
  emitter.emit("psdSetProgressStart", { psdSetId });
  await syncPsdSetProductionStatus({
    psdSetId,
    status: "processing",
    message: "客户端处理中",
    progress: 0,
    total: 5,
    dispatchToken: normalizedDispatchToken,
    profileId: normalizedProfileId,
    logs: productionLogs,
  });

  try {
    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 开始处理套图制作，ID: ${psdSetId}`,
    });
    writePsdSetFileLog("info", "开始处理套图制作", {
      psdSetId,
      commandId: taskId || null,
      dispatchToken: normalizedDispatchToken,
      profileId: normalizedProfileId,
    });
    emitter.emit("toast", {
      color: "info",
      icon: "mdi-image-edit-outline",
      message: "开始处理套图制作...",
    });

    // 1. 查询套图完整信息
    emitter.emit("psdSetProgress", {
      psdSetId,
      step: "步骤 1/5: 查询套图信息",
      message: "正在从服务器获取套图详细信息...",
      progress: 1,
      total: 5,
    });
    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 正在查询套图信息...`,
    });
    const psdSetResponse = await stickerPsdSetApi.findOne(psdSetId);

    if (!psdSetResponse.status || !psdSetResponse.data) {
      throw new Error(`查询套图信息失败: ${psdSetResponse.code}`);
    }

    const psdSet = psdSetResponse.data;
    psdSetConsoleDebug("production.psdset-loaded", {
      psdSetId,
      taskId: taskId || null,
      psdSetName: psdSet.name || null,
      psdTemplateId: psdSet.psdTemplate?.id || null,
      stickerCount: Array.isArray((psdSet as any).stickers)
        ? (psdSet as any).stickers.length
        : psdSet.sticker
          ? 1
          : 0,
      responseStatus: psdSetResponse.status,
    });
    emitPsAutomationStatus({
      currentPsSetId: psdSetId,
      currentPsSetName: psdSet.name || null,
      dispatchToken: normalizedDispatchToken,
      currentStep: "正在获取套图信息",
      progress: 20,
    });
    if (!psdSet.psdTemplate) {
      throw new Error("套图信息不完整，缺少 PSD 模板");
    }

    // 检查 PSD 模板是否有 url 或 windowsLocalPath
    const psdTemplate = psdSet.psdTemplate;
    const hasUrl = psdTemplate.url && psdTemplate.url.trim();
    const hasLocalPath =
      psdTemplate.windowsLocalPath && psdTemplate.windowsLocalPath.trim();

    if (!hasUrl && !hasLocalPath) {
      const tplId = psdTemplate?.id || "unknown";
      const tplName = psdTemplate?.name || "未命名PSD";
      const errorMessage = `PSD 模板无可用路径 (id=${tplId}, name=${tplName}) — 未配置远程 URL 或 Windows 本地路径。建议：在后台编辑该 PSD 模板，填写有效的 URL 或 Windows 本地路径，或上传 PSD 文件。`;
      emitter.emit("psdSetProgress", {
        psdSetId,
        step: "步骤 1/5: 查询套图信息",
        message: errorMessage,
        progress: 1,
        total: 5,
      });
      emitter.emit("toast", {
        color: "error",
        icon: "mdi-alert-circle-outline",
        message: "PSD 模板缺少可用路径，无法制作套图",
      });
      throw new Error(errorMessage);
    }

    emitter.emit("psdSetProgress", {
      psdSetId,
      step: "步骤 1/5: 查询套图信息",
      message: `已获取套图信息：${psdSet.name || "未命名套图"}`,
      progress: 1,
      total: 5,
    });

    addProductionLog("获取套图信息", `已获取套图信息：${psdSet.name || "未命名套图"}`);
    await syncPsdSetProductionStatus({
      psdSetId,
      status: "processing",
      message: `已获取套图信息：${psdSet.name || "未命名套图"}`,
      progress: 1,
      total: 5,
      dispatchToken: normalizedDispatchToken,
      logs: productionLogs,
    });

    const localPsdPathRaw =
      (psdSet.psdTemplate.windowsLocalPath || "").trim?.() ?? "";
    const localPsdPath = localPsdPathRaw
      ? normalizeWindowsPath(localPsdPathRaw)
      : "";
    const remotePsdUrl = (psdSet.psdTemplate.url || "").trim?.() ?? "";
    let psdSourcePath = localPsdPath || remotePsdUrl;
    let psdSourceType: "local" | "remote" = localPsdPath ? "local" : "remote";

    const stickers =
      Array.isArray((psdSet as any).stickers) && (psdSet as any).stickers.length
        ? (psdSet as any).stickers
        : psdSet.sticker
          ? [psdSet.sticker]
          : [];

    if (!stickers.length) {
      throw new Error("套图信息不完整，缺少贴纸");
    }

    const stickerDesc = stickers
      .map((s) => s.name || s.id || "")
      .filter(Boolean)
      .join(", ");
    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 套图信息: ${psdSet.name}, 贴纸: ${stickerDesc || stickers.length}, PSD(${psdSourceType}): ${psdSourcePath}`,
    });
    writePsdSetFileLog("info", "套图信息已加载", {
      psdSetId,
      commandId: taskId || null,
      psdSetName: psdSet.name || null,
      psdTemplateId: psdTemplate?.id || null,
      psdTemplateName: psdTemplate?.name || null,
      psdSourceType,
      psdSourcePath,
      stickerCount: stickers.length,
      stickers: stickers.map((item: any, index: number) => ({
        index,
        id: item?.id || null,
        name: item?.name || null,
        url: item?.url || null,
      })),
    });

    // 2. 下载贴纸和PSD模板到本地（如果已下载则跳过）
    emitter.emit("psdSetProgress", {
      psdSetId,
      step: "步骤 2/5: 下载资源文件",
      message: "正在检查并下载贴纸和PSD模板...",
      progress: 2,
      total: 5,
    });
    const isHttpUrl = (value: string) =>
      /^https?:\/\//i.test(String(value || "").trim());

    const downloadSticker = async (url: string) => {
      emitter.emit("log", {
        level: "info",
        message: `[psd-set] 检查贴纸是否已下载: ${url}`,
      });
      const checkResult = await (window.api as any).checkFileDownloaded(url);
      if (checkResult.found && checkResult.filePath) {
        emitter.emit("log", {
          level: "info",
          message: `[psd-set] 贴纸已存在，跳过下载: ${checkResult.filePath}`,
        });
        return checkResult.filePath as string;
      }
      const downloadResult = await (window.api as any).downloadFile(url);
      if (!downloadResult.success || !downloadResult.filePath) {
        throw new Error(
          `下载贴纸失败: ${downloadResult.message || "未知错误"}`,
        );
      }
      emitter.emit("log", {
        level: "info",
        message: `[psd-set] 贴纸下载完成: ${downloadResult.filePath}`,
      });
      return downloadResult.filePath as string;
    };

    const resolvedProcessImageCache = new Map<string, string>();
    const resolveImagePathForProcess = async (
      sourcePathOrUrl: string,
      label: string,
    ): Promise<string> => {
      const source = String(sourcePathOrUrl || "").trim();
      if (!source) {
        return "";
      }
      const cacheKey = source;
      const cachedPath = resolvedProcessImageCache.get(cacheKey);
      if (cachedPath) {
        return cachedPath;
      }

      if (isHttpUrl(source)) {
        emitter.emit("log", {
          level: "info",
          message: `[psd-set] 检查${label}是否已下载: ${source}`,
        });
        const checkResult = await (window.api as any).checkFileDownloaded(
          source,
        );
        if (checkResult.found && checkResult.filePath) {
          const filePath = checkResult.filePath as string;
          emitter.emit("log", {
            level: "info",
            message: `[psd-set] ${label}已存在，跳过下载: ${filePath}`,
          });
          resolvedProcessImageCache.set(cacheKey, filePath);
          return filePath;
        }

        const downloadResult = await (window.api as any).downloadFile(source);
        if (!downloadResult.success || !downloadResult.filePath) {
          throw new Error(
            `下载${label}失败: ${downloadResult.message || "未知错误"}`,
          );
        }
        const filePath = downloadResult.filePath as string;
        emitter.emit("log", {
          level: "info",
          message: `[psd-set] ${label}下载完成: ${filePath}`,
        });
        resolvedProcessImageCache.set(cacheKey, filePath);
        return filePath;
      }

      const normalizedPath = normalizeWindowsPath(source);
      resolvedProcessImageCache.set(cacheKey, normalizedPath);
      return normalizedPath;
    };

    emitter.emit("psdSetProgress", {
      psdSetId,
      step: "步骤 2/5: 下载资源文件",
      message: "正在检查并下载贴纸文件...",
      progress: 2,
      total: 5,
    });
    await syncPsdSetProductionStatus({
      psdSetId,
      status: "processing",
      message: "正在下载贴纸文件",
      progress: 2,
      total: 5,
      dispatchToken: normalizedDispatchToken,
    });
    emitPsAutomationStatus({
      currentPsSetId: psdSetId,
      currentPsSetName: psdSet.name || null,
      dispatchToken: normalizedDispatchToken,
      currentStep: "正在下载贴纸文件",
      progress: 40,
    });

    // 辅助函数：获取文件扩展名
    const getFileExtension = (filePath: string): string => {
      const lastDot = filePath.lastIndexOf(".");
      const lastSlash = Math.max(
        filePath.lastIndexOf("/"),
        filePath.lastIndexOf("\\"),
      );
      if (lastDot > lastSlash && lastDot !== -1) {
        return filePath.substring(lastDot);
      }
      return "";
    };

    // 辅助函数：获取文件名（不含扩展名）
    const getFileNameWithoutExt = (filePath: string): string => {
      const lastSlash = Math.max(
        filePath.lastIndexOf("/"),
        filePath.lastIndexOf("\\"),
      );
      const fileName =
        lastSlash >= 0 ? filePath.substring(lastSlash + 1) : filePath;
      const lastDot = fileName.lastIndexOf(".");
      if (lastDot > 0) {
        return fileName.substring(0, lastDot);
      }
      return fileName;
    };

    // 辅助函数：获取目录路径
    const getDirPath = (filePath: string): string => {
      const lastSlash = Math.max(
        filePath.lastIndexOf("/"),
        filePath.lastIndexOf("\\"),
      );
      if (lastSlash >= 0) {
        return filePath.substring(0, lastSlash + 1);
      }
      return "";
    };

    // 辅助函数：获取文件名
    const getFileName = (filePath: string): string => {
      const lastSlash = Math.max(
        filePath.lastIndexOf("/"),
        filePath.lastIndexOf("\\"),
      );
      return lastSlash >= 0 ? filePath.substring(lastSlash + 1) : filePath;
    };

    const stickerLocalPaths: string[] = [];
    for (const sticker of stickers) {
      const url = (sticker?.url || "").trim();
      if (!url) {
        throw new Error(`贴纸缺少URL，ID=${sticker?.id || "unknown"}`);
      }
      let filePath = await downloadSticker(url);
      stickerLocalPaths.push(filePath);
    }

    // 辅助函数：处理图片格式标准化（SVG/WebP转换为PNG，Photoshop兼容性更好）
    const processImageToPngIfNeeded = async (
      imagePath: string,
    ): Promise<string> => {
      // 检查文件扩展名
      const fileExt = getFileExtension(imagePath).toLowerCase();
      // 无扩展名的历史缓存文件 / SVG / WebP 都转 PNG，保证 PS 能识别
      const needsConvert =
        fileExt === "" || fileExt === ".svg" || fileExt === ".webp";
      if (!needsConvert) {
        return imagePath;
      }

      const formatLabel =
        fileExt === ".svg" ? "SVG" : fileExt === ".webp" ? "WebP" : "无扩展名图片";
      emitter.emit("log", {
        level: "info",
        message: `[psd-set] 检测到${formatLabel}素材，正在转换为PNG: ${getFileName(imagePath)}`,
      });

      try {
        // 生成安全的PNG文件路径，避免特殊字符和转义符问题
        const dir = getDirPath(imagePath);
        let baseName = getFileNameWithoutExt(imagePath);

        // 先进行URL解码，处理%20等编码字符
        try {
          baseName = decodeURIComponent(baseName);
        } catch (error) {
          // 如果解码失败，保持原名
          console.warn("文件名URL解码失败:", error);
        }

        // 清理连续的空白字符，替换为单个空格
        baseName = baseName.replace(/\s+/g, " ").trim();

        // 清理文件名中的特殊字符，确保Photoshop能正确处理
        const safeBaseName = baseName.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
        const pngFilePath = dir + safeBaseName + ".png";

        // 直接使用本地文件路径进行转换，保持原始比例，不指定尺寸
        await convertImageFileToPng(imagePath, pngFilePath);

        emitter.emit("log", {
          level: "info",
          message: `[psd-set] ${formatLabel}转换完成，PNG文件保存到: ${getFileName(pngFilePath)}`,
        });

        return pngFilePath;
      } catch (convertError) {
        const errorText = serializeError(convertError);
        emitter.emit("log", {
          level: "error",
          message: `[psd-set] ${formatLabel}转PNG失败: ${errorText}`,
        });
        // 转换失败直接中断，避免把原始 WebP/SVG 送入 PS 引发未知问题或 422
        throw new Error(`${formatLabel}转PNG失败: ${errorText}`);
      }
    };

    // 检查 / 准备 PSD 模板：优先使用本地路径，其次远程 URL（本地不可用则自动回退）
    const ensureRemotePsd = async (remoteUrl: string): Promise<string> => {
      emitter.emit("log", {
        level: "info",
        message: `[psd-set] 检查PSD模板是否已下载...`,
      });
      const psdCheckResult = await (window.api as any).checkFileDownloaded(
        remoteUrl,
      );

      if (psdCheckResult.found && psdCheckResult.filePath) {
        emitter.emit("psdSetProgress", {
          psdSetId,
          step: "步骤 2/5: 下载资源文件",
          message: "PSD模板已存在，资源文件准备完成",
          progress: 2,
          total: 5,
        });
        emitter.emit("log", {
          level: "info",
          message: `[psd-set] PSD模板已存在，跳过下载: ${psdCheckResult.filePath}`,
        });
        return psdCheckResult.filePath;
      }

      emitter.emit("psdSetProgress", {
        psdSetId,
        step: "步骤 2/5: 下载资源文件",
        message: "正在下载PSD模板文件...",
        progress: 2,
        total: 5,
      });
      await syncPsdSetProductionStatus({
        psdSetId,
        status: "processing",
        message: "正在下载PSD模板文件",
        progress: 2,
        total: 5,
        dispatchToken: normalizedDispatchToken,
      });
      emitter.emit("log", {
        level: "info",
        message: `[psd-set] 正在下载PSD模板到工作目录...`,
      });
      const psdDownloadResult = await (window.api as any).downloadFile(
        remoteUrl,
      );
      if (!psdDownloadResult.success || !psdDownloadResult.filePath) {
        const urlInfo = remoteUrl || "unknown";
        const statusCode = psdDownloadResult.statusCode
          ? ` (statusCode=${psdDownloadResult.statusCode})`
          : "";
        const errorMsg =
          psdDownloadResult.message || psdDownloadResult.error || "未知错误";
        const msg = `下载 PSD 模板失败：${errorMsg}，URL：${urlInfo}${statusCode}。建议：确认 URL 在浏览器可访问，检查网络/代理/证书设置，或在后台改用本地路径。`;
        emitter.emit("psdSetProgress", {
          psdSetId,
          step: "步骤 2/5: 下载资源文件",
          message: msg,
          progress: 2,
          total: 5,
        });
        emitter.emit("toast", {
          color: "error",
          icon: "mdi-alert-circle-outline",
          message: msg,
        });
        throw new Error(msg);
      }
      if (psdDownloadResult.skipped) {
        emitter.emit("psdSetProgress", {
          psdSetId,
          step: "步骤 2/5: 下载资源文件",
          message: "PSD模板文件已存在，资源文件准备完成",
          progress: 2,
          total: 5,
        });
        emitter.emit("log", {
          level: "info",
          message: `[psd-set] PSD模板文件已存在，已跳过下载: ${psdDownloadResult.filePath}`,
        });
      } else {
        emitter.emit("psdSetProgress", {
          psdSetId,
          step: "步骤 2/5: 下载资源文件",
          message: "PSD模板下载完成，资源文件准备完成",
          progress: 2,
          total: 5,
        });
        emitter.emit("log", {
          level: "info",
          message: `[psd-set] PSD模板下载完成: ${psdDownloadResult.filePath}`,
        });
      }
      return psdDownloadResult.filePath;
    };

    let psdLocalPath: string;
    if (psdSourceType === "local") {
      psdLocalPath = psdSourcePath;
      emitter.emit("psdSetProgress", {
        psdSetId,
        step: "步骤 2/5: 下载资源文件",
        message: "已使用本地 PSD 路径，跳过下载",
        progress: 2,
        total: 5,
      });
      emitter.emit("log", {
        level: "info",
        message: `[psd-set] 使用本地 PSD 路径，跳过下载: ${psdLocalPath}`,
      });
      // 验证本地路径是否真实存在，如不存在则自动回退到远程 URL（若有）
      try {
        const checkResult = await (window.api as any).checkLocalFileExists(
          psdLocalPath,
        );
        if (!checkResult || !checkResult.exists || !checkResult.isFile) {
          if (remotePsdUrl) {
            const fallbackMsg = `本地 PSD 文件不存在或不可访问：${psdLocalPath}，将回退使用远程 URL 进行下载。`;
            emitter.emit("psdSetProgress", {
              psdSetId,
              step: "步骤 2/5: 下载资源文件",
              message: fallbackMsg,
              progress: 2,
              total: 5,
            });
            emitter.emit("log", {
              level: "warn",
              message: `[psd-set] ${fallbackMsg}`,
            });
            psdLocalPath = await ensureRemotePsd(remotePsdUrl);
            psdSourceType = "remote";
          } else {
            const msg = `本地 PSD 文件不存在或不可访问：${psdLocalPath}。建议：确认该路径为正确的绝对路径，文件存在且客户端进程有读取权限；网络盘请先挂载并测试。`;
            emitter.emit("psdSetProgress", {
              psdSetId,
              step: "步骤 2/5: 下载资源文件",
              message: msg,
              progress: 2,
              total: 5,
            });
            emitter.emit("toast", {
              color: "error",
              icon: "mdi-alert-circle-outline",
              message: msg,
            });
            throw new Error(msg);
          }
        }
      } catch (checkErr) {
        if (remotePsdUrl) {
          const fallbackMsg = `验证本地 PSD 路径异常，将回退使用远程 URL：${serializeError(checkErr)}`;
          emitter.emit("psdSetProgress", {
            psdSetId,
            step: "步骤 2/5: 下载资源文件",
            message: fallbackMsg,
            progress: 2,
            total: 5,
          });
          emitter.emit("log", {
            level: "warn",
            message: `[psd-set] ${fallbackMsg}`,
          });
          psdLocalPath = await ensureRemotePsd(remotePsdUrl);
          psdSourceType = "remote";
        } else {
          const msg = `验证本地 PSD 路径时发生错误：${serializeError(checkErr)}。建议检查路径格式与访问权限。`;
          emitter.emit("psdSetProgress", {
            psdSetId,
            step: "步骤 2/5: 下载资源文件",
            message: msg,
            progress: 2,
            total: 5,
          });
          emitter.emit("toast", {
            color: "error",
            icon: "mdi-alert-circle-outline",
            message: msg,
          });
          throw new Error(msg);
        }
      }
    } else {
      psdLocalPath = await ensureRemotePsd(psdSourcePath);
    }

    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 文件下载完成，贴纸: ${stickerLocalPaths.join(", ")}, PSD: ${psdLocalPath}`,
    });
    psdSetConsoleDebug("production.assets-ready", {
      psdSetId,
      taskId: taskId || null,
      psdLocalPath,
      psdSourceType,
      stickerLocalPaths,
    });
    writePsdSetFileLog("info", "资源文件准备完成", {
      psdSetId,
      commandId: taskId || null,
      psdLocalPath,
      psdSourceType,
      stickerLocalPaths,
      stickerCount: stickerLocalPaths.length,
    });

    // 3. 调用PS服务处理PSD
    emitter.emit("psdSetProgress", {
      psdSetId,
      step: "步骤 3/5: 处理PSD文件",
      message: "正在调用出图服务处理PSD文件，替换智能对象...",
      progress: 3,
      total: 5,
    });
    addProductionLog("素材就绪", `贴纸与PSD模板下载就绪，开始出图处理`);
    await syncPsdSetProductionStatus({
      psdSetId,
      status: "processing",
      message: "正在处理PSD文件",
      progress: 3,
      total: 5,
      dispatchToken: normalizedDispatchToken,
      logs: productionLogs,
    });
    emitPsAutomationStatus({
      currentPsSetId: psdSetId,
      currentPsSetName: psdSet.name || null,
      dispatchToken: normalizedDispatchToken,
      currentStep: "正在处理PSD文件",
      progress: 60,
    });
    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 正在调用出图服务处理PSD...`,
    });
    psdSetConsoleDebug("production.process-psd.begin", {
      psdSetId,
      taskId: taskId || null,
      dispatchToken: normalizedDispatchToken,
      profileId: normalizedProfileId,
    });
    emitter.emit("toast", {
      color: "info",
      icon: "mdi-image-edit-outline",
      message: "正在处理PSD文件...",
    });

    // 获取工作目录用于导出；本地图片模式写入独立目录 publish-local，测试/COS 中转仍写入 psd-test
    const workspaceDir = await (window.api as any).getWorkspaceDirectory();
    const storageMode = resolvePsdSetImageStorageMode((psdSet as any)?.meta);
    const useLocalImageStorage = storageMode === "local";
    const psdTestExportDir = useLocalImageStorage
      ? buildLocalPublishExportDir(workspaceDir)
      : buildPsdTestExportDir(workspaceDir);
    if (useLocalImageStorage && !psdTestExportDir) {
      throw new Error("本地图片模式需要先在客户端设置工作目录");
    }

    // 配置优先级：套图的 stickerPsdSetConfig > PSD模板的 psdTemplateConfig > 默认配置
    let rawStickerPsdSetConfig = psdSet.stickerPsdSetConfig;
    let rawPsdTemplateConfig = psdSet.psdTemplate?.psdTemplateConfig;

    // 兼容配置可能作为 JSON 字符串返回的情况
    if (typeof rawStickerPsdSetConfig === "string" && rawStickerPsdSetConfig.trim()) {
      try {
        rawStickerPsdSetConfig = JSON.parse(rawStickerPsdSetConfig.trim());
      } catch (parseErr) {
        emitter.emit("log", {
          level: "warn",
          message: `[psd-set] 解析 stickerPsdSetConfig JSON 字符串失败: ${serializeError(parseErr)}`,
        });
      }
    }
    if (typeof rawPsdTemplateConfig === "string" && rawPsdTemplateConfig.trim()) {
      try {
        rawPsdTemplateConfig = JSON.parse(rawPsdTemplateConfig.trim());
      } catch (parseErr) {
        emitter.emit("log", {
          level: "warn",
          message: `[psd-set] 解析 psdTemplateConfig JSON 字符串失败: ${serializeError(parseErr)}`,
        });
      }
    }

    const hasStickerConfig =
      rawStickerPsdSetConfig &&
      typeof rawStickerPsdSetConfig === "object" &&
      Object.keys(rawStickerPsdSetConfig).length > 0;
    const hasTemplateConfig =
      rawPsdTemplateConfig &&
      typeof rawPsdTemplateConfig === "object" &&
      Object.keys(rawPsdTemplateConfig).length > 0;

    // 如果套图自带配置且明确包含有效 smart_objects，优先使用；否则若模板有配置，回退使用模板配置
    const stickerHasSmartObjects =
      hasStickerConfig &&
      Array.isArray(rawStickerPsdSetConfig.smart_objects) &&
      rawStickerPsdSetConfig.smart_objects.length > 0;

    // 检查模板是否配置了非零旋转
    const templateHasRotation =
      hasTemplateConfig &&
      ((rawPsdTemplateConfig.defaults?.rotation && Number(rawPsdTemplateConfig.defaults.rotation) !== 0) ||
       (Array.isArray(rawPsdTemplateConfig.smart_objects) &&
        rawPsdTemplateConfig.smart_objects.some((so: any) => so.rotation && Number(so.rotation) !== 0)));

    // 检查套图自身是否配置了非零旋转
    const stickerHasRotation =
      hasStickerConfig &&
      ((rawStickerPsdSetConfig.defaults?.rotation && Number(rawStickerPsdSetConfig.defaults.rotation) !== 0) ||
       (Array.isArray(rawStickerPsdSetConfig.smart_objects) &&
        rawStickerPsdSetConfig.smart_objects.some((so: any) => so.rotation && Number(so.rotation) !== 0)));

    // 如果套图自带配置没有旋转，但模板配置了旋转，智能继承模板中的旋转参数
    if (stickerHasSmartObjects && templateHasRotation && !stickerHasRotation) {
      rawStickerPsdSetConfig.smart_objects = rawStickerPsdSetConfig.smart_objects.map((so: any, idx: number) => {
        const tmplSo = Array.isArray(rawPsdTemplateConfig.smart_objects) ? rawPsdTemplateConfig.smart_objects[idx] : null;
        const inheritedRotation = tmplSo?.rotation ?? rawPsdTemplateConfig.defaults?.rotation;
        return {
          ...so,
          rotation: (so.rotation !== undefined && Number(so.rotation) !== 0) ? so.rotation : inheritedRotation,
        };
      });
      if ((!rawStickerPsdSetConfig.defaults?.rotation || Number(rawStickerPsdSetConfig.defaults.rotation) === 0) && rawPsdTemplateConfig.defaults?.rotation) {
        rawStickerPsdSetConfig.defaults = {
          ...rawStickerPsdSetConfig.defaults,
          rotation: rawPsdTemplateConfig.defaults.rotation,
        };
      }
    }

    let config: any;
    let configSource = "默认配置";

    if (stickerHasSmartObjects) {
      config = rawStickerPsdSetConfig;
      configSource = templateHasRotation && !stickerHasRotation
        ? "套图的 stickerPsdSetConfig (已自动继承模板旋转参数)"
        : "套图的 stickerPsdSetConfig";
    } else if (hasTemplateConfig) {
      config = rawPsdTemplateConfig;
      configSource = hasStickerConfig
        ? "PSD模板的 psdTemplateConfig (套图自身配置无 smart_objects，已自动回退到模板配置)"
        : "PSD模板的 psdTemplateConfig";
    } else if (hasStickerConfig) {
      config = rawStickerPsdSetConfig;
      configSource = "套图的 stickerPsdSetConfig (无 smart_objects)";
    } else {
      config = null;
      configSource = "无可用配置（使用默认处理）";
    }

    const useConfig = !!config;

    emitter.emit("log", {
      level: "info",
      message: `[psd-set] ⚙️ 配置源判定: ${configSource} | 模板配置=${hasTemplateConfig ? "有" : "无"}, 套图配置=${hasStickerConfig ? "有" : "无"}`,
    });
    writePsdSetFileLog("info", `配置源判定: ${configSource}`, {
      psdSetId,
      hasStickerConfig,
      hasTemplateConfig,
      configSource,
      resolvedConfig: config,
    });

    let processPayload: any;
    const resolveProcessImagePaths = async (paths: string[]) => {
      const resolvedPaths: string[] = [];
      for (const imagePath of paths) {
        resolvedPaths.push(await processImageToPngIfNeeded(imagePath));
      }
      return resolvedPaths;
    };
    const analyzeProcessSmartObjects = async () => {
      try {
        const analysis = await photoshopApi.analyzePsdRuntime(psdLocalPath);
        return Array.isArray(analysis?.smart_objects)
          ? analysis.smart_objects
          : [];
      } catch (runtimeAnalysisError) {
        emitter.emit("log", {
          level: "warn",
          message: `[psd-set] 运行时分析 PSD 智能对象失败，将尝试静态分析: ${serializeError(runtimeAnalysisError)}`,
        });
        try {
          const analysis = await photoshopApi.analyzePsd(psdLocalPath);
          return Array.isArray(analysis?.smart_objects)
            ? analysis.smart_objects
            : [];
        } catch (analysisError) {
          emitter.emit("log", {
            level: "warn",
            message: `[psd-set] 静态分析 PSD 智能对象失败，将按图片数量生成 smart_objects: ${serializeError(analysisError)}`,
          });
          return [];
        }
      }
    };

    if (useConfig) {
      const rawConfigSmartObjects = Array.isArray(config.smart_objects)
        ? config.smart_objects
        : [];

      // 解析槽位中写死的固定替换图（fixed_image_url / fixed_image_path / 非空 image_path），disabled: true 的槽位直接跳过下载与替换
      const configSmartObjects = [];
      for (let slotIndex = 0; slotIndex < rawConfigSmartObjects.length; slotIndex++) {
        const rawSlot = rawConfigSmartObjects[slotIndex];
        if (!rawSlot || typeof rawSlot !== "object") {
          continue;
        }
        if (isSlotDisabled(rawSlot)) {
          configSmartObjects.push(rawSlot);
          continue;
        }
        const rawFixedSource = resolveSlotFixedImageSource(rawSlot);
        if (!rawFixedSource) {
          configSmartObjects.push(rawSlot);
          continue;
        }
        const slotLabel = rawSlot.smart_object_name
          ? `智能对象[${rawSlot.smart_object_name}]固定替换图`
          : `智能对象#${slotIndex + 1}固定替换图`;
        let resolvedFixedPath = await resolveImagePathForProcess(
          rawFixedSource,
          slotLabel,
        );
        resolvedFixedPath = await processImageToPngIfNeeded(resolvedFixedPath);
        configSmartObjects.push({
          ...rawSlot,
          fixed_image_path: resolvedFixedPath,
        });
      }

      const dynamicConfigSlotCount = configSmartObjects.filter(
        (slot) => !isSlotDisabled(slot) && !resolveSlotFixedImageSource(slot),
      ).length;
      if (dynamicConfigSlotCount !== stickerLocalPaths.length) {
        emitter.emit("log", {
          level: "warn",
          message: `[psd-set] config 中的动态 smart_objects 数量(${dynamicConfigSlotCount}，总槽位=${configSmartObjects.length}) 与贴纸数量(${stickerLocalPaths.length})不匹配，将按映射策略自动分配`,
        });
      }

      const resolvedStickerPaths =
        await resolveProcessImagePaths(stickerLocalPaths);
      const analyzedSmartObjects = await analyzeProcessSmartObjects();
      const mappingResult = buildPsdSmartObjectMappings({
        imagePaths: resolvedStickerPaths,
        configuredSmartObjects: configSmartObjects,
        analyzedSmartObjects,
        defaultResizeMode: config.defaults?.resize_mode || "contain",
        defaultRotation: config.defaults?.rotation !== undefined ? Number(config.defaults.rotation) : undefined,
      });
      const smartObjects = mappingResult.smartObjects;

      // 构建 processPayload，使用 config 的配置
      processPayload = {
        ...config,
        // psd_path: config.psd_path && config.psd_path.trim() ? normalizeWindowsPath(config.psd_path) : psdLocalPath,
        psd_path: psdLocalPath,
        export_dir:
          useLocalImageStorage
            ? psdTestExportDir
            : config.export_dir && config.export_dir.trim()
              ? config.export_dir
              : psdTestExportDir,
        smart_objects: smartObjects,
      };

      emitter.emit("log", {
        level: "info",
        message: `[psd-set] 使用套图 config 配置: psd_path=${processPayload.psd_path}, export_dir=${processPayload.export_dir}, smart_objects数量=${smartObjects.length}(固定图=${mappingResult.fixedSlotCount}, 动态=${mappingResult.dynamicSlotCount}, 已禁用=${mappingResult.disabledSlotCount}), 映射策略=${mappingResult.strategy}, 场景=${mappingResult.caseKey}, ${mappingResult.caseDescription}, 复用最后图片=${mappingResult.reusedLastImage ? "是" : "否"}, 追加图片槽位=${mappingResult.appendedImageSlots}`,
      });
    } else {
      // 使用默认逻辑（套图没有 config 时）
      emitter.emit("log", {
        level: "info",
        message: `[psd-set] 套图无 config 配置，使用默认方式处理PSD`,
      });

      const analyzedSmartObjects = await analyzeProcessSmartObjects();
      const resolvedStickerPaths =
        await resolveProcessImagePaths(stickerLocalPaths);
      const mappingResult = buildPsdSmartObjectMappings({
        imagePaths: resolvedStickerPaths,
        analyzedSmartObjects,
        defaultResizeMode: "contain",
      });
      const smartObjects = mappingResult.smartObjects;

      processPayload = {
        defaults: {
          resize_mode: "contain" as const,
          tile_size: 512,
        },
        psd_path: psdLocalPath,
        smart_objects: smartObjects,
        export_dir: psdTestExportDir,
      };
      emitter.emit("log", {
        level: "info",
        message: `[psd-set] 默认映射完成: smart_objects数量=${smartObjects.length}, 映射策略=${mappingResult.strategy}, 场景=${mappingResult.caseKey}, ${mappingResult.caseDescription}, PSD槽位=${mappingResult.slotCount}, 图片数=${mappingResult.imageCount}, 复用最后图片=${mappingResult.reusedLastImage ? "是" : "否"}, 追加图片槽位=${mappingResult.appendedImageSlots}`,
      });
    }

    const assertProcessFileReady = async (label: string, filePath: string) => {
      const normalizedPath = String(filePath || "").trim();
      if (!normalizedPath) {
        throw new Error(`${label}路径为空，无法调用出图服务`);
      }
      if (typeof (window.api as any).checkLocalFileExists !== "function") {
        return;
      }
      const checkResult = await (window.api as any).checkLocalFileExists(
        normalizedPath,
      );
      if (!checkResult?.exists || !checkResult?.isFile) {
        throw new Error(
          `${label}文件不存在或不可读取: ${normalizedPath} (${checkResult?.message || "未知原因"})`,
        );
      }
      emitter.emit("log", {
        level: "info",
        message: `[psd-set] ${label}文件预检通过: ${normalizedPath}${checkResult.fileSize ? ` (${checkResult.fileSize} bytes)` : ""}`,
      });
      writePsdSetFileLog("info", `${label}文件预检通过`, {
        psdSetId,
        commandId: taskId || null,
        filePath: normalizedPath,
        fileSize: checkResult.fileSize || null,
      });
    };

    if (
      !Array.isArray(processPayload.smart_objects) ||
      processPayload.smart_objects.length === 0
    ) {
      throw new Error("PSD处理配置缺少 smart_objects，无法替换智能对象");
    }
    let defaultBackgroundImagePath = String(
      processPayload.defaults?.background_image_path || "",
    ).trim();
    if (defaultBackgroundImagePath) {
      defaultBackgroundImagePath = await resolveImagePathForProcess(
        defaultBackgroundImagePath,
        "默认智能对象背景",
      );
      defaultBackgroundImagePath = await processImageToPngIfNeeded(
        defaultBackgroundImagePath,
      );
      processPayload.defaults = {
        ...(processPayload.defaults || {}),
        background_image_path: defaultBackgroundImagePath,
      };
    }

    if (processPayload.defaults) {
      if (!defaultBackgroundImagePath) {
        delete processPayload.defaults.background_image_path;
      }
      if (
        processPayload.defaults.resize_mode === "custom" &&
        (!processPayload.defaults.custom_options ||
          typeof processPayload.defaults.custom_options !== "object")
      ) {
        processPayload.defaults.resize_mode = "contain";
        delete processPayload.defaults.custom_options;
      }
    }

    for (let i = 0; i < processPayload.smart_objects.length; i++) {
      const so = processPayload.smart_objects[i];
      if (!so) continue;
      const backgroundImagePath = String(
        so.background_image_path || defaultBackgroundImagePath || "",
      ).trim();
      if (backgroundImagePath) {
        const resolvedBackgroundImagePath = await resolveImagePathForProcess(
          backgroundImagePath,
          `智能对象背景[${i + 1}]`,
        );
        so.background_image_path = await processImageToPngIfNeeded(
          resolvedBackgroundImagePath,
        );
      } else {
        delete so.background_image_path;
      }

      // 缩放模式与自定义参数自愈校验，防止 422 报错
      if (so.resize_mode === "custom") {
        if (!so.custom_options || typeof so.custom_options !== "object") {
          emitter.emit("log", {
            level: "warn",
            message: `[psd-set] 智能对象[${i + 1}] resize_mode='custom' 缺少 custom_options，自动降级为 'contain'`,
          });
          so.resize_mode = "contain";
          delete so.custom_options;
        }
      }
    }
    // 出图引擎：配置显式指定优先；未指定时 Photoshop 可用则用 PS，否则回退 Photon
    const resolvedEngine = resolveProductionEngine(
      (processPayload as any).engine,
    );
    (processPayload as any).engine = resolvedEngine;
    emitter.emit("log", {
      level: "info",
      message:
        resolvedEngine === "photon"
          ? `[psd-set] 🧩 出图引擎: Photon（本机无需安装 Photoshop）`
          : `[psd-set] 🧩 出图引擎: Photoshop`,
    });

    await assertProcessFileReady("PSD模板", processPayload.psd_path);
    for (let i = 0; i < processPayload.smart_objects.length; i++) {
      await assertProcessFileReady(
        `智能对象素材[${i + 1}]`,
        processPayload.smart_objects[i]?.image_path,
      );
      if (processPayload.smart_objects[i]?.background_image_path) {
        await assertProcessFileReady(
          `智能对象背景[${i + 1}]`,
          processPayload.smart_objects[i]?.background_image_path,
        );
      }
    }

    // 导出后贴片（overlays）：解析路径（支持 URL 下载）并做文件就绪校验
    if (Array.isArray(processPayload.overlays) && processPayload.overlays.length) {
      for (let oi = 0; oi < processPayload.overlays.length; oi++) {
        const overlayEntry = processPayload.overlays[oi] || {};
        const overlayImages = Array.isArray(overlayEntry.images)
          ? overlayEntry.images
          : [];
        for (let ii = 0; ii < overlayImages.length; ii++) {
          const rawOverlayPath = String(overlayImages[ii]?.image_path || "").trim();
          if (!rawOverlayPath) {
            continue;
          }
          const resolvedOverlayPath = await resolveImagePathForProcess(
            rawOverlayPath,
            `画板贴片[${oi + 1}].images[${ii + 1}]`,
          );
          overlayImages[ii].image_path = await processImageToPngIfNeeded(
            resolvedOverlayPath,
          );
          await assertProcessFileReady(
            `画板贴片[${oi + 1}].images[${ii + 1}]`,
            overlayImages[ii].image_path,
          );
        }
        processPayload.overlays[oi] = { ...overlayEntry, images: overlayImages };
      }
    }

    // 打印即将发送给出图服务的参数，便于排查多素材 / smart_objects 问题
    // 简化 smart_objects 输出，避免日志过大
    const logSmartObjects = processPayload.smart_objects.map((so: any) => {
      const logSo: any = {
        smart_object_name: so.smart_object_name || undefined,
        image_path: so.image_path,
        background_image_path: so.background_image_path || undefined,
        resize_mode: so.resize_mode,
        rotation: so.rotation !== undefined ? so.rotation : undefined,
      };
      // 如果有 custom_options，也显示关键信息
      if (so.custom_options) {
        logSo.custom_options = {
          position: so.custom_options.position,
          size: so.custom_options.size,
        };
      }
      if (so.tile_size) {
        logSo.tile_size = so.tile_size;
      }
      return logSo;
    });

    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 调用 processPsd 参数: ${JSON.stringify(
        {
          ...processPayload,
          smart_objects: logSmartObjects,
        },
        null,
        2,
      )}`,
    });
    psdSetConsoleDebug("production.process-psd.payload", {
      psdSetId,
      taskId: taskId || null,
      processPayload: {
        ...processPayload,
        smart_objects: logSmartObjects,
      },
    });
    // 显式记录 PSD 旋转参数，确保日志文件中能够直接按“旋转”关键字搜到
    const rotationLogList = processPayload.smart_objects.map((so: any, i: number) => {
      return `图层[${so.smart_object_name || i + 1}]: 旋转角度=${so.rotation ?? 0}°`;
    });
    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 🔄 PSD旋转参数确认: ${rotationLogList.join(" | ")}`,
    });
    writePsdSetFileLog("info", `PSD旋转参数确认: ${rotationLogList.join(" | ")}`, {
      psdSetId,
      rotations: processPayload.smart_objects.map((so: any) => ({ name: so.smart_object_name, rotation: so.rotation })),
    });

    writePsdSetFileLog("info", "准备调用出图服务 processPsd", {
      psdSetId,
      commandId: taskId || null,
      psdPath: processPayload.psd_path,
      exportDir: processPayload.export_dir,
      smartObjectCount: processPayload.smart_objects.length,
      smartObjects: logSmartObjects,
      overlays: Array.isArray(processPayload.overlays) ? processPayload.overlays : [],
      defaults: processPayload.defaults || null,
      verbose: processPayload.verbose ?? null,
    });

    const engineLabel = resolvedEngine === "photon" ? "Photon" : "Photoshop";

    addProductionLog(
      "调用出图处理",
      `正在调用 ${engineLabel} 处理，智能对象数: ${processPayload.smart_objects.length}`,
    );

    // 渲染可能耗时数分钟：定时心跳续报 processing，避免服务端按超时/孤儿回收任务
    const psHeartbeatTimer = setInterval(() => {
      void syncPsdSetProductionStatus({
        psdSetId,
        status: "processing",
        message: `${engineLabel} 渲染中`,
        progress: 3,
        total: 5,
        dispatchToken: normalizedDispatchToken,
        logs: productionLogs,
      }).catch(() => undefined);
    }, 45_000);

    let processResult;
    try {
      processResult = await photoshopApi.processPsd(processPayload);
    } finally {
      clearInterval(psHeartbeatTimer);
    }
    psdSetConsoleDebug("production.process-psd.result", {
      psdSetId,
      taskId: taskId || null,
      result: processResult,
    });

    if (!processResult.success || !processResult.data?.export_files) {
      throw new Error(
        `${engineLabel}处理失败: ${processResult.message || "未知错误"}`,
      );
    }

    const exportFiles = processResult.data.export_files;
    // 只统计真正写出文件的条目：全失败时 API 也会返回等量占位项
    const successfulFiles = exportFiles.filter(
      (file) => file.success && file.export_path,
    );

    addProductionLog(
      "出图处理完成",
      `${engineLabel}处理完成，成功生成 ${successfulFiles.length} 个导出文件`,
    );

    if (successfulFiles.length === 0) {
      const failureDetail = exportFiles
        .map((file) => file.error)
        .filter((error): error is string => !!error)
        .slice(0, 3)
        .join("；");
      throw new Error(
        `${engineLabel}处理失败: 所有文件导出失败${failureDetail ? `（${failureDetail}）` : ""}`,
      );
    }

    emitter.emit("psdSetProgress", {
      psdSetId,
      step: "步骤 3/5: 处理PSD文件",
      message: `PSD处理完成，已生成 ${successfulFiles.length} 个图片文件`,
      progress: 3,
      total: 5,
    });
    emitter.emit("log", {
      level: "info",
      message: `[psd-set] PSD处理完成，生成 ${successfulFiles.length} 个图片文件`,
    });
    psdSetConsoleDebug("production.process-psd.success", {
      psdSetId,
      taskId: taskId || null,
      successfulFiles,
      exportFiles: processResult.data.export_files,
    });
    writePsdSetFileLog("info", `${engineLabel} 处理完成`, {
      psdSetId,
      commandId: taskId || null,
      exportFiles: processResult.data.export_files,
      successfulCount: successfulFiles.length,
    });

    // 4. 上传 COS 或保留本地路径（本地模式复用客户端工作目录）
    const storageStepMessage = useLocalImageStorage
      ? `正在保存 ${successfulFiles.length} 个图片到本机工作目录...`
      : `正在上传 ${successfulFiles.length} 个图片到云存储...`;
    emitter.emit("psdSetProgress", {
      psdSetId,
      step: "步骤 4/5: 保存图片",
      message: storageStepMessage,
      progress: 4,
      total: 5,
    });
    addProductionLog(
      "保存成图",
      useLocalImageStorage
        ? `开始保存 ${successfulFiles.length} 个生成图片到本机工作目录`
        : `开始上传 ${successfulFiles.length} 个生成图片到云存储`,
    );
    await syncPsdSetProductionStatus({
      psdSetId,
      status: "processing",
      message: useLocalImageStorage ? "正在保存生成的图片到本机" : "正在上传生成的图片",
      progress: 4,
      total: 5,
      dispatchToken: normalizedDispatchToken,
      logs: productionLogs,
      imageStorageMode: storageMode,
    });
    emitPsAutomationStatus({
      currentPsSetId: psdSetId,
      currentPsSetName: psdSet.name || null,
      dispatchToken: normalizedDispatchToken,
      currentStep: "正在上传生成的图片",
      progress: 80,
    });
    emitter.emit("log", {
      level: "info",
      message: useLocalImageStorage
        ? `[psd-set] 正在保存 ${successfulFiles.length} 个图片到本机工作目录...`
        : `[psd-set] 正在上传 ${successfulFiles.length} 个图片到COS...`,
    });
    psdSetConsoleDebug("production.upload.begin", {
      psdSetId,
      taskId: taskId || null,
      fileCount: successfulFiles.length,
      files: successfulFiles.map((file) => ({
        export_file: file.export_file || null,
        export_path: file.export_path || null,
      })),
    });
    emitter.emit("toast", {
      color: "info",
      icon: useLocalImageStorage ? "mdi-folder" : "mdi-cloud-upload",
      message: useLocalImageStorage
        ? `正在保存 ${successfulFiles.length} 个本地图片...`
        : `正在上传 ${successfulFiles.length} 个图片...`,
    });

    // 批量上传所有文件到COS
    const timestamp = Date.now();
    const uploadedImageUrls: string[] = [];
    const uploadErrors: string[] = [];

    if (useLocalImageStorage) {
      for (let i = 0; i < successfulFiles.length; i++) {
        const file = successfulFiles[i];
        const localPath = normalizeWindowsPath(String(file.export_path || "").trim());
        if (!localPath) {
          uploadErrors.push(`第 ${i + 1} 个文件缺少导出路径`);
          continue;
        }
        try {
          const checkResult =
            typeof (window.api as any)?.checkLocalFileExists === "function"
              ? await (window.api as any).checkLocalFileExists(localPath)
              : null;
          if (checkResult && (!checkResult.exists || !checkResult.isFile)) {
            throw new Error(checkResult.message || "本地图片文件不存在");
          }
          uploadedImageUrls.push(localPath);
          psdSetConsoleDebug("production.local-file.saved", {
            psdSetId,
            index: i + 1,
            localPath,
          });
          emitter.emit("log", {
            level: "info",
            message: `[psd-set] 第 ${i + 1}/${successfulFiles.length} 个图片已保存到本机: ${localPath}`,
          });
        } catch (error: any) {
          const errorMsg = `保存第 ${i + 1} 个本地图片失败: ${error?.message || String(error)}`;
          uploadErrors.push(errorMsg);
          emitter.emit("log", { level: "error", message: `[psd-set] ${errorMsg}` });
        }
      }
    } else {
    for (let i = 0; i < successfulFiles.length; i++) {
      const file = successfulFiles[i];
      if (!file.export_path) continue;

      try {
        const fileName =
          file.export_file ||
          file.export_path.split(/[/\\]/).pop() ||
          `psd-set-${psdSetId}-${timestamp}-${i}.png`;

        // 使用统一的用户目录结构生成路径
        // 路径格式：users/{userId}_{account}/sticker-psd-set/{dateYYYYMMDD}/{psdSetId}/{timestamp}_{filename}
        const keyResult = await (window.api as any).generateCosKey({
          category: "sticker-psd-set",
          filename: fileName,
          entityId: psdSetId,
          timestamp: timestamp + i, // 为每个文件添加索引，确保唯一性
        });

        if (!keyResult.ok || !keyResult.key) {
          throw new Error(`生成COS Key失败: ${keyResult.msg || "未知错误"}`);
        }

        const cosKey = keyResult.key;

        emitter.emit("log", {
          level: "info",
          message: `[psd-set] 正在上传第 ${i + 1}/${successfulFiles.length} 个文件: ${fileName}`,
        });

        const uploadResult = await (window.api as any).uploadFileToCos({
          filePath: file.export_path,
          key: cosKey,
        });

        if (!uploadResult.ok || !uploadResult.url) {
          const errorMsg = `上传第 ${i + 1} 个文件失败: ${uploadResult.msg || "未知错误"}`;
          uploadErrors.push(errorMsg);
          psdSetConsoleDebug(
            "production.upload.file-failed",
            {
              psdSetId,
              index: i + 1,
              total: successfulFiles.length,
              fileName,
              exportPath: file.export_path,
              cosKey,
              result: uploadResult,
            },
            "error",
          );
          emitter.emit("log", {
            level: "error",
            message: `[psd-set] ${errorMsg}`,
          });
        } else {
          uploadedImageUrls.push(uploadResult.url);
          psdSetConsoleDebug("production.upload.file-success", {
            psdSetId,
            index: i + 1,
            total: successfulFiles.length,
            fileName,
            exportPath: file.export_path,
            cosKey,
            url: uploadResult.url,
          });
          emitter.emit("log", {
            level: "info",
            message: `[psd-set] 第 ${i + 1}/${successfulFiles.length} 个文件上传成功: ${uploadResult.url}`,
          });
        }
      } catch (error: any) {
        const errorMsg = `上传第 ${i + 1} 个文件时出错: ${error.message || String(error)}`;
        uploadErrors.push(errorMsg);
        psdSetConsoleDebug(
          "production.upload.file-error",
          {
            psdSetId,
            index: i + 1,
            total: successfulFiles.length,
            exportPath: file.export_path,
            error: serializeError(error),
          },
          "error",
        );
        emitter.emit("log", {
          level: "error",
          message: `[psd-set] ${errorMsg}`,
        });
      }
    }
    }

    // 检查是否有成功保存/上传的文件
    if (uploadedImageUrls.length === 0) {
      throw new Error(
        useLocalImageStorage
          ? `所有本地图片保存失败: ${uploadErrors.join("; ")}`
          : `所有文件上传COS失败: ${uploadErrors.join("; ")}`,
      );
    }

    // 必须所有生成文件都上传到云端后，才允许进入 completed。
    if (uploadErrors.length > 0) {
      emitter.emit("log", {
        level: "error",
        message: `[psd-set] 部分文件上传失败: ${uploadErrors.join("; ")}，已成功上传 ${uploadedImageUrls.length}/${successfulFiles.length} 个文件`,
      });
      throw new Error(
        useLocalImageStorage
          ? `部分本地图片保存失败，成功 ${uploadedImageUrls.length}/${successfulFiles.length} 个: ${uploadErrors.join("; ")}`
          : `部分文件上传COS失败，已成功上传 ${uploadedImageUrls.length}/${successfulFiles.length} 个文件: ${uploadErrors.join("; ")}`,
      );
    }

    emitter.emit("psdSetProgress", {
      psdSetId,
      step: "步骤 4/5: 保存图片",
      message: useLocalImageStorage
        ? `已成功保存 ${uploadedImageUrls.length}/${successfulFiles.length} 个本地图片，正在更新套图信息...`
        : `已成功上传 ${uploadedImageUrls.length}/${successfulFiles.length} 个图片，正在更新套图信息...`,
      progress: 4,
      total: 5,
    });
    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 图片${useLocalImageStorage ? "本地保存" : "上传"}完成，成功: ${uploadedImageUrls.length}/${successfulFiles.length} 个`,
    });
    psdSetConsoleDebug("production.upload.done", {
      psdSetId,
      uploadedImageUrls,
      uploadErrors,
    });

    // 5. 更新套图的images字段和状态
    emitter.emit("psdSetProgress", {
      psdSetId,
      step: "步骤 5/5: 更新套图信息",
      message: "正在保存套图信息到服务器...",
      progress: 5,
      total: 5,
    });
    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 正在更新套图信息...`,
    });

    // 注意：更新时一定是更新所有images，直接使用新图片数组，不追加到旧的
    // 旧的images会在服务端被删除（包括COS文件和数据库记录）
    // 使用所有成功上传的文件URL
    const updatedImages = uploadedImageUrls;

    // 计算制作耗时(秒)
    const productionEndTime = Date.now();
    const processingTime = (productionEndTime - productionStartTime) / 1000;

    await stickerPsdSetApi.update(psdSetId, {
      images: updatedImages,
      processingTime: processingTime,
      dispatchToken: normalizedDispatchToken || undefined,
    });
    psdSetConsoleDebug("production.update-images.done", {
      psdSetId,
      taskId: taskId || null,
      imageCount: updatedImages.length,
      processingTime,
      dispatchToken: normalizedDispatchToken,
    });

    addProductionLog(
      "制作完成",
      useLocalImageStorage
        ? `套图制作全部完成，已保存 ${updatedImages.length} 张图片到本机`
        : `套图制作全部完成，已上传 ${updatedImages.length} 张图片到云端`,
    );
    await syncPsdSetProductionStatus({
      psdSetId,
      status: "completed",
      message: "制作完成",
      progress: 5,
      total: 5,
      images: updatedImages,
      imageStorageMode: storageMode,
      dispatchToken: normalizedDispatchToken,
      logs: productionLogs,
    });
    emitPsAutomationStatus({
      running: false,
      currentPsSetId: null,
      currentPsSetName: null,
      dispatchToken: null,
      currentStep: null,
      progress: 100,
      lastError: null,
    });

    emitter.emit("psdSetProgress", {
      psdSetId,
      step: "步骤 5/5: 更新套图信息",
      message: "套图制作完成！已保存所有信息",
      progress: 5,
      total: 5,
    });
    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 套图制作完成，已更新images字段，共 ${updatedImages.length} 张图片`,
    });
    psdSetConsoleDebug("production.completed", {
      psdSetId,
      taskId: taskId || null,
      dispatchToken: normalizedDispatchToken,
      profileId: normalizedProfileId,
      processingTime,
      uploadedImageUrls,
    });
    writePsdSetFileLog("info", "套图制作完成", {
      psdSetId,
      commandId: taskId || null,
      dispatchToken: normalizedDispatchToken,
      imageCount: updatedImages.length,
      processingTime,
      uploadedImageUrls,
    });

    // 发送完成事件
    emitter.emit("psdSetProgressEnd", {
      psdSetId,
      success: true,
      message: useLocalImageStorage
        ? "套图制作完成！已生成并保存本地图片"
        : "套图制作完成！已生成并上传图片",
    });
    productionEndMessage = "套图制作完成";

    emitter.emit("toast", {
      color: "success",
      icon: "mdi-check-circle",
      message: useLocalImageStorage
        ? "套图制作完成！已生成并保存本地图片"
        : "套图制作完成！已生成并上传图片",
    });
  } catch (error: any) {
    const rawErrorMessage = normalizeErrorMessage(error, "制作失败");
    psdSetConsoleDebug(
      "production.failed",
      {
        psdSetId,
        taskId: taskId || null,
        dispatchToken: normalizedDispatchToken,
        profileId: normalizedProfileId,
        rawErrorMessage,
        error: serializeError(error),
      },
      "error",
    );
    emitter.emit("log", {
      level: "error",
      message: `[psd-set] 套图制作失败: ${rawErrorMessage}`,
    });
    writePsdSetFileLog("error", "套图制作失败", {
      psdSetId,
      commandId: taskId || null,
      dispatchToken: normalizedDispatchToken,
      profileId: normalizedProfileId,
      errorMessage: rawErrorMessage,
      errorCode: error?.code || null,
      errorName: error?.name || null,
      errorStack: error?.stack || null,
      errorDetail: error?.detail || null,
      errorStatus: error?.status || null,
    });
    const infrastructureError = isPhotoshopInfrastructureError(error);
    if (infrastructureError) {
      productionInfrastructureErrorMessage = `PS 自动化连接异常：${rawErrorMessage || "网络连接错误"}`;
      const runtimeErrorMessage = `${productionInfrastructureErrorMessage}，已暂停自动制作`;
      await markPhotoshopRuntimeUnavailable(runtimeErrorMessage).catch(
        (runtimeError) => {
          emitter.emit("log", {
            level: "warn",
            message: `[psd-set] 标记出图服务不可用失败: ${serializeError(runtimeError)}`,
          });
        },
      );
    }

    addProductionLog(
      "制作失败",
      productionInfrastructureErrorMessage || rawErrorMessage || "制作失败",
      "error",
      error?.stack || error?.detail ? JSON.stringify(error?.detail || error?.message) : undefined,
    );

    await syncPsdSetProductionStatus({
      psdSetId,
      status: "failed",
      message:
        productionInfrastructureErrorMessage || rawErrorMessage || "制作失败",
      dispatchToken: normalizedDispatchToken,
      profileId: normalizedProfileId,
      logs: productionLogs,
    });
    emitPsAutomationStatus({
      running: false,
      currentPsSetId: psdSetId,
      profileId: normalizedProfileId,
      dispatchToken: normalizedDispatchToken,
      currentStep:
        productionInfrastructureErrorMessage || rawErrorMessage || "制作失败",
      progress: null,
      lastError:
        productionInfrastructureErrorMessage || rawErrorMessage || "制作失败",
    });

    // 发送失败事件
    emitter.emit("psdSetProgressEnd", {
      psdSetId,
      success: false,
      message:
        productionInfrastructureErrorMessage || rawErrorMessage || "制作失败",
    });
    emitter.emit("toast", {
      color: "error",
      icon: "mdi-alert-circle-outline",
      message: `套图制作失败：${productionInfrastructureErrorMessage || rawErrorMessage || "制作失败"}`,
    });
    productionEndMessage =
      productionInfrastructureErrorMessage || rawErrorMessage || "套图制作失败";

    throw error;
  } finally {
    psdSetConsoleDebug("production.finally.before-reset", {
      psdSetId,
      taskId: taskId || null,
      productionEndMessage,
      productionInfrastructureErrorMessage,
    });
    // 清除制作状态
    isProductionInProgress = false;
    currentProductionTaskId = null;
    currentProductionPsdSetId = null;
    currentProductionDispatchToken = null;
    currentProductionProfileId = null;
    emitPsAutomationStatus({
      running: false,
      progress: null,
      queueCount: 0,
      currentPsSetId: null,
      currentPsSetName: null,
      profileId: null,
      dispatchToken: null,
      currentStep: productionInfrastructureErrorMessage,
      ...(productionInfrastructureErrorMessage
        ? { lastError: productionInfrastructureErrorMessage }
        : {}),
    });
    if (!productionInfrastructureErrorMessage) {
      clearPhotoshopProductionBusyState(productionEndMessage);
      void syncServiceRuntime("photoshop");
    }
    psdSetConsoleDebug("production.finally.after-reset", {
      psdSetId,
      taskId: taskId || null,
      productionEndMessage,
      productionInfrastructureErrorMessage,
    });
  }
}

async function executeLocalServiceCommand(command: ServiceCommandEnvelope) {
  return handleServiceCommand(command);
}

async function getPhotoshopRuntime(): Promise<Partial<ClientServiceStatus>> {
  const lastCheckedAt = new Date().toISOString();
  const isBusy = isProductionInProgress;
  const nativeApi = getNativeApi();
  const previousRuntime: Partial<ClientServiceStatus> =
    clientInfo.services?.["ps-automation"] ||
    clientInfo.services?.photoshop ||
    {};
  const previousPhotoshopReady = !!(
    previousRuntime?.details?.photoshopReady === true ||
    (previousRuntime?.available === true &&
      previousRuntime?.details?.photonReady !== true)
  );
  const previousPhotonReady = previousRuntime?.details?.photonReady === true;
  const previousPhotonInstalled =
    previousRuntime?.details?.photonInstalled === true || previousPhotonReady;
  const previousEngineReady = previousPhotoshopReady || previousPhotonReady;
  const previousEngineLabel = resolveCanvasEngineLabel(
    (previousRuntime?.details || {}) as Record<string, any>,
  );
  const previousConnected = previousRuntime?.connected === true;

  if (!nativeApi) {
    return {
      label: "Photoshop",
      connected: false,
      available: false,
      status: "disconnected",
      state: "offline",
      busy: isBusy,
      currentTaskId: currentProductionTaskId,
      dispatchToken: currentProductionDispatchToken,
      message: "当前为浏览器环境，未注入桌面端出图能力",
      endpoint: "http://localhost:1595",
      lastCheckedAt,
      lastError: null,
      debugAvailable: false,
      supportedCommands: ["refreshRuntime", "health"],
      details: {
        serviceHealthy: false,
        serviceStatus: "offline",
        photoshopRunning: false,
        photoshopReady: false,
        photoshopStatus: "unsupported",
        photonReady: false,
        photonInstalled: false,
        photonStatus: "unsupported",
        engine: null,
        runtime: "browser",
      },
    };
  }

  try {
    const health = await photoshopApi.checkHealth();
    const photonStatus = await probePhotonStatus();
    let psStatus: Awaited<
      ReturnType<typeof photoshopApi.checkPhotoshopStatus>
    > | null = null;
    try {
      psStatus = await photoshopApi.checkPhotoshopStatus(false);
    } catch (psStatusError) {
      // Photon 可用时，PS 状态探测失败不应阻断整条出图链路
      if (photonStatus?.is_available !== true) {
        throw psStatusError;
      }
    }
    photoshopRuntimeProbeFailureCount = 0;
    const photoshopRunning = !!psStatus?.is_running;
    const reportedPhotoshopReady = !!(
      psStatus?.is_available && photoshopRunning
    );
    const photoshopReady = !!(
      reportedPhotoshopReady ||
      (isBusy && photoshopRunning && previousPhotoshopReady)
    );
    const photonReady = photonStatus?.is_available === true;
    const photonInstalled = !!photonStatus?.cli_path || photonReady;
    const available = photoshopReady || photonReady;
    const engine = photoshopReady ? "photoshop" : photonReady ? "photon" : null;
    const engineLabel = resolveCanvasEngineLabel({
      photoshopReady,
      photonReady,
      photonInstalled,
    });

    return {
      label: engineLabel,
      connected: true,
      available,
      status: "connected",
      state: isBusy ? "busy" : available ? "idle" : "connected",
      busy: isBusy,
      currentTaskId: currentProductionTaskId,
      dispatchToken: currentProductionDispatchToken,
      message: isBusy
        ? `正在执行 ${engineLabel} 出图任务`
        : photoshopReady
          ? "出图服务已连接，Photoshop 可执行"
          : photonReady
            ? "出图服务已连接，本机将通过 Photon 引擎出图（未检测到可用的 Photoshop）"
            : photonInstalled
              ? "出图服务已连接，等待 Photon 引擎就绪"
              : photoshopRunning
                ? "出图服务已连接，Photoshop 已启动，等待可执行状态"
                : "出图服务已连接，等待 Photoshop 启动",
      version:
        health.version ||
        psStatus?.connection_test?.version ||
        photonStatus?.version ||
        undefined,
      endpoint: "http://localhost:1595",
      lastCheckedAt,
      lastError: null,
      debugAvailable: true,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "startPhotoshop",
        "stopPhotoshop",
        "restartPhotoshop",
        "processPsdSet",
        "analyzePsd",
        "runtimeAnalyzePsd",
        "debugProcess",
      ],
      details: {
        serviceHealthy: true,
        serviceStatus: "connected",
        photoshopRunning,
        photoshopReady,
        photoshopStatus: isBusy
          ? "busy"
          : photoshopReady
            ? "ready"
            : photoshopRunning
              ? "starting"
              : "stopped",
        photonReady,
        photonInstalled,
        photonStatus: photonReady
          ? "ready"
          : photonInstalled
            ? "not_ready"
            : "unavailable",
        photonVersion: photonStatus?.version || null,
        photonCliPath: photonStatus?.cli_path || null,
        engine,
        rawStatus: psStatus,
        rawPhotoshopReady: reportedPhotoshopReady,
      },
    };
  } catch (error: any) {
    photoshopRuntimeProbeFailureCount += 1;
    const errorMessage = normalizeErrorMessage(error, "出图服务状态检测失败");
    const networkError =
      isPhotoshopInfrastructureError(error) ||
      error?.code === "ECONNREFUSED" ||
      error?.message?.includes("Network Error") ||
      error?.message?.includes("fetch");

    const canUsePreviousReadyState = !!(
      networkError &&
      previousConnected &&
      previousEngineReady &&
      photoshopRuntimeProbeFailureCount < PHOTOSHOP_RUNTIME_FAILURE_GRACE_COUNT
    );
    if (canUsePreviousReadyState) {
      const previousDetails =
        previousRuntime?.details && typeof previousRuntime.details === "object"
          ? previousRuntime.details
          : {};
      return {
        label: previousEngineLabel,
        connected: true,
        available: true,
        status: "connected",
        state: isBusy ? "busy" : "idle",
        busy: isBusy,
        currentTaskId: currentProductionTaskId,
        dispatchToken: currentProductionDispatchToken,
        message: isBusy
          ? `正在执行 ${previousEngineLabel} 出图任务，状态检测暂时未响应`
          : "出图服务已连接，状态检测短暂未响应",
        version: previousRuntime?.version,
        endpoint: previousRuntime?.endpoint || "http://localhost:1595",
        lastCheckedAt,
        lastError: null,
        debugAvailable: true,
        supportedCommands: previousRuntime?.supportedCommands || [
          "refreshRuntime",
          "health",
          "startPhotoshop",
          "stopPhotoshop",
          "restartPhotoshop",
          "processPsdSet",
          "analyzePsd",
          "runtimeAnalyzePsd",
          "debugProcess",
        ],
        details: {
          ...previousDetails,
          serviceHealthy: false,
          serviceStatus: "connected",
          photoshopReady: previousPhotoshopReady,
          photoshopStatus: isBusy
            ? "busy"
            : previousPhotoshopReady
              ? "ready"
              : previousDetails.photoshopStatus,
          photonReady: previousPhotonReady,
          photonInstalled: previousPhotonInstalled,
          transientStatusError: errorMessage,
          transientFailureCount: photoshopRuntimeProbeFailureCount,
        },
      };
    }

    if (networkError && !(isBusy && previousConnected)) {
      return {
        label: previousEngineLabel,
        connected: false,
        available: false,
        status: "disconnected",
        state: "offline",
        busy: false,
        currentTaskId: null,
        message: "出图服务未启动",
        endpoint: "http://localhost:1595",
        lastCheckedAt,
        lastError: null,
        debugAvailable: true,
        supportedCommands: ["refreshRuntime", "health"],
        details: {
          serviceHealthy: false,
          serviceStatus: "offline",
          photoshopRunning: false,
          photoshopReady: false,
          photoshopStatus: "unknown",
          photonReady: false,
          photonInstalled: previousPhotonInstalled,
          photonStatus: "unknown",
        },
      };
    }

    if (isBusy && previousConnected) {
      return {
        label: previousEngineLabel,
        connected: true,
        available: previousEngineReady,
        status: "connected",
        state: "busy",
        busy: true,
        currentTaskId: currentProductionTaskId,
        dispatchToken: currentProductionDispatchToken,
        message: `正在执行 ${previousEngineLabel} 出图任务，状态检测暂时未响应`,
        endpoint: "http://localhost:1595",
        lastCheckedAt,
        lastError: errorMessage,
        debugAvailable: true,
        supportedCommands: previousRuntime?.supportedCommands || [
          "refreshRuntime",
          "health",
          "startPhotoshop",
          "stopPhotoshop",
          "restartPhotoshop",
          "processPsdSet",
          "analyzePsd",
          "runtimeAnalyzePsd",
          "debugProcess",
        ],
        details: {
          ...(previousRuntime?.details || {}),
          serviceHealthy: false,
          serviceStatus: "connected",
          photoshopReady: previousPhotoshopReady,
          photoshopStatus: "busy",
          photonReady: previousPhotonReady,
          photonInstalled: previousPhotonInstalled,
          transientStatusError: errorMessage,
        },
      };
    }

    return {
      label: previousEngineLabel,
      connected: false,
      available: false,
      status: "error",
      state: "error",
      busy: false,
      currentTaskId: null,
      message: errorMessage || "出图服务异常",
      endpoint: "http://localhost:1595",
      lastCheckedAt,
      lastError: errorMessage || "出图服务异常",
      debugAvailable: true,
      supportedCommands: ["refreshRuntime", "health"],
      details: {
        serviceHealthy: false,
        serviceStatus: "error",
        photoshopRunning: false,
        photoshopReady: false,
        photoshopStatus: "unknown",
        photonReady: false,
        photonInstalled: previousPhotonInstalled,
        photonStatus: "unknown",
      },
    };
  }
}

async function getUploaderRuntime(): Promise<Partial<ClientServiceStatus>> {
  const checkedAt = new Date().toISOString();
  const capabilitySummary = buildPublishTaskCapabilitySummary();
  const profilesResponse = await getCachedUploaderProfiles().catch(
    () => EMPTY_UPLOADER_PROFILES_RESPONSE,
  );
  const profileItems = Array.isArray(profilesResponse?.data?.items)
    ? profilesResponse.data.items
    : [];
  const activeProfile =
    profileItems.find(
      (item) =>
        item?.isActive === true ||
        item?.id === profilesResponse?.data?.activeProfileId,
    ) || null;
  const resolveActiveProfile = (profileId?: string | null) => {
    const normalizedProfileId = String(profileId || "").trim();
    return (
      activeProfile ||
      (normalizedProfileId
        ? profileItems.find((item) => item?.id === normalizedProfileId) || null
        : null)
    );
  };
  const executionSnapshot = buildBrowserAutomationExecutionSnapshot();
  const status = await checkUploaderStatus();
  if (!status.connected) {
    const resolvedActiveProfile = resolveActiveProfile(
      profilesResponse?.data?.activeProfileId || null,
    );
    return buildBrowserAutomationRuntimePatch({
      label: "浏览器自动化",
      connected: false,
      available: false,
      status: "disconnected",
      state: "offline",
      busy: false,
      message: "自动化服务未启动",
      version: status.apiInfo?.version,
      endpoint: "ipc://auto-browser",
      lastCheckedAt: checkedAt,
      lastError: status.message ?? null,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "connect",
        "close",
        "forceClose",
        "getPages",
        "listProfiles",
        "getProfileDetail",
        "createProfile",
        "updateProfile",
        "deleteProfile",
        "switchProfile",
        "executePublishTask",
        "stopPublishTask",
        "getEcomCollectCapabilities",
        "ecomSelectionSupplyMatchRun",
        "setAutoDispatch",
      ],
      supportedTaskTypes: capabilitySummary.map((item) => item.taskType),
      autoDispatchEnabled: browserAutomationDispatchState.autoDispatchEnabled,
      details: {
        browserConnected: false,
        pageCount: 0,
        serviceMessage: status.message ?? null,
        autoDispatchEnabled: browserAutomationDispatchState.autoDispatchEnabled,
        manualClosed: browserAutomationDispatchState.manualClosed,
        capabilities: capabilitySummary,
        profiles: profileItems,
        instances: buildBrowserAutomationProfileInstances(profileItems, null),
        availableProfileIds: [],
        runningProfileIds: executionSnapshot.items
          .filter((item) => item.running && item.profileId)
          .map((item) => String(item.profileId || "").trim())
          .filter(Boolean),
        activeProfileId: profilesResponse?.data?.activeProfileId || null,
        activeProfile: resolvedActiveProfile,
        loginSummary:
          resolvedActiveProfile?.loginSummary &&
          typeof resolvedActiveProfile.loginSummary === "object"
            ? resolvedActiveProfile.loginSummary
            : null,
        activeProfileLoginSummary:
          resolvedActiveProfile?.loginSummary &&
          typeof resolvedActiveProfile.loginSummary === "object"
            ? resolvedActiveProfile.loginSummary
            : null,
        profilesRootDir: profilesResponse?.data?.profilesRootDir || null,
        workspaceDir: profilesResponse?.data?.workspaceDir || null,
      },
    });
  }

  const activeProfileId =
    profilesResponse?.data?.activeProfileId ||
    browserAutomationExecutionState.profileId ||
    null;
  const health = await checkUploaderBrowserHealth({
    reconnect: false,
    profileId: activeProfileId,
  });
  let browser = await getUploaderBrowserStatus();
  const available = browser.success && isUploaderBrowserReady(browser.data);
  const browserData = browser.data;
  const browserMessage =
    browser.message ||
    health.message ||
    browserData?.lastError ||
    browserData?.localBrowser?.message ||
    null;
  const profileInstances = buildBrowserAutomationProfileInstances(
    profileItems,
    (browserData as Record<string, any> | undefined) || null,
  );
  const resolvedActiveProfile = resolveActiveProfile(
    browserData?.connection?.activeProfileId ||
      profilesResponse?.data?.activeProfileId ||
      null,
  );
  return buildBrowserAutomationRuntimePatch({
    label: "浏览器自动化",
    connected: true,
    available,
    status: "connected",
    state: available ? "idle" : browser.success ? "offline" : "error",
    busy: browserAutomationExecutionState.running,
    message: available
      ? "自动化服务与浏览器实例已连接"
      : browserMessage || "自动化服务已启动，但浏览器实例未就绪",
    version: status.apiInfo?.version,
    endpoint: "ipc://auto-browser",
    lastCheckedAt: checkedAt,
    lastError: available ? null : browserMessage,
    supportedCommands: [
      "refreshRuntime",
      "health",
      "connect",
      "close",
      "forceClose",
      "getPages",
      "getTasks",
      "getTaskDetail",
      "getTaskLogs",
      "listProfiles",
      "getProfileDetail",
      "createProfile",
      "updateProfile",
      "deleteProfile",
      "switchProfile",
      "getPlatforms",
      "getEcomCollectCapabilities",
      "getLoginStatus",
      "publish",
      "executePublishTask",
      "stopPublishTask",
      "ecomCollectRun",
      "ecomSelectionSupplyMatchRun",
      "setAutoDispatch",
    ],
    supportedTaskTypes: buildBrowserAutomationSupportedTaskTypes(
      uploaderEcomCollectCapabilityCache.data,
    ),
    autoDispatchEnabled: browserAutomationDispatchState.autoDispatchEnabled,
    details: {
      browserConnected: !!browserData?.isConnected,
      hasInstance: !!browserData?.hasInstance,
      pageCount: browserData?.pageCount ?? 0,
      localBrowser: browserData?.localBrowser ?? null,
      lastActivity: browserData?.lastActivity ?? null,
      connection: browserData?.connection ?? null,
      pages: Array.isArray(browserData?.pages) ? browserData?.pages : [],
      profiles: profileItems,
      instances: profileInstances,
      availableProfileIds: profileInstances
        .filter((item) => item.available)
        .map((item) => item.profileId),
      runningProfileIds: profileInstances
        .filter((item) => item.busy)
        .map((item) => item.profileId),
      activeProfileId:
        browserData?.connection?.activeProfileId ||
        profilesResponse?.data?.activeProfileId ||
        null,
      activeProfile: resolvedActiveProfile,
      loginSummary:
        resolvedActiveProfile?.loginSummary &&
        typeof resolvedActiveProfile.loginSummary === "object"
          ? resolvedActiveProfile.loginSummary
          : null,
      activeProfileLoginSummary:
        resolvedActiveProfile?.loginSummary &&
        typeof resolvedActiveProfile.loginSummary === "object"
          ? resolvedActiveProfile.loginSummary
          : null,
      profilesRootDir: profilesResponse?.data?.profilesRootDir || null,
      workspaceDir: profilesResponse?.data?.workspaceDir || null,
      autoDispatchEnabled: browserAutomationDispatchState.autoDispatchEnabled,
      manualClosed: browserAutomationDispatchState.manualClosed,
      capabilities: capabilitySummary,
    },
  });
}

async function getLocalServiceRuntime(): Promise<Partial<ClientServiceStatus>> {
  const nativeApi = getNativeApi();

  if (!nativeApi?.checkLocalServiceStatus) {
    return {
      label: "本地服务",
      connected: false,
      available: false,
      status: "disconnected",
      state: "offline",
      busy: false,
      message: "当前为浏览器环境，未注入桌面端本地服务能力",
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
      supportedCommands: ["refreshRuntime", "health"],
    };
  }

  const status = await nativeApi.checkLocalServiceStatus();
  return {
    label: "本地服务",
    connected: !!status?.running,
    available: !!status?.running,
    status: status?.running ? "connected" : "disconnected",
    state: status?.running ? "idle" : "offline",
    busy: false,
    message: status?.running ? "1519 本地服务可用" : "1519 本地服务未启动",
    lastCheckedAt: new Date().toISOString(),
    lastError: null,
    supportedCommands: ["refreshRuntime", "health"],
  };
}

async function getGoogleArtRuntime(): Promise<Partial<ClientServiceStatus>> {
  const nativeApi = getNativeApi();

  if (!nativeApi?.getGoogleArtStatus) {
    return {
      label: "Google Art",
      connected: false,
      available: false,
      status: "disconnected",
      state: "offline",
      busy: false,
      message: "当前为浏览器环境，未注入桌面端 Google Art 能力",
      endpoint: "",
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
      supportedCommands: ["refreshRuntime", "health"],
      details: {
        platform: null,
        platformName: null,
        binaryExists: false,
        binaryPath: null,
        siteUrl: null,
        siteAvailable: false,
        siteStatus: null,
        siteLatencyMs: null,
        siteCheckedAt: null,
        siteError: null,
        supported: false,
        runtime: "browser",
      },
    };
  }

  // 只要 nativeApi 存在就报告可用，实际连通性在调用时检查
  const status = nativeApi?.getGoogleArtStatus ? await nativeApi.getGoogleArtStatus().catch(() => null) : null;
  const connected = true;
  const available = true;

  return {
    label: "Google Art",
    connected,
    available,
    status: "connected",
    state: "idle",
    busy: false,
    message: status?.message || "Google Art 可用",
    endpoint: status?.binaryPath || "",
    lastCheckedAt: new Date().toISOString(),
    lastError: null,
    supportedCommands: ["refreshRuntime", "health", "getZooms", "sync"],
    details: {
      platform: status?.platform || null,
      platformName: status?.platformName || null,
      binaryExists: !!status?.binaryExists,
      binaryPath: status?.binaryPath || null,
      siteUrl: status?.siteUrl || null,
      siteAvailable: status?.siteAvailable ?? null,
      siteStatus: status?.siteStatus ?? null,
      siteLatencyMs: status?.siteLatencyMs ?? null,
      siteCheckedAt: status?.siteCheckedAt || null,
      siteError: status?.siteError || null,
      supported: !!status?.supported,
    },
  };
}

function registerBuiltInLocalServices() {
  if (localServiceHandlers.size > 0) {
    return;
  }

  registerLocalService({
    key: "client-agent",
    pluginKey: "client-agent",
    label: "客户端 Agent",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      const getRuntimeStatus = nativeApi?.agent?.getRuntimeStatus;
      if (typeof getRuntimeStatus !== "function") {
        return {
          label: "客户端 Agent",
          status: "unavailable",
          state: "offline",
          available: false,
          connected: false,
          message: "未检测到客户端 Agent 运行时",
        };
      }
      try {
        const runtime = await getRuntimeStatus();
        const enabled = Boolean(runtime?.enabled);
        const activeCount = Number(runtime?.activeCount || 0);
        const queuedCount = Number(runtime?.queuedCount || 0);
        const maxConcurrency = Number(runtime?.maxConcurrency || 4);
        const model = String(runtime?.model || "");
        const state = !enabled
          ? "disabled"
          : activeCount > 0
            ? "running"
            : "idle";
        const message = !enabled
          ? "未绑定客户端 Agent 模型"
          : activeCount > 0
            ? `${model || "已就绪"} · 并发 ${activeCount}/${maxConcurrency}${queuedCount > 0 ? `（排队 ${queuedCount}）` : ""}`
            : `${model || "已就绪"} · 空闲（支持 ${maxConcurrency} 并发）`;
        return {
          label: "客户端 Agent",
          status: enabled ? "ready" : "disabled",
          state,
          available: enabled,
          connected: enabled,
          message,
          details: runtime,
        };
      } catch (err: any) {
        return {
          label: "客户端 Agent",
          status: "error",
          state: "error",
          available: false,
          connected: false,
          message: err?.message || "读取客户端 Agent 状态失败",
        };
      }
    },
  });

  registerLocalService({
    key: "mediaCollect",
    pluginKey: "media-collect",
    label: "媒体采集",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi();
      const hasMediaCollectApi =
        !!nativeApi?.mediaCollectSearch && !!nativeApi?.mediaCollectImport;

      return {
        label: "媒体采集",
        connected: true,
        available: hasMediaCollectApi,
        status: hasMediaCollectApi ? "connected" : "disconnected",
        state: hasMediaCollectApi ? "idle" : "offline",
        busy: false,
        message: hasMediaCollectApi
          ? "媒体采集服务可用"
          : "当前环境未注入桌面端媒体采集能力",
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: ["refreshRuntime", "health", "search", "import"],
        details: {
          runtime: "desktop",
          sources: [
            "wikimedia",
            "internet-archive",
            "openverse",
            "nappy",
            "pexels",
            "magnific",
          ],
        },
      };
    },
    execute: async (command) => {
      const nativeApi = getNativeApi() as any;
      const action = command.action;

      if (action === "search") {
        if (!nativeApi?.mediaCollectSearch) {
          throw new Error("当前环境未注入桌面端媒体搜索能力");
        }
        const result = await nativeApi.mediaCollectSearch(command.payload || {});
        if (!result?.ok) {
          throw new Error(result?.msg || "媒体搜索失败");
        }
        return {
          success: true,
          message: `搜索完成: ${result.data?.items?.length || 0} 条`,
          data: result.data,
        };
      }

      if (action === "import") {
        if (!nativeApi?.mediaCollectImport) {
          throw new Error("当前环境未注入桌面端媒体导入能力");
        }
        const result = await nativeApi.mediaCollectImport(command.payload || {});
        if (!result?.ok) {
          throw new Error(result?.msg || "媒体导入失败");
        }
        return {
          success: true,
          message: `导入完成: 成功 ${result.data?.success || 0} 个，失败 ${result.data?.failed || 0} 个`,
          data: result.data,
        };
      }

      if (action === "providers") {
        if (!nativeApi?.mediaCollectGetProviders) {
          throw new Error("当前环境未注入桌面端媒体采集源能力");
        }
        const result = await nativeApi.mediaCollectGetProviders();
        if (!result?.ok) {
          throw new Error(result?.msg || "获取媒体采集源失败");
        }
        return {
          success: true,
          message: "媒体采集源已读取",
          data: result.data,
        };
      }

      throw new Error(`未实现的媒体采集命令: ${action}`);
    },
  });

  const internetArchiveService = {
    key: "internet-archive",
    pluginKey: "internet-archive",
    label: "Internet Archive",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      const hasMediaCollectApi = !!nativeApi?.mediaCollectSearch;

      return {
        label: "Internet Archive",
        connected: true,
        available: hasMediaCollectApi,
        status: hasMediaCollectApi ? "connected" : "disconnected",
        state: hasMediaCollectApi ? "idle" : "offline",
        busy: false,
        message: hasMediaCollectApi
          ? "Internet Archive 采集服务可用"
          : "当前环境未注入桌面端 Internet Archive 采集能力",
        endpoint: "https://archive.org/",
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: ["refreshRuntime", "health", "search", "import"],
        details: {
          runtime: "desktop",
          source: "internet-archive",
        },
      };
    },
    execute: async (command) => {
      const mediaCollectHandler = localServiceHandlers.get("media-collect");
      if (!mediaCollectHandler?.execute) {
        throw new Error("当前环境未注入桌面端媒体采集能力");
      }
      return mediaCollectHandler.execute({
        ...command,
        action: command.action,
        payload: {
          ...command.payload,
          source: "internet-archive",
        },
      });
    },
  };
  registerLocalService(internetArchiveService);

  registerLocalService({
    key: "fileDownload",
    pluginKey: "file-download",
    label: "文件下载",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi();
      const hasDownloadApi = !!nativeApi?.downloadFile;

      return {
        label: "文件下载",
        connected: true,
        available: hasDownloadApi,
        status: hasDownloadApi ? "connected" : "disconnected",
        state: hasDownloadApi ? "idle" : "offline",
        busy: false,
        message: hasDownloadApi
          ? "文件下载服务可用"
          : "当前环境未注入桌面端文件下载能力",
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "download-file",
          "check-file-downloaded",
        ],
      };
    },
    execute: async (command) => {
      if (command.action === "download-file") {
        const url = command.payload?.url;
        const nativeApi = getNativeApi();

        if (!url) {
          throw new Error("缺少文件 URL");
        }
        if (!nativeApi?.downloadFile) {
          throw new Error("当前环境未注入桌面端文件下载能力");
        }

        const result = await nativeApi.downloadFile(url);
        await syncServiceRuntime("file-download");

        return {
          success: !!result?.success,
          message:
            result?.message || (result?.success ? "下载完成" : "下载失败"),
          data: {
            filePath: result?.filePath,
            fileSize: result?.fileSize,
            cacheKey: result?.cacheKey,
            skipped: result?.skipped,
          },
        };
      }

      if (command.action === "check-file-downloaded") {
        const url = command.payload?.url;
        const nativeApi = getNativeApi();

        if (!url) {
          throw new Error("缺少文件 URL");
        }
        if (!nativeApi?.checkFileDownloaded) {
          throw new Error("当前环境未注入桌面端文件下载能力");
        }

        const result = await nativeApi.checkFileDownloaded(url);
        await syncServiceRuntime("file-download");

        return {
          success: true,
          message: result?.found ? "文件已缓存" : "文件未缓存",
          data: {
            found: result?.found,
            filePath: result?.filePath,
            fileSize: result?.fileSize,
            cacheKey: result?.cacheKey,
          },
        };
      }

      throw new Error(`未支持的文件下载命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "photoshop",
    pluginKey: "ps-automation",
    label: "Photoshop",
    getRuntime: getPhotoshopRuntime,
    execute: async (command) => {
      if (command.action === "processPsdSet") {
        const psdSetId = command.payload?.psdSetId;
        const dispatchToken = String(
          command.payload?.dispatchToken ||
            command.command?.payload?.dispatchToken ||
            "",
        ).trim();
        const profileId =
          String(
            command.payload?.profileId ||
              command.command?.payload?.profileId ||
              "",
          ).trim() || null;
        psdSetConsoleDebug("service-command.processPsdSet.start", {
          psdSetId: psdSetId || null,
          commandId: command.commandId || null,
          dispatchToken: dispatchToken || null,
          profileId,
        });
        if (!psdSetId) {
          throw new Error("缺少 psdSetId");
        }
        if (isProductionInProgress) {
          const incomingCommandId = String(command.commandId || "").trim();
          const currentTaskId = String(currentProductionTaskId || "").trim();
          const currentPsdSetId = String(
            currentProductionPsdSetId || "",
          ).trim();
          const isSameProduction = !!(
            (currentPsdSetId && currentPsdSetId === psdSetId) ||
            (incomingCommandId &&
              currentTaskId &&
              incomingCommandId === currentTaskId)
          );

          if (isSameProduction) {
            writePsdSetFileLog("info", "忽略重复套图制作指令", {
              psdSetId,
              commandId: incomingCommandId || null,
              currentTaskId: currentTaskId || null,
              dispatchToken: dispatchToken || null,
              profileId,
            });
            psdSetConsoleDebug("service-command.processPsdSet.duplicate", {
              psdSetId,
              commandId: incomingCommandId || null,
              currentTaskId: currentTaskId || null,
              dispatchToken: dispatchToken || null,
              profileId,
            });
            return {
              success: true,
              message: "该套图正在制作中，已忽略重复指令",
              data: {
                psdSetId,
                duplicate: true,
                currentPsdSetId: currentPsdSetId || psdSetId,
              },
            };
          }

          if (socket?.connected) {
            socket.emit("production-status", {
              psdSetId,
              status: "pending",
              message: "客户端正在制作其他套图，等待重新调度",
              dispatchToken: dispatchToken || undefined,
              profileId: profileId || undefined,
              clientId: identity.clientId,
              machineCode: identity.machineCode,
              assignedClientId: identity.clientId,
              assignedMachineCode: identity.machineCode,
              busyPsdSetId: currentPsdSetId || null,
              busyTaskId: currentTaskId || null,
            });
          }
          psdSetConsoleDebug(
            "service-command.processPsdSet.busy",
            {
              psdSetId,
              commandId: command.commandId || null,
              dispatchToken: dispatchToken || null,
              profileId,
              busyPsdSetId: currentPsdSetId || null,
              busyTaskId: currentTaskId || null,
            },
            "warn",
          );

          return {
            success: false,
            message: "客户端正在制作其他套图，请稍后重试",
            data: {
              psdSetId,
              busyPsdSetId: currentPsdSetId || null,
              busyTaskId: currentTaskId || null,
            },
          };
        }
        await handlePsdSetProduction(
          psdSetId,
          command.commandId,
          dispatchToken || null,
          profileId,
        );
        psdSetConsoleDebug("service-command.processPsdSet.done", {
          psdSetId,
          commandId: command.commandId || null,
          dispatchToken: dispatchToken || null,
          profileId,
        });
        return {
          success: true,
          message: "套图制作完成",
          data: { psdSetId, dispatchToken: dispatchToken || null, profileId },
        };
      }

      if (command.action === "analyzePsd") {
        const psdPath = command.payload?.psdPath;
        if (!psdPath) {
          throw new Error("缺少 psdPath");
        }
        const data = await photoshopApi.analyzePsd(psdPath);
        return {
          success: true,
          message: "PSD 分析完成",
          data,
        };
      }

      if (command.action === "runtimeAnalyzePsd") {
        const psdPath = command.payload?.psdPath;
        if (!psdPath) {
          throw new Error("缺少 psdPath");
        }
        const data = await photoshopApi.analyzePsdRuntime(psdPath);
        return {
          success: true,
          message: "PSD 运行时分析完成",
          data,
        };
      }

      if (command.action === "debugProcess") {
        const request = command.payload?.request;
        if (!request) {
          throw new Error("缺少调试请求参数");
        }
        const workspaceDir = await (window.api as any).getWorkspaceDirectory();
        const psdTestExportDir = buildPsdTestExportDir(workspaceDir);
        if (!psdTestExportDir) {
          throw new Error("工作目录未设置，无法生成 PSD 调试导出目录");
        }
        const reqRotationInfo = request.smart_objects
          ? request.smart_objects.map((so: any, i: number) => `槽位[${i + 1}]: 旋转=${so.rotation ?? 0}°`).join("; ")
          : `旋转=${request.rotation ?? 0}°`;
        writePsdSetFileLog("info", `[debugProcess] 收到调试处理指令，旋转参数: ${reqRotationInfo}`, {
          psdPath: request.psd_path,
          smartObjects: request.smart_objects,
        });
        emitter.emit("log", {
          level: "info",
          message: `[debugProcess] 🔄 调试处理旋转参数: ${reqRotationInfo}`,
        });
        const data = await photoshopApi.processPsd({
          ...request,
          engine: resolveProductionEngine((request as any)?.engine),
          export_dir: psdTestExportDir,
        });
        return {
          success: data.success,
          message: data.message,
          data,
        };
      }

      const photoshopControlActions = new Set([
        "startPhotoshop",
        "stopPhotoshop",
        "restartPhotoshop",
      ]);
      if (
        photoshopControlActions.has(String(command.action || "")) &&
        isPhotonEngineReady() &&
        !isPhotoshopEngineReady()
      ) {
        // Photon 引擎无需启动 Photoshop 进程，避免在未安装 PS 的机器上报错
        return {
          success: true,
          message: "当前客户端使用 Photon 引擎，无需操作 Photoshop",
          data: { skipped: true, engine: "photon" },
        };
      }

      if (command.action === "startPhotoshop") {
        const timeout = Math.max(5, Number(command.payload?.timeout) || 30);
        const result = await photoshopApi.startPhotoshop(timeout);
        const runtime = await syncServiceRuntime("photoshop");
        return {
          success: !!result.success,
          message:
            result.message ||
            (result.success ? "Photoshop 已启动" : "启动 Photoshop 失败"),
          data: {
            result,
            runtime,
          },
        };
      }

      if (command.action === "stopPhotoshop") {
        const force = !!command.payload?.force;
        const result = await photoshopApi.stopPhotoshop(force);
        const runtime = await syncServiceRuntime("photoshop");
        return {
          success: !!result.success,
          message:
            result.message ||
            (result.success ? "Photoshop 已关闭" : "关闭 Photoshop 失败"),
          data: {
            result,
            runtime,
          },
        };
      }

      if (command.action === "restartPhotoshop") {
        const timeout = Math.max(5, Number(command.payload?.timeout) || 30);
        const result = await photoshopApi.restartPhotoshop(timeout);
        const runtime = await syncServiceRuntime("photoshop");
        return {
          success: !!result.success,
          message:
            result.message ||
            (result.success ? "Photoshop 已重启" : "重启 Photoshop 失败"),
          data: {
            result,
            runtime,
          },
        };
      }

      throw new Error(`未实现的 Photoshop 命令: ${command.action}`);
    },
  });

/**
 * 抖店商机中心采集：用 Playwright page.route 旁路拦截页面自己发的 API 请求。
 * 页面正常 reload → 自己发请求（带完整风控参数）→ Playwright 旁路捕获响应。
 * 绝不自己发请求，不会被风控拦截。
 */

registerLocalService({
  key: "uploader",
  pluginKey: "browser-automation",
  label: "浏览器自动化",
  getRuntime: getUploaderRuntime,
  execute: async (command) => {
    const action = command.action;

    if (action === "checkStatus") {
      const runtime = await syncServiceRuntime("uploader");
      return {
        success: !!runtime,
        message: runtime?.message || "浏览器自动化状态已刷新",
        data: runtime,
      };
    }

    if (action === "connect") {
        setBrowserAutomationManualClosed(false, "connect-command");
        logger.info("[browser-automation] opening browser", {
          action,
          source: command.commandId ? "service-command" : "local-ui",
          commandId: command.commandId,
        });
        const response = await connectUploaderBrowser(command.payload || {});
        const runtime = await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "浏览器实例已连接" : "浏览器连接失败"),
          data: {
            result: response.data ?? null,
            runtime,
          },
        };
      }

      if (action === "close") {
        const response = await closeUploaderBrowser(
          String(command.payload?.profileId || "").trim() || undefined,
        );
        if (response.success) {
          setBrowserAutomationManualClosed(true, "close-command");
        }
        const runtime = await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "浏览器实例已关闭" : "关闭浏览器失败"),
          data: {
            runtime,
          },
        };
      }

      if (action === "focus") {
        const response = await focusUploaderBrowser(
          String(command.payload?.profileId || "").trim() || undefined,
        );
        const runtime = await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "浏览器窗口已聚焦" : "聚焦浏览器失败"),
          data: {
            result: response.data ?? null,
            runtime,
          },
        };
      }

      if (action === "forceClose") {
        const response = await forceCloseUploaderBrowser(
          Number(command.payload?.port) || 9222,
        );
        const runtime = await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "浏览器进程已强制关闭" : "强制关闭浏览器失败"),
          data: {
            result: response.data ?? null,
            runtime,
          },
        };
      }

      if (action === "getPages") {
        const response = await getUploaderBrowserPages(
          String(command.payload?.profileId || "").trim() || undefined,
        );
        let runtime = await syncServiceRuntime("uploader");
        if (response.success) {
          runtime = updateServiceStatus(
            "uploader",
            {
              details: {
                ...(runtime?.details || {}),
                pageCount: Array.isArray(response.data)
                  ? response.data.length
                  : (runtime?.details?.pageCount ?? 0),
              },
            },
            { emitClientInfo: false },
          );
          await emitServiceRuntime("uploader", runtime);
        }
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "页面列表已更新" : "获取页面列表失败"),
          data: {
            pages: response.data ?? [],
            runtime,
            errorDetail: response.errorDetail ?? null,
          },
        };
      }

      if (action === "debug") {
        const response = await executeUploaderBrowserDebug(
          command.payload || {},
        );
        const runtime = await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "调试命令已执行" : "调试命令执行失败"),
          data: {
            ...(response.data || {}),
            errorDetail: response.errorDetail ?? null,
            runtime,
          },
        };
      }

      // ============ 抖店商机关联（全逻辑与 AI 在客户端主进程执行） ============
      const DOUDIAN_ACTION_CAPABILITY: Record<string, string> = {
        doudianProductList: "listProducts",
        doudianAssociatePlan: "planAssociate",
        doudianAssociateExecute: "executeAssociate",
        doudianRunnerStart: "runnerStart",
        doudianRunnerStop: "runnerStop",
        doudianRunnerStatus: "runnerStatus",
        doudianRunnerAuditSync: "runnerAuditSync",
        doudianLedger: "ledger",
        doudianBlacklist: "blacklist",
      };
      if (DOUDIAN_ACTION_CAPABILITY[action]) {
        const capName = DOUDIAN_ACTION_CAPABILITY[action];
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.executeCapability) {
          return {
            success: false,
            message: "当前客户端未注入本地能力执行桥接",
          };
        }
        const capRes = await nativeApi.executeCapability(
          "doudian",
          capName,
          command.payload || {},
        );
        if (!capRes?.success) {
          return {
            success: false,
            message: capRes?.error || capRes?.message || `执行 ${action} 失败`,
          };
        }
        return {
          success: true,
          message: "执行成功",
          data: capRes.data,
        };
      }

      // ============ 抖店商机搜索（页面驱动：打开搜索页 → 旁路拦截列表请求） ============
      if (action === "doudianSearchCollect" || action === "doudian-search-collect") {
        const runDoudianSearchCollect = async (): Promise<any> => {
          const keyword = String(command.payload?.keyword || "").trim();
          const pageNo = Number(command.payload?.page) || 1;
          const pageSize = Number(command.payload?.pageSize) || 32;
          const profileId = String(command.payload?.profileId || "").trim() || undefined;

          if (!keyword) {
            throw new Error("缺少 keyword 参数");
          }

          // 1. 找 uploader 浏览器页面（只为借用 context 的登录 cookie）
          let pagesRes = await getUploaderBrowserPages(profileId);
          if (!pagesRes?.success) {
            logger.info("[doudian-search] uploader browser not ready, connecting...");
            const connectRes = await Promise.race([
              connectUploaderBrowser(profileId ? { profileId } : {}),
              new Promise<any>((resolve) =>
                setTimeout(
                  () =>
                    resolve({
                      success: false,
                      message: "启动浏览器环境超时（15 秒），请确认客户端正在运行",
                    }),
                  15_000,
                ),
              ),
            ]);
            if (!connectRes?.success) {
              return {
                success: false,
                message: `启动浏览器环境失败（${connectRes?.message || "未知原因"}）`,
              };
            }
            await new Promise((r) => setTimeout(r, 3000));
            pagesRes = await getUploaderBrowserPages(profileId);
          }
          if (!pagesRes?.success) {
            return {
              success: false,
              message: `无法获取浏览器页面（${pagesRes?.message || "未知原因"}）`,
            };
          }

          let pages: any[] = pagesRes.data || [];
          let targetPage: any =
            pages.find((p: any) => String(p?.url || "").includes("jinritemai.com")) ||
            pages.find((p: any) => String(p?.url || "").startsWith("http")) ||
            pages[0];
          if (!targetPage) {
            await openUploaderLink(
              "https://fxg.jinritemai.com/ffa/mshop/homepage/index",
              profileId,
            ).catch(() => undefined);
            await new Promise((r) => setTimeout(r, 2500));
            pagesRes = await getUploaderBrowserPages(profileId);
            pages = pagesRes?.data || [];
            targetPage =
              pages.find((p: any) => String(p?.url || "").includes("jinritemai.com")) ||
              pages.find((p: any) => String(p?.url || "").startsWith("http")) ||
              pages[0];
          }
          if (!targetPage) {
            return {
              success: false,
              message: `所选浏览器环境里没有可用页面，请在该环境的浏览器里打开抖店后台（fxg.jinritemai.com）`,
            };
          }
          const rawIdx = targetPage.pageIndex ?? targetPage.index;
          const pageIndex = Number.isFinite(Number(rawIdx)) ? Number(rawIdx) : 0;

          // 2. 打开搜索页，旁路拦截页面自己发的列表请求（带完整登录态）
          const script = `
const captured = [];
const handler = async (route) => {
  const req = route.request();
  const url = req.url();
  let reqBody = null;
  try { reqBody = req.postDataJSON(); } catch (e) {}
  const response = await route.fetch();
  let body = null;
  try { body = await response.json(); } catch (e) { try { body = await response.text(); } catch (e2) {} }
  captured.push({ url, method: req.method(), reqBody, status: response.status(), body });
  await route.fulfill({ response });
};
await page.route('**/api/commop/business_chance_center/**', handler);
let finalUrl = '';
try {
  await page.goto('https://fxg.jinritemai.com/ffa/bu/NewBusinessCenter/search?clueId=${encodeURIComponent(keyword)}', { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
  finalUrl = page.url();
  for (let i = 0; i < 24; i++) {
    await page.waitForTimeout(500);
    if (captured.some((c) => String(c.url).includes('clue/mixed/real_time_list'))) break;
  }
} finally {
  await page.unroute('**/api/commop/business_chance_center/**', handler).catch(() => {});
}
return { captured, finalUrl };
`;

          logger.info("[doudian-search] opening search page", { keyword, page: pageNo });

          const debugRes = await executeUploaderBrowserDebug({
            action: "playwright",
            profileId: String(targetPage.profileId || profileId || "").trim() || undefined,
            pageIndex,
            expression: script,
            timeout: 45_000,
          });

          if (!debugRes?.success) {
            const errDetail: any = (debugRes as any)?.errorDetail || {};
            return {
              success: false,
              message: `商机搜索请求失败: ${debugRes?.message || "未知原因"}${errDetail.rawMessage ? ` | 原始错误: ${errDetail.rawMessage}` : ""}`,
              data: { errorDetail: errDetail },
            };
          }

          const debugData = (debugRes as any)?.data || {};
          const payload = debugData?.result?.value ?? debugData?.value ?? null;
          const captured: any[] = Array.isArray(payload?.captured) ? payload.captured : [];
          const finalUrl = String(payload?.finalUrl || "");

          if (finalUrl.includes("login")) {
            return {
              success: false,
              message: "打开搜索页后跳到了登录页。请先在所选浏览器环境里登录抖店后台（fxg.jinritemai.com）",
              data: { finalUrl },
            };
          }

          const matched = captured.find((c: any) => String(c?.url || "").includes("clue/mixed/real_time_list"));
          if (!matched) {
            const allPaths = captured.map((c: any) => {
              try { return new URL(String(c?.url || "")).pathname; } catch { return String(c?.url || "").slice(-70); }
            });
            return {
              success: false,
              message: `页面未发起搜索数据请求。捕获 ${captured.length} 个请求: ${allPaths.slice(0, 10).join(" | ")}`,
              data: { capturedPaths: allPaths },
            };
          }

          const apiJson = matched.body;
          if (!apiJson || typeof apiJson !== "object") {
            return {
              success: false,
              message: "搜索接口返回异常：非 JSON 响应",
              data: { raw: apiJson },
            };
          }

          const apiCode = apiJson.code;
          if (Number(apiCode) !== 0) {
            const msg = String(apiJson.msg || apiJson.message || "-");
            return {
              success: false,
              message:
                Number(apiCode) === 10008 || msg.includes("登录")
                  ? `抖店登录已失效（${msg}）。请在所选浏览器环境里重新登录抖店后台（fxg.jinritemai.com）后再采集`
                  : `抖店接口返回异常 code=${apiCode} msg=${msg}`,
              data: { _debug: { reqBody: matched.reqBody, raw: apiJson } },
            };
          }

          const mixed = apiJson?.data?.mixed_clue_data || {};
          const list: any[] = Array.isArray(mixed.clue_list) ? mixed.clue_list : [];
          const count = Number(mixed.total ?? list.length);

          if (!list.length) {
            logger.warn("[doudian-search] empty result", { keyword, page: pageNo });
          }
          logger.info("[doudian-search] result", { length: list.length, total: count });

          return {
            success: true,
            message: `搜索成功: ${list.length} 条${count !== list.length ? `（共 ${count} 条）` : ""}`,
            data: {
              keyword,
              page: pageNo,
              pageSize,
              data: list,
              count,
              error: "",
              _debug: {
                api_code: apiCode,
                status: matched.status,
                reqBody: matched.reqBody,
                raw: apiJson,
              },
            },
          };
        };
        return await Promise.race([
          runDoudianSearchCollect(),
          new Promise<any>((resolve) =>
            setTimeout(
              () =>
                resolve({
                  success: false,
                  message: "商机搜索执行超时（72 秒），请稍后重试",
                }),
              72_000,
            ),
          ),
        ]);
      }

      // ============ 抖店商机采集（页面驱动：双通道 + 类目关键词） ============
      // 流程与用户在页面上的操作一致：
      //   1) 进入 clueChannel=all_product(跟潜力爆品) / all_word(追抖音热词)
      //   2) 「请选择行业类目」输入关键词 → 下拉自动匹配
      //   3) 点击出现的第一个类目 → 旁路拦截页面发出的商机列表请求（带完整登录态）
      if (action === "doudianOpportunityCollect" || action === "doudian-opportunity-collect") {
        const runDoudianOpportunityCollect = async (): Promise<any> => {
          const channel = String(command.payload?.channel || "all_product").trim();
          const keyword = String(command.payload?.keyword || "").trim();
          const pageNo = Number(command.payload?.page) || 1;
          const pageSize = Number(command.payload?.pageSize) || 21;
          const profileId = String(command.payload?.profileId || "").trim() || undefined;

          if (!keyword) {
            throw new Error("缺少 keyword 类目关键词");
          }
          const channelMap: Record<string, { clueTypeNew: number; label: string }> = {
            all_product: { clueTypeNew: 9, label: "跟潜力爆品" },
            all_word: { clueTypeNew: 11, label: "追抖音热词" },
          };
          const ch = channelMap[channel];
          if (!ch) {
            return {
              success: false,
              message: `未知的 channel: ${channel}（可选 all_product=跟潜力爆品 / all_word=追抖音热词）`,
            };
          }

          // 1. 找 uploader 浏览器页面（只为借用 context 的登录 cookie，cookie 是 context 级共享）
          let pagesRes = await getUploaderBrowserPages(profileId);
          if (!pagesRes?.success) {
            logger.info("[doudian-opportunity] uploader browser not ready, connecting...");
            const connectRes = await Promise.race([
              connectUploaderBrowser(profileId ? { profileId } : {}),
              new Promise<any>((resolve) =>
                setTimeout(
                  () =>
                    resolve({
                      success: false,
                      message: "启动浏览器环境超时（15 秒），请确认客户端正在运行",
                    }),
                  15_000,
                ),
              ),
            ]);
            if (!connectRes?.success) {
              return {
                success: false,
                message: `启动浏览器环境失败（${connectRes?.message || "未知原因"}）`,
              };
            }
            await new Promise((r) => setTimeout(r, 3000));
            pagesRes = await getUploaderBrowserPages(profileId);
          }
          if (!pagesRes?.success) {
            return {
              success: false,
              message: `无法获取浏览器页面（${pagesRes?.message || "未知原因"}）`,
            };
          }

          let pages: any[] = pagesRes.data || [];
          let targetPage: any =
            pages.find((p: any) => String(p?.url || "").includes("jinritemai.com")) ||
            pages.find((p: any) => String(p?.url || "").startsWith("http")) ||
            pages[0];
          if (!targetPage) {
            await openUploaderLink(
              "https://fxg.jinritemai.com/ffa/mshop/homepage/index",
              profileId,
            ).catch(() => undefined);
            await new Promise((r) => setTimeout(r, 2500));
            pagesRes = await getUploaderBrowserPages(profileId);
            pages = pagesRes?.data || [];
            targetPage =
              pages.find((p: any) => String(p?.url || "").includes("jinritemai.com")) ||
              pages.find((p: any) => String(p?.url || "").startsWith("http")) ||
              pages[0];
          }
          if (!targetPage) {
            return {
              success: false,
              message: `所选浏览器环境里没有可用页面，请在该环境的浏览器里打开抖店后台（fxg.jinritemai.com）`,
            };
          }
          const rawIdx = targetPage.pageIndex ?? targetPage.index;
          const pageIndex = Number.isFinite(Number(rawIdx)) ? Number(rawIdx) : 0;

          // 2. 页面驱动流程（按用户思路）：打开通道页 → 类目框输入关键词 → 等下拉匹配 → 点第一项 → 旁路拦截列表请求
          const script = `
const KEYWORD = ${JSON.stringify(keyword)};
const APPLY_FILTERS = ${channel === "all_word" ? "true" : "false"};
const captured = [];
const handler = async (route) => {
  const req = route.request();
  const url = req.url();
  let reqBody = null;
  try { reqBody = req.postDataJSON(); } catch (e) {}
  const response = await route.fetch();
  let body = null;
  try { body = await response.json(); } catch (e) { try { body = await response.text(); } catch (e2) {} }
  captured.push({ url, method: req.method(), reqBody, status: response.status(), body });
  await route.fulfill({ response });
};
await page.route('**/api/commop/business_chance_center/**', handler);
let finalUrl = '';
let matchedText = '';
let stage = 'open';
let filterIssues = [];
try {
  await page.goto('https://fxg.jinritemai.com/ffa/bu/NewBusinessCenter?clueChannel=${channel}', { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
  finalUrl = page.url();
  await page.waitForTimeout(4000);

  // 「请选择行业类目」输入关键词
  const casc = page.locator('.aurora-cascader input, input#category').first();
  if (!(await casc.count())) {
    stage = 'no-cascader';
    return { captured, finalUrl, matchedText, stage };
  }
  await casc.click({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400);
  await casc.pressSequentially(KEYWORD, { delay: 120 }).catch(() => {});
  await page.waitForTimeout(1500);

  // 等下拉自动匹配
  let opt = page.locator('.aurora-cascader-menu-item', { hasText: KEYWORD }).first();
  if (!(await opt.count())) {
    await page.waitForTimeout(2500);
    opt = page.locator('.aurora-cascader-menu-item', { hasText: KEYWORD }).first();
  }
  if (!(await opt.count())) {
    stage = 'no-match';
    return { captured, finalUrl, matchedText, stage };
  }

  // 点击出现的第一个
  matchedText = (await opt.innerText().catch(() => '')).split(String.fromCharCode(10)).join(' ').trim();
  await opt.click({ timeout: 3000 }).catch(() => {});
  for (let i = 0; i < 24; i++) {
    await page.waitForTimeout(500);
    if (captured.some((c) => String(c.url).includes('clue/common/real_time_list'))) {
      stage = 'done';
      break;
    }
  }

  // 追抖音热词：勾选「热度高」+「搜索扶持」筛选（用户要求的精准素材池）
  if (APPLY_FILTERS) {
    const lastListReqBody = () => {
      for (let i = captured.length - 1; i >= 0; i--) {
        if (String(captured[i].url).includes('clue/common/real_time_list')) return captured[i].reqBody;
      }
      return null;
    };
    const hasFilter = (key) => {
      const cond = lastListReqBody() && lastListReqBody().condition;
      const v = cond && cond[key];
      return Array.isArray(v) && v.length > 0;
    };
    const clickFilter = async (text, key) => {
      const chip = page.locator('.aurora-dorami-quick-search-item').filter({ hasText: new RegExp('^' + text + '$') }).first();
      if (!(await chip.count())) return text + ':未找到';
      await chip.scrollIntoViewIfNeeded().catch(() => {});
      await chip.click({ timeout: 2500 }).catch(() => {});
      await page.waitForTimeout(2500);
      if (!hasFilter(key)) {
        // 若原本已勾选，点击等于取消 → 再点一次恢复
        await chip.click({ timeout: 2500 }).catch(() => {});
        await page.waitForTimeout(2500);
      }
      return hasFilter(key) ? null : text + ':未生效';
    };
    filterIssues.push(await clickFilter('热度高', 'recommend_reason_list'));
    filterIssues.push(await clickFilter('搜索扶持', 'profit_id_list'));

    // 排序规则 → 增速快（按钮组：为你推荐/成交高/增速快/竞争小）
    const sortOk = () => {
      const b = lastListReqBody();
      const s = b && b.condition && b.condition.sort;
      return !!(s && s.sort_field && s.sort_field !== 'MATCH_DEGREE');
    };
    const sortItem = page.locator('.aurora-dorami-quick-search-item').filter({ hasText: /^增速快$/ }).first();
    if (!(await sortItem.count())) {
      filterIssues.push('增速快:未找到');
    } else {
      await sortItem.scrollIntoViewIfNeeded().catch(() => {});
      await sortItem.click({ timeout: 2500 }).catch(() => {});
      await page.waitForTimeout(2500);
      if (!sortOk()) {
        await sortItem.click({ timeout: 2500 }).catch(() => {});
        await page.waitForTimeout(2500);
      }
      if (!sortOk()) filterIssues.push('增速快:未生效');
    }
  }
} finally {
  await page.unroute('**/api/commop/business_chance_center/**', handler).catch(() => {});
}
return { captured, finalUrl, matchedText, stage, filterIssues };
`;

          logger.info("[doudian-opportunity] starting", { channel, keyword });

          const debugRes = await executeUploaderBrowserDebug({
            action: "playwright",
            profileId: String(targetPage.profileId || profileId || "").trim() || undefined,
            pageIndex,
            expression: script,
            timeout: 55_000,
          });

          if (!debugRes?.success) {
            const errDetail: any = (debugRes as any)?.errorDetail || {};
            return {
              success: false,
              message: `商机采集请求失败: ${debugRes?.message || "未知原因"}${errDetail.rawMessage ? ` | 原始错误: ${errDetail.rawMessage}` : ""}`,
              data: { errorDetail: errDetail },
            };
          }

          const debugData = (debugRes as any)?.data || {};
          const payload = debugData?.result?.value ?? debugData?.value ?? null;
          const captured: any[] = Array.isArray(payload?.captured) ? payload.captured : [];
          const finalUrl = String(payload?.finalUrl || "");
          const matchedText = String(payload?.matchedText || "");
          const stage = String(payload?.stage || "");
          const filterIssues: string[] = Array.isArray(payload?.filterIssues)
            ? payload.filterIssues.filter(Boolean)
            : [];

          if (finalUrl.includes("login")) {
            return {
              success: false,
              message: "打开商机页后跳到了登录页。请先在所选浏览器环境里登录抖店后台（fxg.jinritemai.com）",
              data: { finalUrl },
            };
          }
          if (stage === "no-cascader") {
            return {
              success: false,
              message: "页面上没找到「请选择行业类目」输入框，请确认商机页正常打开（可能需要登录或页面改版）",
              data: { finalUrl, capturedPaths: captured.map((c: any) => String(c?.url || "").slice(-80)) },
            };
          }
          if (stage === "no-match") {
            return {
              success: false,
              message: `没匹配到类目「${keyword}」，请换个关键词（如：鼠标垫）`,
              data: { matchedCategory: null },
            };
          }

          // 响应优先级：带全筛选（热度高+搜索扶持）> 带类目过滤 > 最后一次
          const listMatches = captured.filter((c: any) => String(c?.url || "").includes("clue/common/real_time_list"));
          const condOf = (c: any) => c?.reqBody?.condition || {};
          const hasCateFilter = (c: any) => {
            const cate = condOf(c).categories;
            return Array.isArray(cate) && cate.some((x: any) => x && Object.keys(x).length > 0);
          };
          const hasFullFilters = (c: any) => {
            const cond = condOf(c);
            return (
              Array.isArray(cond.recommend_reason_list) && cond.recommend_reason_list.length > 0 &&
              Array.isArray(cond.profit_id_list) && cond.profit_id_list.length > 0
            );
          };
          // 取「最新」的全筛选响应（排序点击会再刷新一次，后发生的才是最终态）
          const matched =
            [...listMatches].reverse().find((c: any) => hasFullFilters(c) && hasCateFilter(c)) ||
            [...listMatches].reverse().find(hasCateFilter) ||
            listMatches[listMatches.length - 1] ||
            null;

          if (!matched) {
            const allPaths = captured.map((c: any) => {
              try { return new URL(String(c?.url || "")).pathname; } catch { return String(c?.url || "").slice(-70); }
            });
            return {
              success: false,
              message: `选中类目后页面未发起数据请求。捕获 ${captured.length} 个请求: ${allPaths.slice(0, 10).join(" | ")}`,
              data: { capturedPaths: allPaths, matchedCategory: { path: matchedText } },
            };
          }

          const apiJson = matched.body;
          if (!apiJson || typeof apiJson !== "object") {
            return {
              success: false,
              message: "商机列表接口返回异常：非 JSON 响应",
              data: { matchedCategory: { path: matchedText } },
            };
          }

          const apiCode = apiJson.code;
          if (Number(apiCode) !== 0) {
            const msg = String(apiJson.msg || apiJson.message || "-");
            return {
              success: false,
              message:
                Number(apiCode) === 10008 || msg.includes("登录")
                  ? `抖店登录已失效（${msg}）。请在所选浏览器环境里重新登录抖店后台（fxg.jinritemai.com）后再采集`
                  : `抖店接口返回异常 code=${apiCode} msg=${msg}`,
              data: { matchedCategory: { path: matchedText }, _debug: { reqBody: matched.reqBody, raw: apiJson } },
            };
          }

          const list: any[] = Array.isArray(apiJson?.data) ? apiJson.data : [];
          const count = Number(apiJson?.total ?? list.length);
          const matchedCat = { path: matchedText };

          if (!list.length) {
            logger.warn("[doudian-opportunity] empty list", { keyword, channel });
          }
          logger.info("[doudian-opportunity] result", { matched: matchedCat.path, length: list.length, total: count });

          const filterNote =
            channel === "all_word"
              ? filterIssues.length
                ? `（筛选/排序异常: ${filterIssues.join("、")}）`
                : "（已筛选：热度高+搜索扶持，排序：增速快）"
              : "";

          return {
            success: true,
            message: `采集成功: ${list.length} 条（类目: ${matchedCat.path}，共 ${count} 条）${filterNote}`,
            data: {
              channel,
              channelLabel: ch.label,
              keyword,
              matchedCategory: matchedCat,
              page: pageNo,
              pageSize,
              data: list,
              count,
              error: "",
              _debug: {
                api_code: apiCode,
                reqBody: matched.reqBody,
                raw: apiJson,
              },
            },
          };
        };
        return await Promise.race([
          runDoudianOpportunityCollect(),
          new Promise<any>((resolve) =>
            setTimeout(
              () =>
                resolve({
                  success: false,
                  message: "商机采集执行超时（72 秒），请稍后重试",
                }),
              72_000,
            ),
          ),
        ]);
      }

      if (action === "openPlatform" || action === "open-platform") {
        const platform = String(command.payload?.platform || "").trim();
        const profileId =
          String(command.payload?.profileId || "").trim() || undefined;
        if (!platform) {
          throw new Error("缺少 platform");
        }
        setBrowserAutomationManualClosed(false, "open-platform-command");
        logger.info("[browser-automation] opening platform page", {
          action,
          platform,
          profileId: profileId || null,
          commandId: command.commandId,
        });
        const response = await openUploaderPlatform(platform, profileId);
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "平台页面已打开" : "打开平台页面失败"),
          data: {
            platform,
            profileId: profileId || null,
          },
        };
      }

      if (action === "openLink") {
        const url = String(command.payload?.url || "").trim();
        if (!url) {
          throw new Error("缺少 url");
        }
        const profileId =
          String(command.payload?.profileId || "").trim() || undefined;
        setBrowserAutomationManualClosed(false, "open-link-command");
        logger.info("[browser-automation] opening link", {
          action,
          url,
          profileId: profileId || null,
          commandId: command.commandId,
        });
        const response = await openUploaderLink(url, profileId);
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "链接已打开" : "打开链接失败"),
          data: {
            url,
            profileId: profileId || null,
            result: response.data ?? null,
          },
        };
      }

      if (action === "getTasks") {
        const response = await getUploaderTaskList(
          (command.payload || {}) as Record<string, unknown>,
        );
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "任务列表已更新" : "获取任务列表失败"),
          data: response.data || { items: [], total: 0 },
        };
      }

      if (action === "getTaskDetail") {
        const taskId = String(command.payload?.taskId || "").trim();
        if (!taskId) {
          throw new Error("缺少 taskId");
        }
        const response = await getUploaderTaskDetail(taskId);
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "任务详情已加载" : "获取任务详情失败"),
          data: {
            taskId,
            task: response.data || null,
          },
        };
      }

      if (action === "getTaskLogs") {
        const taskId = String(command.payload?.taskId || "").trim();
        if (!taskId) {
          throw new Error("缺少 taskId");
        }
        const response = await getUploaderTaskLogs(taskId);
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "任务日志已加载" : "获取任务日志失败"),
          data: {
            taskId,
            logs: response.data || [],
          },
        };
      }

      if (action === "getPlatforms") {
        const response = await getUploaderPlatforms();
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "平台能力已加载" : "获取平台能力失败"),
          data: response.data || { platforms: [], items: [] },
        };
      }

      if (action === "getEcomCollectPlatforms") {
        const response = await getUploaderEcomCollectPlatforms();
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "电商采集目录已加载" : "获取电商采集目录失败"),
          data: response.data || { platforms: [] },
        };
      }

      if (action === "getEcomCollectCapabilities") {
        const data = await getCachedUploaderEcomCollectCapabilities(true);
        await syncServiceRuntime("uploader");
        return {
          success: !!data,
          message: data ? "电商采集能力已加载" : "获取电商采集能力失败",
          data: data || {
            schemaVersion: 1,
            platforms: [],
          },
        };
      }

      if (action === "listSmallFeatures") {
        const response = await getUploaderBrowserSmallFeatures();
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "工具目录已加载" : "获取工具目录失败"),
          data: {
            items: response.data || [],
          },
        };
      }

      if (action === "runSmallFeature") {
        const featureKey = String(command.payload?.featureKey || "").trim();
        if (!featureKey) {
          throw new Error("缺少 featureKey");
        }
        setBrowserAutomationManualClosed(false, "run-small-feature-command");
        const featureActionKey =
          featureKey === "temu-api-action"
            ? String(
                command.payload?.actionKey ||
                  (
                    command.payload?.payload as
                      | Record<string, unknown>
                      | undefined
                  )?.actionKey ||
                  "",
              ).trim()
            : "";
        const featureSubActionKey =
          featureKey === "temu-api-action"
            ? String(
                (
                  command.payload?.payload as
                    | Record<string, unknown>
                    | undefined
                )?.detailType ||
                  (
                    (
                      command.payload?.payload as
                        | Record<string, unknown>
                        | undefined
                    )?.payload as Record<string, unknown> | undefined
                  )?.detailType ||
                  "",
              ).trim()
            : "";
        const featureSlotKey = [featureActionKey, featureSubActionKey]
          .filter(Boolean)
          .join(":");
        const profileId =
          String(command.payload?.profileId || "").trim() || undefined;
        if (
          isBrowserAutomationExecutionSlotRunning(
            profileId,
            featureKey,
            featureSlotKey,
          )
        ) {
          return {
            success: false,
            message: featureSlotKey
              ? `浏览器自动化环境正在执行 ${featureSlotKey}，请稍后再试`
              : "浏览器自动化环境正在执行工具，请稍后再试",
            data: {
              featureKey,
              actionKey: featureActionKey || null,
              subActionKey: featureSubActionKey || null,
              profileId: profileId || null,
              status: "busy",
            },
          };
        }

        const now = new Date().toISOString();
        const slotKey = resolveBrowserAutomationExecutionSlotKey(
          profileId,
          featureKey,
          featureSlotKey,
        );
        const featureTaskType = featureSlotKey
          ? `${featureKey}:${featureSlotKey}`
          : featureKey;
        upsertBrowserAutomationExecutionSlot(slotKey, {
          slotKey,
          running: true,
          taskId: command.commandId || `small-feature:${featureKey}`,
          taskType: featureTaskType,
          queue: "toolkit",
          profileId: profileId || null,
          currentStep: "工具执行中",
          progress: null,
          lastError: null,
          runtime: null,
          startedAt: now,
          finishedAt: null,
          updatedAt: now,
        });
        await syncUploaderRuntimeFromLocalState({
          busy: true,
          state: "busy",
          currentTaskId: command.commandId || `small-feature:${featureKey}`,
          lastError: null,
        });

        let response: Awaited<
          ReturnType<typeof runUploaderBrowserSmallFeature>
        >;
        try {
          response = await runUploaderBrowserSmallFeature(
            featureKey,
            (command.payload || {}) as Record<string, unknown>,
          );
        } finally {
          const finishedAt = new Date().toISOString();
          upsertBrowserAutomationExecutionSlot(slotKey, {
            slotKey,
            running: false,
            taskId: command.commandId || `small-feature:${featureKey}`,
            taskType: featureTaskType,
            queue: "toolkit",
            profileId: profileId || null,
            currentStep: "工具执行结束",
            progress: null,
            lastError: null,
            runtime: null,
            finishedAt,
            updatedAt: finishedAt,
          });
          await syncUploaderRuntimeFromLocalState({
            busy: browserAutomationExecutionState.running,
            state: browserAutomationExecutionState.running ? "busy" : undefined,
            currentTaskId: browserAutomationExecutionState.running
              ? browserAutomationExecutionState.taskId
              : null,
            lastError: browserAutomationExecutionState.lastError,
          });
        }
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "工具执行完成" : "工具执行失败"),
          data: {
            featureKey,
            actionKey: featureActionKey || null,
            subActionKey: featureSubActionKey || null,
            profileId: profileId || null,
            result: response.data || null,
          },
        };
      }

      if (action === "listProfiles") {
        const response = await getCachedUploaderProfiles();
        if (response.success) {
          void queueUploaderRuntimeSync();
        }
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "环境列表已加载" : "获取环境列表失败"),
          data: response.data || {
            activeProfileId: null,
            items: [],
          },
        };
      }

      if (action === "getProfileDetail") {
        const profileId = String(command.payload?.profileId || "").trim();
        if (!profileId) {
          throw new Error("缺少 profileId");
        }
        const response = await getUploaderProfileDetail(profileId);
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "环境详情已加载" : "获取环境详情失败"),
          data: response.data || null,
        };
      }

      if (action === "createProfile") {
        const response = await createUploaderProfile(
          (command.payload || {}) as Record<string, unknown>,
        );
        if (response.success) {
          invalidateUploaderProfilesCache();
        }
        const runtime = await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "环境已创建" : "创建环境失败"),
          data: {
            profile: response.data || null,
            runtime,
          },
        };
      }

      if (action === "updateProfile") {
        const profileId = String(command.payload?.profileId || "").trim();
        if (!profileId) {
          throw new Error("缺少 profileId");
        }
        const response = await updateUploaderProfile(
          profileId,
          (command.payload || {}) as Record<string, unknown>,
        );
        if (response.success) {
          invalidateUploaderProfilesCache();
        }
        const runtime = await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "环境已更新" : "更新环境失败"),
          data: {
            profile: response.data || null,
            runtime,
          },
        };
      }

      if (action === "deleteProfile") {
        const profileId = String(command.payload?.profileId || "").trim();
        if (!profileId) {
          throw new Error("缺少 profileId");
        }
        const response = await deleteUploaderProfile(profileId);
        if (response.success) {
          invalidateUploaderProfilesCache();
        }
        const runtime = await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "环境已删除" : "删除环境失败"),
          data: {
            ...(response.data || {}),
            runtime,
          },
        };
      }

      if (action === "switchProfile") {
        const profileId = String(command.payload?.profileId || "").trim();
        if (!profileId) {
          throw new Error("缺少 profileId");
        }
        const response = await switchUploaderProfile(profileId);
        if (response.success) {
          invalidateUploaderProfilesCache();
        }
        const runtime = await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "环境已切换" : "切换环境失败"),
          data: {
            profile: response.data || null,
            runtime,
          },
        };
      }

      if (action === "getLoginStatus") {
        const response = await getUploaderLoginStatus(
          !!command.payload?.refresh,
          String(command.payload?.profileId || "").trim() || undefined,
        );
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "登录状态已加载" : "获取登录状态失败"),
          data: response.data || {},
        };
      }

      if (action === "setAutoDispatch") {
        const enabled = command.payload?.enabled !== false;
        browserAutomationDispatchState.autoDispatchEnabled = enabled;
        persistBrowserAutomationAutoDispatchEnabled(enabled);
        if (enabled) {
          setBrowserAutomationManualClosed(false, "set-auto-dispatch");
        }
        const runtime = await syncUploaderRuntimeFromLocalState({
          autoDispatchEnabled: enabled,
          lastCheckedAt: new Date().toISOString(),
        });
        return {
          success: true,
          message: enabled ? "已开启自动执行接单" : "已关闭自动执行接单",
          data: {
            enabled,
            runtime,
          },
        };
      }

      if (action === "executePublishTask") {
        // 服务端主动推送任务：重置兜底轮询的空闲退避
        notifyPlatformTaskPushed();
        const taskId = String(command.payload?.taskId || "").trim();
        const taskType = String(command.payload?.taskType || "").trim();
        const queue = String(command.payload?.queue || taskType).trim();
        const profileId =
          String(command.payload?.profileId || "").trim() || undefined;
        const dispatchToken =
          String(command.payload?.dispatchToken || "").trim() || undefined;

        if (!taskId) {
          throw new Error("缺少 taskId");
        }
        if (!taskType) {
          throw new Error("缺少 taskType");
        }
        if (browserAutomationDispatchState.manualClosed) {
          const manualClosedMessage =
            "浏览器窗口已被用户手动关闭，自动任务已回退待调度";
          logger.warn(
            "[browser-automation] publish task skipped by manual close guard",
            {
              taskId,
              taskType,
              queue,
              profileId: profileId || null,
              dispatchToken: dispatchToken || null,
            },
          );
          await emitPublishTaskRuntime({
            taskId,
            taskType,
            queue,
            dispatchToken,
            profileId: profileId || null,
            status: "pending",
            message: manualClosedMessage,
            currentStep: "浏览器已手动关闭，等待重新开启自动执行",
            error: manualClosedMessage,
          });
          return {
            success: false,
            message: manualClosedMessage,
            data: {
              taskId,
              taskType,
              queue,
              dispatchToken: dispatchToken || null,
              profileId: profileId || null,
              manualClosed: true,
            },
          };
        }
        if (isBrowserAutomationExecutionSlotRunning(profileId, taskType)) {
          const busyMessage = "浏览器自动化节点繁忙，任务已回退待调度";
          await emitPublishTaskRuntime({
            taskId,
            taskType,
            queue,
            dispatchToken,
            profileId: profileId || null,
            status: "pending",
            message: busyMessage,
            currentStep: "节点繁忙，等待重新调度",
            error: busyMessage,
          });
          return {
            success: false,
            message: busyMessage,
            data: {
              taskId,
              taskType,
              queue,
              dispatchToken: dispatchToken || null,
            },
          };
        }

        await executePublishQueueTask(taskId, taskType, queue, {
          onRuntime: emitPublishTaskRuntime,
          profileId,
          dispatchToken,
          claimIdentity: {
            clientId: identity.clientId || undefined,
            machineCode: identity.machineCode || undefined,
            profileId: profileId || undefined,
          },
        });
        return {
          success: true,
          message: "发布任务执行完成",
          data: {
            taskId,
            taskType,
            queue,
            dispatchToken: dispatchToken || null,
          },
        };
      }

      if (action === "stopPublishTask") {
        const taskId = String(command.payload?.taskId || "").trim();
        const taskType = String(command.payload?.taskType || "").trim();
        const queue = String(command.payload?.queue || taskType).trim();
        const profileId =
          String(command.payload?.profileId || "").trim() || undefined;
        const dispatchToken =
          String(command.payload?.dispatchToken || "").trim() || undefined;
        const stopReason =
          String(command.payload?.stopReason || "").trim() || "任务已手动停止";

        if (!taskId) {
          throw new Error("缺少 taskId");
        }

        const result = await stopPublishQueueTaskExecution({
          taskId,
          taskType,
          queue,
          profileId: profileId || null,
          dispatchToken: dispatchToken || null,
          reason: stopReason,
        });

        const slotKey =
          findBrowserAutomationExecutionSlotKeyByTaskId(taskId) ||
          resolveBrowserAutomationExecutionSlotKey(profileId || null, taskType);
        if (slotKey) {
          upsertBrowserAutomationExecutionSlot(slotKey, {
            slotKey,
            running: false,
            taskId,
            taskType,
            queue,
            profileId: result.profileId || profileId || null,
            currentStep: "已手动停止",
            progress: null,
            lastError: stopReason,
            runtime: null,
            finishedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
          await syncUploaderRuntimeFromLocalState({
            busy: browserAutomationExecutionState.running,
            state: browserAutomationExecutionState.running ? "busy" : undefined,
            currentTaskId: browserAutomationExecutionState.running
              ? browserAutomationExecutionState.taskId
              : null,
            lastError: browserAutomationExecutionState.lastError,
          });
        }

        return {
          success: true,
          message: stopReason,
          data: {
            taskId,
            taskType,
            queue,
            profileId: result.profileId || profileId || null,
            dispatchToken: dispatchToken || null,
          },
        };
      }

      if (action === "ecomCollectRun") {
        setBrowserAutomationManualClosed(false, "ecom-collect-command");
        if (browserAutomationExecutionState.running) {
          return {
            success: false,
            message: "浏览器自动化节点繁忙，暂时无法执行电商采集",
            data: {
              runId: command.payload?.runId || null,
              taskId: command.payload?.taskId || null,
              status: "skipped",
            },
          };
        }

        return executeEcomCollectCommand(command);
      }

      if (action === "ecomSelectionSupplyMatchRun") {
        setBrowserAutomationManualClosed(false, "ecom-selection-command");
        if (browserAutomationExecutionState.running) {
          return {
            success: false,
            message: "浏览器自动化节点繁忙，暂时无法执行同款匹配",
            data: {
              runId: command.payload?.runId || null,
              taskId: command.payload?.taskId || null,
              status: "skipped",
            },
          };
        }

        return executeEcomSelectionSupplyMatchCommand(command);
      }

      if (action === "publish") {
        setBrowserAutomationManualClosed(false, "publish-command");
        const response = await publishByUploader(
          (command.payload || {}) as Record<string, unknown>,
        );
        await syncServiceRuntime("uploader");
        return {
          success: response.success,
          message:
            response.message ||
            (response.success ? "发布请求已执行" : "发布请求失败"),
          data: response.data || null,
        };
      }

      if (action === "direct-publish" || action === "directPublish") {
        setBrowserAutomationManualClosed(false, "direct-publish-command");
        // 直发：调用本地主进程 HTTP API（renderer 无法直接 import main 进程模块）
        const { LOCAL_API_BASE } = await import('../config/api');
        const res = await fetch(`${LOCAL_API_BASE}/direct-publish`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            platform: String(command.payload?.platform || '').trim(),
            images: Array.isArray(command.payload?.images) ? command.payload.images : [],
            content: String(command.payload?.content || ''),
            ...(command.payload?.title ? { title: String(command.payload.title) } : {}),
            ...(Array.isArray(command.payload?.tags) ? { tags: command.payload.tags } : {}),
            ...(command.payload?.profileId ? { profileId: String(command.payload.profileId) } : {}),
          }),
          signal: AbortSignal.timeout(60000),
        });
        const json = await res.json().catch(() => ({}));
        await syncServiceRuntime("uploader");
        return {
          success: json?.success ?? false,
          message: json?.message || (json?.success ? '直发成功' : '直发失败'),
          data: json,
        };
      }

      throw new Error(`未实现的浏览器自动化命令: ${action}`);
    },
  });

  registerLocalService({
    key: "video-template",
    pluginKey: "video-template",
    label: "Video Template 视频引擎",
    getRuntime: getRemotionRuntime,
    execute: async (command) => {
      if (command.action === "refreshRuntime") {
        const runtime = await syncServiceRuntime("video-template");
        return {
          success: !!runtime?.available,
          message: runtime?.message || "Video Template 运行状态已刷新",
          data: {
            runtime,
          },
        };
      }

      if (command.action === "start") {
        const nativeApi = getNativeApi() as any;
        await nativeApi?.startVideoTemplateService?.();
        const runtime = await syncServiceRuntime("video-template");
        return {
          success: !!runtime?.available,
          message: runtime?.message || "Video Template 已启动",
          data: {
            runtime,
          },
        };
      }

      if (command.action === "stop") {
        const nativeApi = getNativeApi() as any;
        await nativeApi?.stopVideoTemplateService?.();
        const runtime = await syncServiceRuntime("video-template");
        return {
          success: true,
          message: runtime?.message || "Video Template 已关闭",
          data: {
            runtime,
          },
        };
      }

      if (command.action === "enqueueRender") {
        const result = await executeRemotionRender(command);
        await syncServiceRuntime("video-template");
        return result;
      }

      throw new Error(`未实现的 Video Template 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "ai-tts",
    pluginKey: "ai-tts",
    label: "AI 语音处理引擎",
    getRuntime: getAiTtsRuntime,
    execute: async (command) => {
      if (command.action === "refreshRuntime") {
        const runtime = await syncServiceRuntime("ai-tts");
        return {
          success: !!runtime?.available,
          message: runtime?.message || "AI 语音引擎运行状态已刷新",
          data: { runtime },
        };
      }

      if (command.action === "processAudio") {
        const result = await executeAiTtsProcessAudio(command);
        await syncServiceRuntime("ai-tts");
        return result;
      }

      throw new Error(`未实现的 AI 语音命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "image-processing",
    pluginKey: "image-processing",
    label: "Image Tool 图片处理",
    getRuntime: getImageProcessingRuntime,
    execute: async (command) => {
      if (command.action === "refreshRuntime") {
        const runtime = await syncServiceRuntime("image-processing");
        return {
          success: !!runtime?.available,
          message: runtime?.message || "Image Tool 运行状态已刷新",
          data: {
            runtime,
          },
        };
      }

      if (command.action === "start") {
        const nativeApi = getNativeApi() as any;
        await nativeApi?.startImageToolService?.();
        const runtime = await syncServiceRuntime("image-processing");
        return {
          success: !!runtime?.available,
          message: runtime?.message || "Image Tool 已启动",
          data: {
            runtime,
          },
        };
      }

      if (command.action === "stop") {
        const nativeApi = getNativeApi() as any;
        await nativeApi?.stopImageToolService?.();
        const runtime = await syncServiceRuntime("image-processing");
        return {
          success: true,
          message: runtime?.message || "Image Tool 已关闭",
          data: {
            runtime,
          },
        };
      }

      if (command.action === "createTask") {
        const result = await executeImageProcessingTask(command);
        await syncServiceRuntime("image-processing");
        return result;
      }

      throw new Error(`未实现的 Image Tool 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "localService",
    pluginKey: "local-service",
    label: "本地服务",
    getRuntime: getLocalServiceRuntime,
  });

  registerLocalService({
    key: "clientLog",
    pluginKey: "client-log",
    label: "客户端日志",
    getRuntime: async () => ({
      connected: true,
      available: !!getNativeApi()?.queryClientLog,
      status: getNativeApi()?.queryClientLog ? "connected" : "error",
      state: getNativeApi()?.queryClientLog ? "idle" : "error",
      message: getNativeApi()?.queryClientLog
        ? "客户端日志可读取"
        : "客户端日志能力未注入",
      supportedCommands: ["list", "tail", "search", "delete"],
      lastCheckedAt: new Date().toISOString(),
    }),
    execute: async (command) => {
      const nativeApi = getNativeApi();
      if (!nativeApi?.queryClientLog) {
        throw new Error("当前环境未注入客户端日志能力");
      }
      const action = command.action || "tail";
      const data = await nativeApi.queryClientLog(
        action,
        command.payload || {},
      );
      return {
        success: true,
        message: action === "delete" ? "客户端日志已删除" : "客户端日志已读取",
        data,
      };
    },
  });

  registerLocalService({
    key: "workspaceStorage",
    pluginKey: "workspace-storage",
    label: "工作目录管理",
    getRuntime: async () => {
      const nativeApi = getNativeApi() as any;
      const available = typeof nativeApi?.inspectWorkspaceStorage === "function";
      return {
        connected: true,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        message: available ? "工作目录扫描与清理可用" : "工作目录管理能力未注入",
        supportedCommands: ["inspect", "cleanup", "open"],
        lastCheckedAt: new Date().toISOString(),
      };
    },
    execute: async (command) => {
      const nativeApi = getNativeApi() as any;
      const action = String(command.action || "inspect").trim();
      if (action === "inspect") {
        if (typeof nativeApi?.inspectWorkspaceStorage !== "function") {
          throw new Error("当前环境未注入工作目录扫描能力");
        }
        const data = await nativeApi.inspectWorkspaceStorage();
        return {
          success: true,
          message: "工作目录扫描完成",
          data,
        };
      }
      if (action === "cleanup") {
        if (typeof nativeApi?.cleanupWorkspaceStorage !== "function") {
          throw new Error("当前环境未注入工作目录清理能力");
        }
        const data = await nativeApi.cleanupWorkspaceStorage(command.payload || {});
        return {
          success: true,
          message: `已清理 ${data?.deletedFiles ?? 0} 个文件`,
          data,
        };
      }
      if (action === "open") {
        if (typeof nativeApi?.openWorkspaceStoragePath !== "function") {
          throw new Error("当前环境未注入工作目录打开能力");
        }
        const data = await nativeApi.openWorkspaceStoragePath(
          command.payload?.relativePath,
        );
        return {
          success: Boolean(data?.opened),
          message: data?.message || "已尝试打开工作目录",
          data,
        };
      }
      throw new Error(`不支持的工作目录指令: ${action}`);
    },
  });

  registerLocalService({
    key: "mcpServer",
    pluginKey: "mcp-server",
    label: "MCP 服务",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi();
      if (!nativeApi?.checkMcpServerStatus) {
        return {
          label: "MCP 服务",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 MCP 服务能力",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "start", "stop"],
        };
      }

      const status = await nativeApi.checkMcpServerStatus();
      const running = !!status?.running;
      return {
        label: "MCP 服务",
        connected: running,
        available: running,
        status: running ? "connected" : "disconnected",
        state: running ? "idle" : "offline",
        busy: false,
        message: running
          ? `MCP 服务运行中，端口 ${status?.port || 3210}，${status?.toolCount || 0} 个工具`
          : "MCP 服务未启动",
        version: `port ${status?.port || 3210}`,
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: ["refreshRuntime", "start", "stop"],
        details: {
          port: status?.port || 3210,
          toolCount: status?.toolCount || 0,
        },
      };
    },
    execute: async (command) => {
      const nativeApi = getNativeApi();
      if (!nativeApi?.checkMcpServerStatus) {
        throw new Error("当前环境未注入 MCP 服务能力");
      }

      if (command.action === "start") {
        await nativeApi.startMcpServer?.();
        await syncServiceRuntime("mcp-server");
        return { success: true, message: "MCP 服务已启动" };
      }

      if (command.action === "stop") {
        await nativeApi.stopMcpServer?.();
        await syncServiceRuntime("mcp-server");
        return { success: true, message: "MCP 服务已停止" };
      }

      throw new Error(`未支持的 MCP 服务命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "googleArt",
    pluginKey: "google-art",
    label: "Google Art",
    getRuntime: getGoogleArtRuntime,
    execute: async (command) => {
      if (command.action === "search") {
        const {
          query,
          page = 1,
          hl = "en",
          maxCount,
          cursor,
        } = command.payload || {};
        if (!query) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchGoogleArts) {
          throw new Error("当前环境未注入桌面端 Google Art 搜索能力");
        }
        const result = await nativeApi.searchGoogleArts({
          keyword: query,
          page,
          hl,
          maxCount,
          cursor,
        });
        return {
          success: result?.success ?? false,
          message: result?.success ? "搜索完成" : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "getZooms") {
        const url = command.payload?.url;
        const nativeApi = getNativeApi();
        if (!url) {
          throw new Error("缺少 Google Art 链接");
        }
        if (!nativeApi?.getGoogleArtZooms) {
          throw new Error("当前环境未注入桌面端 Google Art 能力");
        }

        const data = await nativeApi.getGoogleArtZooms(url);
        await syncServiceRuntime("google-art");
        return {
          success: !!data?.ok,
          message: data?.ok
            ? "已获取可用分辨率"
            : data?.msg || "获取分辨率失败",
          data,
        };
      }

      if (command.action === "sync") {
        const url = command.payload?.url;
        const zoomLevel = Number(command.payload?.zoomLevel);
        const nativeApi = getNativeApi();

        if (!url) {
          throw new Error("缺少 Google Art 链接");
        }
        if (!Number.isFinite(zoomLevel)) {
          throw new Error("缺少分辨率参数");
        }
        if (!nativeApi?.syncGoogleArtToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Google Art 能力");
        }

        const data = await nativeApi.syncGoogleArtToMaterialLibrary({
          url,
          zoomLevel,
        });
        await syncServiceRuntime("google-art");
        return {
          success: !!data?.ok,
          message: data?.ok
            ? "图片已同步到素材库"
            : data?.msg || "同步到素材库失败",
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          maxCount = 10,
          syncToMaterial = true,
          qualityPreference = "min",
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchGoogleArts) {
          throw new Error("当前环境未注入桌面端 Google Art 搜索能力");
        }

        // Step 1: 搜索链接
        const searchResult = await nativeApi.searchGoogleArts({
          keyword,
          page: 1,
          hl: "en",
          maxCount,
        });
        if (!searchResult?.success || !searchResult?.links?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const links = searchResult.links;
        const items = searchResult.items || [];
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        // Step 2: 逐个下载
        for (let i = 0; i < links.length; i++) {
          const link = links[i];
          const itemMeta = items[i] || {};
          try {
            const zoomsResult = await nativeApi.getGoogleArtZooms(link);
            if (!zoomsResult?.ok || !zoomsResult?.zooms?.length) {
              failCount++;
              continue;
            }
            const sortedZooms = [...zoomsResult.zooms].sort(
              (a: any, b: any) => a.width * a.height - b.width * b.height,
            );
            const selectedZoom =
              qualityPreference === "max"
                ? sortedZooms[sortedZooms.length - 1]
                : sortedZooms[0];

            if (syncToMaterial) {
              const syncResult = await nativeApi.syncGoogleArtToMaterialLibrary(
                {
                  url: link,
                  zoomLevel: selectedZoom.idx,
                  qualityPreference,
                  metadata: {
                    title: itemMeta.title,
                    artist: itemMeta.artist,
                    institution: itemMeta.institution,
                    color: itemMeta.color,
                    thumbnail: itemMeta.thumbnail,
                    aspectRatio: itemMeta.aspectRatio,
                    hasPixels: itemMeta.hasPixels,
                    id: itemMeta.id,
                  },
                },
              );
              if (syncResult?.ok) {
                images.push({
                  url: syncResult.filePath,
                  width: selectedZoom.width,
                  height: selectedZoom.height,
                  fileSize: syncResult.fileSize,
                  originUrl: link,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              images.push({ url: link, originUrl: link });
              successCount++;
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("google-art");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 Google Art 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "pinterest",
    pluginKey: "pinterest",
    label: "Pinterest",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getPinterestStatus) {
        return {
          label: "Pinterest",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Pinterest 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getPinterestStatus();
      const connected = true;
      const siteAvailable = !!status?.siteAvailable;
      const available = siteAvailable;

      return {
        label: "Pinterest",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message:
          status?.message ||
          (available ? "Pinterest 可用" : "Pinterest 不可用"),
        endpoint: status?.siteUrl || "",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable,
          siteStatus: status?.siteStatus ?? null,
          siteLatencyMs: status?.siteLatencyMs ?? null,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const {
          keyword,
          scope = "pins",
          limit = 25,
          imageOnly = true,
          bookmark,
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchPinterest) {
          throw new Error("当前环境未注入桌面端 Pinterest 搜索能力");
        }
        const result = await nativeApi.searchPinterest({
          keyword,
          scope,
          limit,
          imageOnly,
          bookmark,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Pinterest 图片链接");
        }
        if (!nativeApi?.downloadPinterestImage) {
          throw new Error("当前环境未注入桌面端 Pinterest 下载能力");
        }
        const data = await nativeApi.downloadPinterestImage({
          imageUrl,
          filename,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Pinterest 图片链接");
        }
        if (!nativeApi?.syncPinterestToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Pinterest 同步能力");
        }
        const data = await nativeApi.syncPinterestToMaterialLibrary({
          imageUrl,
          metadata,
        });
        await syncServiceRuntime("pinterest");
        return {
          success: !!data?.ok,
          message: data?.ok
            ? "图片已同步到素材库"
            : data?.msg || "同步到素材库失败",
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          maxCount = 5,
          imageOnly = true,
          syncToMaterial = true,
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchPinterest ||
          !nativeApi?.syncPinterestToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Pinterest 采集能力");
        }

        const searchResult = await nativeApi.searchPinterest({
          keyword,
          scope: "pins",
          limit: maxCount,
          imageOnly,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            if (syncToMaterial) {
              const syncResult = await nativeApi.syncPinterestToMaterialLibrary(
                {
                  imageUrl: item.image,
                  metadata: {
                    title: item.title,
                    description: item.description,
                    link: item.link,
                    boardName: item.boardName,
                    pinner: item.pinner,
                    image: item.image,
                    width: item.width,
                    height: item.height,
                    id: item.id,
                    isVideo: item.isVideo,
                  },
                },
              );
              if (syncResult?.ok) {
                images.push({
                  url: syncResult.filePath,
                  fileSize: syncResult.fileSize,
                  materialId: syncResult.materialLibraryOk
                    ? syncResult.fileName
                    : "",
                  originUrl: item.image,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadPinterestImage({
                imageUrl: item.image,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: item.image });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("pinterest");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 Pinterest 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "wikimedia",
    pluginKey: "wikimedia",
    label: "Wikimedia Commons",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getWikimediaStatus) {
        return {
          label: "Wikimedia Commons",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Wikimedia 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getWikimediaStatus();
      const connected = true;
      const siteAvailable = !!status?.siteAvailable;
      const available = siteAvailable;

      return {
        label: "Wikimedia Commons",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message:
          status?.message ||
          (available ? "Wikimedia Commons 可用" : "Wikimedia Commons 不可用"),
        endpoint: status?.siteUrl || "",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable,
          siteStatus: status?.siteStatus ?? null,
          siteLatencyMs: status?.siteLatencyMs ?? null,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const {
          keyword,
          limit = 25,
          imageOnly = true,
          offset,
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchWikimedia) {
          throw new Error("当前环境未注入桌面端 Wikimedia 搜索能力");
        }
        const result = await nativeApi.searchWikimedia({
          keyword,
          limit,
          imageOnly,
          offset,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Wikimedia 图片链接");
        }
        if (!nativeApi?.downloadWikimediaImage) {
          throw new Error("当前环境未注入桌面端 Wikimedia 下载能力");
        }
        const data = await nativeApi.downloadWikimediaImage({
          imageUrl,
          filename,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Wikimedia 图片链接");
        }
        if (!nativeApi?.syncWikimediaToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Wikimedia 同步能力");
        }
        const data = await nativeApi.syncWikimediaToMaterialLibrary({
          imageUrl,
          metadata,
        });
        await syncServiceRuntime("wikimedia");
        return {
          success: !!data?.ok,
          message: data?.ok
            ? "图片已同步到素材库"
            : data?.msg || "同步到素材库失败",
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          maxCount = 5,
          imageOnly = true,
          syncToMaterial = true,
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchWikimedia ||
          !nativeApi?.syncWikimediaToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Wikimedia 采集能力");
        }

        const searchResult = await nativeApi.searchWikimedia({
          keyword,
          limit: maxCount,
          imageOnly,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            if (syncToMaterial) {
              const syncResult = await nativeApi.syncWikimediaToMaterialLibrary(
                {
                  imageUrl: item.image,
                  metadata: {
                    title: item.title,
                    description: item.description,
                    link: item.link,
                    author: item.author,
                    license: item.license,
                    date: item.date,
                    image: item.image,
                    width: item.width,
                    height: item.height,
                    mime: item.mime,
                    id: item.id,
                  },
                },
              );
              if (syncResult?.ok) {
                images.push({
                  url: syncResult.filePath,
                  fileSize: syncResult.fileSize,
                  materialId: syncResult.materialLibraryOk
                    ? syncResult.fileName
                    : "",
                  originUrl: item.image,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadWikimediaImage({
                imageUrl: item.image,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: item.image });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("wikimedia");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 Wikimedia 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "pexels",
    pluginKey: "pexels",
    label: "Pexels 高清摄影",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getPexelsStatus) {
        return {
          label: "Pexels 高清摄影",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Pexels 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getPexelsStatus();
      const connected = true;
      const available = true;

      return {
        label: "Pexels 高清摄影",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "Pexels 可用",
        endpoint: status?.siteUrl || "https://www.pexels.com/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const { keyword, limit = 20, page = 1 } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchPexels) {
          throw new Error("当前环境未注入桌面端 Pexels 搜索能力");
        }
        const result = await nativeApi.searchPexels({ keyword, limit, page });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Pexels 图片链接");
        }
        if (!nativeApi?.downloadPexelsImage) {
          throw new Error("当前环境未注入桌面端 Pexels 下载能力");
        }
        const data = await nativeApi.downloadPexelsImage({
          imageUrl,
          filename,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Pexels 图片链接");
        }
        if (!nativeApi?.syncPexelsToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Pexels 同步能力");
        }
        const data = await nativeApi.syncPexelsToMaterialLibrary({
          imageUrl,
          metadata,
        });
        await syncServiceRuntime("pexels");
        return {
          success: !!data?.ok,
          message: data?.ok
            ? "图片已同步到素材库"
            : data?.msg || "同步到素材库失败",
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          maxCount = 10,
          syncToMaterial = true,
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchPexels ||
          !nativeApi?.syncPexelsToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Pexels 采集能力");
        }

        const searchResult = await nativeApi.searchPexels({
          keyword,
          limit: maxCount,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            if (syncToMaterial) {
              const syncResult = await nativeApi.syncPexelsToMaterialLibrary({
                imageUrl: item.image,
                metadata: {
                  title: item.title,
                  url: item.url,
                  photographer: item.photographer,
                  photographerUrl: item.photographerUrl,
                  width: item.width,
                  height: item.height,
                  id: item.id,
                },
              });
              if (syncResult?.ok) {
                images.push({
                  url: syncResult.filePath,
                  originUrl: item.image,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadPexelsImage({
                imageUrl: item.image,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: item.image });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("pexels");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 Pexels 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "pixabay",
    pluginKey: "pixabay",
    label: "Pixabay 免费图库",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getPixabayStatus) {
        return {
          label: "Pixabay 免费图库",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Pixabay 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getPixabayStatus();
      const connected = true;
      const available = true;

      return {
        label: "Pixabay 免费图库",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "Pixabay 可用",
        endpoint: status?.siteUrl || "https://pixabay.com/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const { keyword, limit = 20, page = 1 } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchPixabay) {
          throw new Error("当前环境未注入桌面端 Pixabay 搜索能力");
        }
        const result = await nativeApi.searchPixabay({ keyword, limit, page });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Pixabay 图片链接");
        }
        if (!nativeApi?.downloadPixabayImage) {
          throw new Error("当前环境未注入桌面端 Pixabay 下载能力");
        }
        const data = await nativeApi.downloadPixabayImage({
          imageUrl,
          filename,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Pixabay 图片链接");
        }
        if (!nativeApi?.syncPixabayToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Pixabay 同步能力");
        }
        const data = await nativeApi.syncPixabayToMaterialLibrary({
          imageUrl,
          metadata,
        });
        await syncServiceRuntime("pixabay");
        return {
          success: !!data?.ok,
          message: data?.ok
            ? "图片已同步到素材库"
            : data?.msg || "同步到素材库失败",
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          maxCount = 10,
          syncToMaterial = true,
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchPixabay ||
          !nativeApi?.syncPixabayToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Pixabay 采集能力");
        }

        const searchResult = await nativeApi.searchPixabay({
          keyword,
          limit: maxCount,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            if (syncToMaterial) {
              const syncResult = await nativeApi.syncPixabayToMaterialLibrary({
                imageUrl: item.image,
                metadata: {
                  title: item.title,
                  url: item.url,
                  author: item.author,
                  width: item.width,
                  height: item.height,
                  id: item.id,
                },
              });
              if (syncResult?.ok) {
                images.push({
                  url: syncResult.filePath,
                  originUrl: item.image,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadPixabayImage({
                imageUrl: item.image,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: item.image });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("pixabay");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 Pixabay 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "rawpixel",
    pluginKey: "rawpixel",
    label: "Rawpixel 艺术图库",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getRawpixelStatus) {
        return {
          label: "Rawpixel 艺术图库",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Rawpixel 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getRawpixelStatus();
      const connected = true;
      const available = true;

      return {
        label: "Rawpixel 艺术图库",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "Rawpixel 可用",
        endpoint: "https://www.rawpixel.com/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const {
          keyword,
          limit = 25,
          page = 1,
          sort = "curated",
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchRawpixel) {
          throw new Error("当前环境未注入桌面端 Rawpixel 搜索能力");
        }
        const result = await nativeApi.searchRawpixel({
          keyword,
          limit,
          page,
          sort,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Rawpixel 图片链接");
        }
        if (!nativeApi?.downloadRawpixelImage) {
          throw new Error("当前环境未注入桌面端 Rawpixel 下载能力");
        }
        const data = await nativeApi.downloadRawpixelImage({
          imageUrl,
          filename,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Rawpixel 图片链接");
        }
        if (!nativeApi?.syncRawpixelToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Rawpixel 同步能力");
        }
        const data = await nativeApi.syncRawpixelToMaterialLibrary(
          imageUrl,
          metadata,
        );
        await syncServiceRuntime("rawpixel");
        return {
          success: !!data?.ok,
          message: data?.ok
            ? "图片已同步到素材库"
            : data?.msg || "同步到素材库失败",
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          maxCount = 10,
          sort = "curated",
          syncToMaterial = true,
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchRawpixel ||
          !nativeApi?.syncRawpixelToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Rawpixel 采集能力");
        }

        const searchResult = await nativeApi.searchRawpixel({
          keyword,
          limit: maxCount,
          sort,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            if (syncToMaterial) {
              const syncResult = await nativeApi.syncRawpixelToMaterialLibrary(
                item.image,
                {
                  title: item.title,
                  url: item.url,
                  author: item.author,
                  width: item.width,
                  height: item.height,
                  id: item.id,
                },
              );
              if (syncResult?.success) {
                images.push({
                  url:
                    syncResult.data?.cosUrl || syncResult.data?.localFilePath,
                  originUrl: item.image,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadRawpixelImage({
                imageUrl: item.image,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: item.image });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("rawpixel");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 Rawpixel 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "stocksnap",
    pluginKey: "stocksnap",
    label: "StockSnap 免版权图库",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getStockSnapStatus) {
        return {
          label: "StockSnap 免版权图库",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 StockSnap 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getStockSnapStatus();
      const connected = true;
      const available = true;

      return {
        label: "StockSnap 免版权图库",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "StockSnap 可用",
        endpoint: "https://stocksnap.io/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const {
          keyword,
          limit = 20,
          page = 1,
          sort = "date",
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchStockSnap) {
          throw new Error("当前环境未注入桌面端 StockSnap 搜索能力");
        }
        const result = await nativeApi.searchStockSnap({
          keyword,
          limit,
          page,
          sort,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 StockSnap 图片链接");
        }
        if (!nativeApi?.downloadStockSnapImage) {
          throw new Error("当前环境未注入桌面端 StockSnap 下载能力");
        }
        const data = await nativeApi.downloadStockSnapImage({
          imageUrl,
          filename,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 StockSnap 图片链接");
        }
        if (!nativeApi?.syncStockSnapToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 StockSnap 同步能力");
        }
        const data = await nativeApi.syncStockSnapToMaterialLibrary(
          imageUrl,
          metadata,
        );
        await syncServiceRuntime("stocksnap");
        return {
          success: !!data?.ok,
          message: data?.ok
            ? "图片已同步到素材库"
            : data?.msg || "同步到素材库失败",
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          maxCount = 10,
          sort = "date",
          syncToMaterial = true,
        } = command.payload || {};
        if (!keyword) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchStockSnap ||
          !nativeApi?.syncStockSnapToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 StockSnap 采集能力");
        }

        const searchResult = await nativeApi.searchStockSnap({
          keyword,
          limit: maxCount,
          sort,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            if (syncToMaterial) {
              const syncResult = await nativeApi.syncStockSnapToMaterialLibrary(
                item.image,
                {
                  title: item.title,
                  url: item.url,
                  author: item.author,
                  width: item.width,
                  height: item.height,
                  id: item.id,
                },
              );
              if (syncResult?.success) {
                images.push({
                  url:
                    syncResult.data?.cosUrl || syncResult.data?.localFilePath,
                  originUrl: item.image,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadStockSnapImage({
                imageUrl: item.image,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: item.image });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("stocksnap");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 StockSnap 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "openverse",
    pluginKey: "openverse",
    label: "Openverse 开放图库",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getOpenverseStatus) {
        return {
          label: "Openverse 开放图库",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Openverse 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getOpenverseStatus();
      const connected = true;
      const available = true;

      return {
        label: "Openverse 开放图库",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "Openverse 可用",
        endpoint: "https://openverse.org/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const { keyword, query, limit = 20, page = 1 } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchOpenverse) {
          throw new Error("当前环境未注入桌面端 Openverse 搜索能力");
        }
        const result = await nativeApi.searchOpenverse({
          query: q,
          limit,
          page,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Openverse 图片链接");
        }
        if (!nativeApi?.downloadOpenverseImage) {
          throw new Error("当前环境未注入桌面端 Openverse 下载能力");
        }
        const data = await nativeApi.downloadOpenverseImage({
          imageUrl,
          filename,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Openverse 图片链接");
        }
        if (!nativeApi?.syncOpenverseToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Openverse 同步能力");
        }
        const data = await nativeApi.syncOpenverseToMaterialLibrary(
          imageUrl,
          metadata,
        );
        await syncServiceRuntime("openverse");
        return {
          success: !!data?.ok,
          message: data?.ok
            ? "图片已同步到素材库"
            : data?.msg || "同步到素材库失败",
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          query,
          maxCount = 10,
          syncToMaterial = true,
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchOpenverse ||
          !nativeApi?.syncOpenverseToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Openverse 采集能力");
        }

        const searchResult = await nativeApi.searchOpenverse({
          query: q,
          limit: maxCount,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            if (syncToMaterial) {
              const syncResult = await nativeApi.syncOpenverseToMaterialLibrary(
                item.image,
                {
                  title: item.title,
                  url: item.url,
                  author: item.author,
                  width: item.width,
                  height: item.height,
                  id: item.id,
                },
              );
              if (syncResult?.success) {
                images.push({
                  url:
                    syncResult.data?.cosUrl || syncResult.data?.localFilePath,
                  originUrl: item.image,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadOpenverseImage({
                imageUrl: item.image,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: item.image });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("openverse");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 Openverse 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "kaboompics",
    pluginKey: "kaboompics",
    label: "Kaboompics 免费高清图库",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getKaboompicsStatus) {
        return {
          label: "Kaboompics 免费高清图库",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Kaboompics 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getKaboompicsStatus();
      const connected = true;
      const available = true;

      return {
        label: "Kaboompics 免费高清图库",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "Kaboompics 可用",
        endpoint: "https://kaboompics.com/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const { keyword, query, limit = 20, page = 1 } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchKaboompics) {
          throw new Error("当前环境未注入桌面端 Kaboompics 搜索能力");
        }
        const result = await nativeApi.searchKaboompics({
          query: q,
          limit,
          page,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Kaboompics 图片链接");
        }
        if (!nativeApi?.downloadKaboompicsImage) {
          throw new Error("当前环境未注入桌面端 Kaboompics 下载能力");
        }
        const data = await nativeApi.downloadKaboompicsImage({
          imageUrl,
          filename,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Kaboompics 图片链接");
        }
        if (!nativeApi?.syncKaboompicsToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Kaboompics 同步能力");
        }
        const data = await nativeApi.syncKaboompicsToMaterialLibrary(
          imageUrl,
          metadata,
        );
        await syncServiceRuntime("kaboompics");
        return {
          success: !!data?.ok || !!data?.success,
          message:
            data?.message ||
            (data?.ok ? "图片已同步到素材库" : data?.msg || "同步到素材库失败"),
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          query,
          maxCount = 10,
          syncToMaterial = true,
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchKaboompics ||
          !nativeApi?.syncKaboompicsToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Kaboompics 采集能力");
        }

        const searchResult = await nativeApi.searchKaboompics({
          query: q,
          limit: maxCount,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            if (syncToMaterial) {
              const syncResult =
                await nativeApi.syncKaboompicsToMaterialLibrary(item.image, {
                  title: item.title,
                  url: item.url,
                  author: item.author,
                  width: item.width,
                  height: item.height,
                  id: item.id,
                });
              if (syncResult?.success || syncResult?.ok) {
                images.push({
                  url:
                    syncResult.data?.cosUrl ||
                    syncResult.data?.localFilePath ||
                    syncResult.cosUrl,
                  originUrl: item.image,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadKaboompicsImage({
                imageUrl: item.image,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: item.image });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("kaboompics");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 Kaboompics 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "magnific",
    pluginKey: "magnific",
    label: "Magnific 素材采集",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getMagnificStatus) {
        return {
          label: "Magnific 素材采集",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Magnific 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getMagnificStatus();
      const connected = true;
      const available = true;

      return {
        label: "Magnific 素材采集",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "Magnific 可用",
        endpoint: "https://www.magnific.com/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const {
          keyword,
          query,
          limit = 20,
          page = 1,
          resourceType = "video",
          license = "free",
          order = "relevance",
          iconType = "standard",
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchMagnific) {
          throw new Error("当前环境未注入桌面端 Magnific 搜索能力");
        }
        const result = await nativeApi.searchMagnific({
          query: q,
          limit,
          page,
          resourceType,
          license,
          order,
          iconType,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { videoUrl, fileUrl, filename, suffix } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        const targetUrl = fileUrl || videoUrl;
        if (!targetUrl) {
          throw new Error("缺少 Magnific 素材链接");
        }
        if (!nativeApi?.downloadMagnificVideo) {
          throw new Error("当前环境未注入桌面端 Magnific 下载能力");
        }
        const data = await nativeApi.downloadMagnificVideo({
          videoUrl,
          fileUrl,
          filename,
          suffix,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "素材下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { videoUrl, fileUrl, imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        const targetUrl = fileUrl || videoUrl || imageUrl;
        if (!targetUrl) {
          throw new Error("缺少 Magnific 素材链接");
        }
        if (!nativeApi?.syncMagnificToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Magnific 同步能力");
        }
        const data = await nativeApi.syncMagnificToMaterialLibrary(
          targetUrl,
          metadata,
        );
        await syncServiceRuntime("magnific");
        return {
          success: !!data?.ok || !!data?.success,
          message:
            data?.message ||
            (data?.ok ? "素材已同步到素材库" : data?.msg || "同步到素材库失败"),
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          query,
          maxCount = 10,
          resourceType = "video",
          license = "free",
          order = "relevance",
          iconType = "standard",
          syncToMaterial = true,
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchMagnific ||
          !nativeApi?.syncMagnificToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Magnific 采集能力");
        }

        const searchResult = await nativeApi.searchMagnific({
          query: q,
          limit: maxCount,
          resourceType,
          license,
          order,
          iconType,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, items: [] },
          };
        }

        const items = searchResult.items;
        const collected: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            if (syncToMaterial) {
              const syncResult =
                await nativeApi.syncMagnificToMaterialLibrary(item.fileUrl, {
                  title: item.title,
                  url: item.url,
                  link: item.link,
                  author: item.author,
                  duration: item.duration,
                  quality: item.quality,
                  premium: item.premium,
                  resourceType: item.resourceType,
                  suffix: item.suffix,
                  id: item.id,
                });
              if (syncResult?.success || syncResult?.ok) {
                collected.push({
                  url:
                    syncResult.data?.cosUrl ||
                    syncResult.data?.localFilePath ||
                    syncResult.cosUrl,
                  originUrl: item.fileUrl,
                  resourceType: item.resourceType ?? null,
                  duration: item.duration ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadMagnificVideo({
                fileUrl: item.fileUrl,
                suffix: item.suffix,
              });
              if (dl?.ok) {
                collected.push({ url: dl.filePath, originUrl: item.fileUrl });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("magnific");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, items: collected },
        };
      }

      throw new Error(`未实现的 Magnific 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "openclipart",
    pluginKey: "openclipart",
    label: "Openclipart 免费矢量插画",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getOpenclipartStatus) {
        return {
          label: "Openclipart 免费矢量插画",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Openclipart 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getOpenclipartStatus();
      const connected = true;
      const available = true;

      return {
        label: "Openclipart 免费矢量插画",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "Openclipart 可用",
        endpoint: "https://openclipart.org/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const {
          keyword,
          query,
          limit = 20,
          page = 1,
          formatPreference,
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchOpenclipart) {
          throw new Error("当前环境未注入桌面端 Openclipart 搜索能力");
        }
        const result = await nativeApi.searchOpenclipart({
          query: q,
          limit,
          page,
          formatPreference,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename, format } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Openclipart 图片链接");
        }
        if (!nativeApi?.downloadOpenclipartImage) {
          throw new Error("当前环境未注入桌面端 Openclipart 下载能力");
        }
        const data = await nativeApi.downloadOpenclipartImage({
          imageUrl,
          filename,
          format,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Openclipart 图片链接");
        }
        if (!nativeApi?.syncOpenclipartToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Openclipart 同步能力");
        }
        const data = await nativeApi.syncOpenclipartToMaterialLibrary(
          imageUrl,
          metadata,
        );
        await syncServiceRuntime("openclipart");
        return {
          success: !!data?.ok || !!data?.success,
          message:
            data?.message ||
            (data?.ok ? "素材已同步到素材库" : data?.msg || "同步到素材库失败"),
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          query,
          maxCount = 10,
          syncToMaterial = true,
          formatPreference = "png",
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchOpenclipart ||
          !nativeApi?.syncOpenclipartToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Openclipart 采集能力");
        }

        const searchResult = await nativeApi.searchOpenclipart({
          query: q,
          limit: maxCount,
          formatPreference,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            const targetUrl =
              formatPreference === "svg"
                ? item.svgUrl || item.image
                : item.pngUrl || item.image;
            if (syncToMaterial) {
              const syncResult =
                await nativeApi.syncOpenclipartToMaterialLibrary(targetUrl, {
                  title: item.title,
                  url: item.url,
                  author: item.author,
                  width: item.width,
                  height: item.height,
                  id: item.id,
                });
              if (syncResult?.success || syncResult?.ok) {
                images.push({
                  url:
                    syncResult.data?.cosUrl ||
                    syncResult.data?.localFilePath ||
                    syncResult.cosUrl,
                  originUrl: targetUrl,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadOpenclipartImage({
                imageUrl: targetUrl,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: targetUrl });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("openclipart");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 Openclipart 命令: ${command.action}`);
    },
  });

  registerLocalService({
    key: "undraw",
    pluginKey: "undraw",
    label: "undraw 开源插画",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getUndrawStatus) {
        return {
          label: "undraw 开源插画",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 undraw 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getUndrawStatus();
      const connected = true;
      const available = true;

      return {
        label: "undraw 开源插画",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "undraw 可用",
        endpoint: "https://undraw.co/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      const action = command.action || (command as any).name;
      if (action === "search") {
        const {
          keyword,
          query,
          limit = 20,
          page = 1,
          color,
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchUndraw) {
          throw new Error("当前环境未注入桌面端 undraw 搜索能力");
        }
        const result = await nativeApi.searchUndraw({
          query: q,
          limit,
          page,
          color,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (action === "download") {
        const { imageUrl, filename, color } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 undraw 图片链接");
        }
        if (!nativeApi?.downloadUndrawImage) {
          throw new Error("当前环境未注入桌面端 undraw 下载能力");
        }
        const data = await nativeApi.downloadUndrawImage({
          imageUrl,
          filename,
          color,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 undraw 图片链接");
        }
        if (!nativeApi?.syncUndrawToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 undraw 同步能力");
        }
        const data = await nativeApi.syncUndrawToMaterialLibrary(
          imageUrl,
          metadata,
        );
        await syncServiceRuntime("undraw");
        return {
          success: !!data?.ok || !!data?.success,
          message:
            data?.message ||
            (data?.ok ? "素材已同步到素材库" : data?.msg || "同步到素材库失败"),
          data,
        };
      }

      if (action === "collect") {
        const {
          keyword,
          query,
          maxCount = 10,
          syncToMaterial = true,
          color,
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchUndraw ||
          !nativeApi?.syncUndrawToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 undraw 采集能力");
        }

        const searchResult = await nativeApi.searchUndraw({
          query: q,
          limit: maxCount,
          color,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            const targetUrl = item.svgUrl || item.image;
            if (syncToMaterial) {
              const syncResult = await nativeApi.syncUndrawToMaterialLibrary(
                targetUrl,
                {
                  title: item.title,
                  url: item.url,
                  author: item.author,
                  width: item.width,
                  height: item.height,
                  id: item.id,
                  color: item.color,
                },
              );
              if (syncResult?.success || syncResult?.ok) {
                images.push({
                  url:
                    syncResult.data?.cosUrl ||
                    syncResult.data?.localFilePath ||
                    syncResult.cosUrl,
                  originUrl: targetUrl,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadUndrawImage({
                imageUrl: targetUrl,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: targetUrl });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("undraw");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 undraw 命令: ${action}`);
    },
  });

  registerLocalService({
    key: "nounproject",
    pluginKey: "nounproject",
    label: "The Noun Project 图标与摄影图库",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getNounProjectStatus) {
        return {
          label: "The Noun Project 图标与摄影图库",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Noun Project 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getNounProjectStatus();
      const connected = true;
      const available = true;

      return {
        label: "The Noun Project 图标与摄影图库",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "The Noun Project 可用",
        endpoint: "https://thenounproject.com/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const {
          keyword,
          query,
          limit = 20,
          page = 1,
          mediaType,
          color,
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchNounProject) {
          throw new Error("当前环境未注入桌面端 Noun Project 搜索能力");
        }
        const result = await nativeApi.searchNounProject({
          query: q,
          limit,
          page,
          mediaType,
          color,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename, format } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Noun Project 素材链接");
        }
        if (!nativeApi?.downloadNounProjectAsset) {
          throw new Error("当前环境未注入桌面端 Noun Project 下载能力");
        }
        const data = await nativeApi.downloadNounProjectAsset({
          imageUrl,
          filename,
          format,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "素材下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Noun Project 素材链接");
        }
        if (!nativeApi?.syncNounProjectToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Noun Project 同步能力");
        }
        const data = await nativeApi.syncNounProjectToMaterialLibrary(
          imageUrl,
          metadata,
        );
        await syncServiceRuntime("nounproject");
        return {
          success: !!data?.ok || !!data?.success,
          message:
            data?.message ||
            (data?.ok ? "素材已同步到素材库" : data?.msg || "同步到素材库失败"),
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          query,
          maxCount = 10,
          syncToMaterial = true,
          mediaType = "icons",
          color,
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchNounProject ||
          !nativeApi?.syncNounProjectToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Noun Project 采集能力");
        }

        const searchResult = await nativeApi.searchNounProject({
          query: q,
          limit: maxCount,
          mediaType,
          color,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, images: [] },
          };
        }

        const items = searchResult.items;
        const images: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            const targetUrl = item.svgUrl || item.pngUrl || item.image;
            if (syncToMaterial) {
              const syncResult =
                await nativeApi.syncNounProjectToMaterialLibrary(targetUrl, {
                  title: item.title,
                  url: item.url,
                  author: item.author,
                  id: item.id,
                  format: item.format,
                });
              if (syncResult?.success || syncResult?.ok) {
                images.push({
                  url:
                    syncResult.data?.cosUrl ||
                    syncResult.data?.localFilePath ||
                    syncResult.cosUrl,
                  originUrl: targetUrl,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadNounProjectAsset({
                imageUrl: targetUrl,
              });
              if (dl?.ok) {
                images.push({ url: dl.filePath, originUrl: targetUrl });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("nounproject");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, images },
        };
      }

      throw new Error(`未实现的 Noun Project 命令: ${command.action}`);
    },
  });
  registerLocalService({
    key: "iconify",
    pluginKey: "iconify",
    label: "Iconify 图标聚合平台",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.getIconifyStatus) {
        return {
          label: "Iconify 图标聚合平台",
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: "当前为浏览器环境，未注入桌面端 Iconify 能力",
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }

      const status = await nativeApi.getIconifyStatus();
      const connected = true;
      const available = true;

      return {
        label: "Iconify 图标聚合平台",
        connected,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || "Iconify 可用",
        endpoint: "https://icon-sets.iconify.design/",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "download",
          "sync",
          "collect",
        ],
        details: {
          siteAvailable: true,
          runtime: "desktop",
        },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      if (command.action === "search") {
        const {
          keyword,
          query,
          limit = 20,
          page = 1,
          prefix,
          color,
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (!nativeApi?.searchIconify) {
          throw new Error("当前环境未注入桌面端 Iconify 搜索能力");
        }
        const result = await nativeApi.searchIconify({
          query: q,
          limit,
          page,
          prefix,
          color,
        });
        return {
          success: result?.success ?? false,
          message: result?.success
            ? `搜索完成: ${result?.count || 0} 条`
            : result?.error || "搜索失败",
          data: result,
        };
      }

      if (command.action === "download") {
        const { imageUrl, filename, color } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Iconify 图标链接");
        }
        if (!nativeApi?.downloadIconifyIcon) {
          throw new Error("当前环境未注入桌面端 Iconify 下载能力");
        }
        const data = await nativeApi.downloadIconifyIcon({
          imageUrl,
          filename,
          color,
        });
        return {
          success: !!data?.ok,
          message: data?.ok ? "图标下载完成" : data?.msg || "下载失败",
          data,
        };
      }

      if (command.action === "sync") {
        const { imageUrl, metadata } = command.payload || {};
        const nativeApi = getNativeApi() as any;
        if (!imageUrl) {
          throw new Error("缺少 Iconify 图标链接");
        }
        if (!nativeApi?.syncIconifyToMaterialLibrary) {
          throw new Error("当前环境未注入桌面端 Iconify 同步能力");
        }
        const data = await nativeApi.syncIconifyToMaterialLibrary(
          imageUrl,
          metadata,
        );
        await syncServiceRuntime("iconify");
        return {
          success: !!data?.ok || !!data?.success,
          message:
            data?.message ||
            (data?.ok ? "图标已同步到素材库" : data?.msg || "同步到素材库失败"),
          data,
        };
      }

      if (command.action === "collect") {
        const {
          keyword,
          query,
          maxCount = 10,
          syncToMaterial = true,
          prefix,
          color,
        } = command.payload || {};
        const q = query || keyword;
        if (!q) {
          throw new Error("缺少搜索关键词");
        }
        const nativeApi = getNativeApi() as any;
        if (
          !nativeApi?.searchIconify ||
          !nativeApi?.syncIconifyToMaterialLibrary
        ) {
          throw new Error("当前环境未注入桌面端 Iconify 采集能力");
        }

        const searchResult = await nativeApi.searchIconify({
          query: q,
          limit: maxCount,
          prefix,
          color,
        });
        if (!searchResult?.success || !searchResult?.items?.length) {
          return {
            success: false,
            message: searchResult?.error || "搜索失败",
            data: { successCount: 0, failCount: 0, icons: [] },
          };
        }

        const items = searchResult.items;
        const icons: any[] = [];
        let successCount = 0;
        let failCount = 0;

        for (const item of items) {
          try {
            const targetUrl = item.svgUrl || item.image;
            if (syncToMaterial) {
              const syncResult = await nativeApi.syncIconifyToMaterialLibrary(
                targetUrl,
                {
                  title: item.title,
                  url: item.url,
                  author: item.author,
                  width: item.width,
                  height: item.height,
                  id: item.id,
                  prefix: item.prefix,
                  color,
                },
              );
              if (syncResult?.success || syncResult?.ok) {
                icons.push({
                  url:
                    syncResult.data?.cosUrl ||
                    syncResult.data?.localFilePath ||
                    syncResult.cosUrl,
                  originUrl: targetUrl,
                  width: item.width ?? null,
                  height: item.height ?? null,
                });
                successCount++;
              } else {
                failCount++;
              }
            } else {
              const dl = await nativeApi.downloadIconifyIcon({
                imageUrl: targetUrl,
              });
              if (dl?.ok) {
                icons.push({ url: dl.filePath, originUrl: targetUrl });
                successCount++;
              } else {
                failCount++;
              }
            }
          } catch {
            failCount++;
          }
        }

        await syncServiceRuntime("iconify");
        return {
          success: true,
          message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
          data: { successCount, failCount, icons },
        };
      }

      throw new Error(`未实现的 Iconify 命令: ${command.action}`);
    },
  });

  // ── 通用采集引擎（Source-as-Code）─────────────────────────────
  // 执行服务端下发的采集源代码；新增采集源无需更新客户端。
  registerLocalService({
    key: "collectEngine",
    pluginKey: "collect-engine",
    label: "通用采集引擎",
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => ({
      label: "通用采集引擎",
      connected: true,
      available: true,
      status: "connected",
      state: "idle",
      busy: false,
      message: "通用采集引擎可用",
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
      supportedCommands: ["refreshRuntime", "health", "run", "search", "list", "download"],
    }),
    execute: async (command) => {
      const nativeApi = getNativeApi() as any;
      const payload = command.payload || {};
      const action = command.action;

      if (action === "refreshRuntime" || action === "health") {
        return { success: true, message: "通用采集引擎可用", data: { engineVersion: 1 } };
      }

      const sourceId = String(payload.sourceId || "").trim();
      if (!sourceId) {
        throw new Error("缺少 sourceId");
      }
      // 方法名不设白名单：action="run" 时取 payload.action，否则 action 本身就是方法 key
      // （源自己声明 methods[].key，引擎按同名 hook 调用，未实现会由引擎报错）
      const hookAction =
        action === "run" ? String(payload.action || "search") : String(action || "");
      if (!hookAction) {
        throw new Error(`未实现的采集命令: ${action}`);
      }

      // 从服务端拉取源代码（request 封装自带鉴权）
      const requestMod = await import("../api/request");
      const request = (requestMod as any).default || requestMod;
      const codePayload = await request.get({
        url: `/collect/sources/${encodeURIComponent(sourceId)}/code`,
      });
      const codeData = codePayload?.data || codePayload;
      if (!codeData?.code) {
        throw new Error(`拉取采集源代码失败: ${sourceId}`);
      }

      if (!nativeApi?.executeCapability) {
        throw new Error("当前环境未注入能力执行桥");
      }
      const result = await nativeApi.executeCapability("collect", "run", {
        sourceId,
        sourceVersion: codeData.version,
        code: codeData.code,
        action: hookAction,
        params: payload.params || {},
        meta: codeData.meta,
        secrets: payload.secrets || {},
      });
      if (!result?.success) {
        throw new Error(result?.error || "采集执行失败");
      }
      return { success: true, message: result?.message || "采集完成", data: result?.data };
    },
  });
}

registerLocalService({
  key: "vecteezy",
  pluginKey: "vecteezy",
  label: "Vecteezy 免版税素材",
  getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
    const nativeApi = getNativeApi() as any;
    if (!nativeApi?.getVecteezyStatus) {
      return {
        label: "Vecteezy 免版税素材",
        connected: false,
        available: false,
        status: "disconnected",
        state: "offline",
        busy: false,
        message: "当前为浏览器环境，未注入桌面端 Vecteezy 能力",
        endpoint: "",
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: ["refreshRuntime", "health"],
        details: { runtime: "browser" },
      } as Partial<ClientServiceStatus>;
    }

    const status = await nativeApi.getVecteezyStatus();
    const connected = true;
    const available = true;

    return {
      label: "Vecteezy 免版税素材",
      connected,
      available,
      status: available ? "connected" : "error",
      state: available ? "idle" : "error",
      busy: false,
      message: status?.message || "Vecteezy 可用",
      endpoint: "https://www.vecteezy.com/",
      lastCheckedAt: new Date().toISOString(),
      lastError: available ? null : status?.message || null,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "search",
        "download",
        "sync",
        "collect",
      ],
      details: {
        siteAvailable: true,
        runtime: "desktop",
      },
    } as Partial<ClientServiceStatus>;
  },
  execute: async (command) => {
    if (command.action === "search") {
      const {
        keyword,
        query,
        limit = 20,
        page = 1,
        mediaType = "photos",
      } = command.payload || {};
      const q = query || keyword;
      if (!q) {
        throw new Error("缺少搜索关键词");
      }
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.searchVecteezy) {
        throw new Error("当前环境未注入桌面端 Vecteezy 搜索能力");
      }
      const result = await nativeApi.searchVecteezy({
        query: q,
        limit,
        page,
        mediaType,
      });
      return {
        success: result?.success ?? false,
        message: result?.success
          ? `搜索完成: ${result?.count || 0} 条`
          : result?.error || "搜索失败",
        data: result,
      };
    }

    if (command.action === "download") {
      const { imageUrl, filename, format } = command.payload || {};
      const nativeApi = getNativeApi() as any;
      if (!imageUrl) {
        throw new Error("缺少 Vecteezy 素材链接");
      }
      if (!nativeApi?.downloadVecteezyAsset) {
        throw new Error("当前环境未注入桌面端 Vecteezy 下载能力");
      }
      const data = await nativeApi.downloadVecteezyAsset({
        imageUrl,
        filename,
        format,
      });
      return {
        success: !!data?.ok,
        message: data?.ok ? "素材下载完成" : data?.msg || "下载失败",
        data,
      };
    }

    if (command.action === "sync") {
      const { imageUrl, metadata } = command.payload || {};
      const nativeApi = getNativeApi() as any;
      if (!imageUrl) {
        throw new Error("缺少 Vecteezy 素材链接");
      }
      if (!nativeApi?.syncVecteezyToMaterialLibrary) {
        throw new Error("当前环境未注入桌面端 Vecteezy 同步能力");
      }
      const data = await nativeApi.syncVecteezyToMaterialLibrary(
        imageUrl,
        metadata,
      );
      await syncServiceRuntime("vecteezy");
      return {
        success: !!data?.ok || !!data?.success,
        message:
          data?.message ||
          (data?.ok ? "素材已同步到素材库" : data?.msg || "同步到素材库失败"),
        data,
      };
    }

    if (command.action === "collect") {
      const {
        keyword,
        query,
        maxCount = 10,
        syncToMaterial = true,
        mediaType = "photos",
      } = command.payload || {};
      const q = query || keyword;
      if (!q) {
        throw new Error("缺少搜索关键词");
      }
      const nativeApi = getNativeApi() as any;
      if (
        !nativeApi?.searchVecteezy ||
        !nativeApi?.syncVecteezyToMaterialLibrary
      ) {
        throw new Error("当前环境未注入桌面端 Vecteezy 采集能力");
      }

      const searchResult = await nativeApi.searchVecteezy({
        query: q,
        limit: maxCount,
        mediaType,
      });
      if (!searchResult?.success || !searchResult?.items?.length) {
        return {
          success: false,
          message: searchResult?.error || "搜索失败",
          data: { successCount: 0, failCount: 0, images: [] },
        };
      }

      const items = searchResult.items;
      const images: any[] = [];
      let successCount = 0;
      let failCount = 0;

      for (const item of items) {
        try {
          const targetUrl =
            item.svgUrl || item.pngUrl || item.jpgUrl || item.image;
          if (syncToMaterial) {
            const syncResult = await nativeApi.syncVecteezyToMaterialLibrary(
              targetUrl,
              {
                title: item.title,
                url: item.url,
                author: item.author,
                width: item.width,
                height: item.height,
                id: item.id,
                format: item.format,
                mediaType: item.mediaType,
              },
            );
            if (syncResult?.success || syncResult?.ok) {
              images.push({
                url:
                  syncResult.data?.cosUrl ||
                  syncResult.data?.localFilePath ||
                  syncResult.cosUrl,
                originUrl: targetUrl,
                width: item.width ?? null,
                height: item.height ?? null,
              });
              successCount++;
            } else {
              failCount++;
            }
          } else {
            const dl = await nativeApi.downloadVecteezyAsset({
              imageUrl: targetUrl,
              format: item.format,
            });
            if (dl?.ok) {
              images.push({ url: dl.filePath, originUrl: targetUrl });
              successCount++;
            } else {
              failCount++;
            }
          }
        } catch {
          failCount++;
        }
      }

      await syncServiceRuntime("vecteezy");
      return {
        success: true,
        message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
        data: { successCount, failCount, images },
      };
    }

    throw new Error(`未实现的 Vecteezy 命令: ${command.action}`);
  },
});

registerLocalService({
  key: "openmoji",
  pluginKey: "openmoji",
  label: "OpenMoji 开源 Emoji",
  getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
    const nativeApi = getNativeApi() as any;
    if (!nativeApi?.getOpenMojiStatus) {
      return {
        label: "OpenMoji 开源 Emoji",
        connected: false,
        available: false,
        status: "disconnected",
        state: "offline",
        busy: false,
        message: "当前为浏览器环境，未注入桌面端 OpenMoji 能力",
        endpoint: "",
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: ["refreshRuntime", "health"],
        details: { runtime: "browser" },
      } as Partial<ClientServiceStatus>;
    }
    const status = await nativeApi.getOpenMojiStatus();
    const available = true;
    return {
      label: "OpenMoji 开源 Emoji",
      connected: true,
      available,
      status: available ? "connected" : "error",
      state: available ? "idle" : "error",
      busy: false,
      message: status?.message || "OpenMoji 可用",
      endpoint: "https://openmoji.org/",
      lastCheckedAt: new Date().toISOString(),
      lastError: available ? null : status?.message || null,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "search",
        "download",
        "sync",
        "collect",
      ],
      details: { siteAvailable: true, runtime: "desktop" },
    } as Partial<ClientServiceStatus>;
  },
  execute: async (command) => {
    if (command.action === "search") {
      const {
        keyword,
        query,
        limit = 20,
        page = 1,
        style,
        group,
      } = command.payload || {};
      const q = query || keyword;
      if (!q) throw new Error("缺少搜索关键词");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.searchOpenMoji)
        throw new Error("当前环境未注入桌面端 OpenMoji 搜索能力");
      const result = await nativeApi.searchOpenMoji({
        query: q,
        limit,
        page,
        style,
        group,
      });
      return {
        success: result?.success ?? false,
        message: result?.success
          ? `搜索完成: ${result?.count || 0} 条`
          : result?.error || "搜索失败",
        data: result,
      };
    }
    if (command.action === "download") {
      const { imageUrl, filename, style } = command.payload || {};
      if (!imageUrl) throw new Error("缺少 OpenMoji 图片链接");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.downloadOpenMojiEmoji)
        throw new Error("当前环境未注入桌面端 OpenMoji 下载能力");
      const data = await nativeApi.downloadOpenMojiEmoji({
        imageUrl,
        filename,
        style,
      });
      return {
        success: !!data?.ok,
        message: data?.ok ? "下载完成" : data?.msg || "下载失败",
        data,
      };
    }
    if (command.action === "sync") {
      const { imageUrl, metadata } = command.payload || {};
      if (!imageUrl) throw new Error("缺少 OpenMoji 图片链接");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.syncOpenMojiToMaterialLibrary)
        throw new Error("当前环境未注入桌面端 OpenMoji 同步能力");
      const data = await nativeApi.syncOpenMojiToMaterialLibrary(
        imageUrl,
        metadata,
      );
      await syncServiceRuntime("openmoji");
      return {
        success: !!data?.ok || !!data?.success,
        message:
          data?.message ||
          (data?.ok ? "素材已同步到素材库" : data?.msg || "同步失败"),
        data,
      };
    }
    if (command.action === "collect") {
      const {
        keyword,
        query,
        maxCount = 10,
        syncToMaterial = true,
        style,
      } = command.payload || {};
      const q = query || keyword;
      if (!q) throw new Error("缺少搜索关键词");
      const nativeApi = getNativeApi() as any;
      if (
        !nativeApi?.searchOpenMoji ||
        !nativeApi?.syncOpenMojiToMaterialLibrary
      )
        throw new Error("当前环境未注入桌面端 OpenMoji 采集能力");
      const searchResult = await nativeApi.searchOpenMoji({
        query: q,
        limit: maxCount,
        style,
      });
      if (!searchResult?.success || !searchResult?.items?.length)
        return {
          success: false,
          message: searchResult?.error || "搜索失败",
          data: { successCount: 0, failCount: 0, images: [] },
        };
      const items = searchResult.items;
      const images: any[] = [];
      let successCount = 0;
      let failCount = 0;
      for (const item of items) {
        try {
          const targetUrl = item.svgUrl || item.image;
          if (syncToMaterial) {
            const syncResult = await nativeApi.syncOpenMojiToMaterialLibrary(
              targetUrl,
              {
                title: item.title,
                url: item.url,
                hexcode: item.hexcode,
                id: item.id,
              },
            );
            if (syncResult?.success || syncResult?.ok) {
              images.push({
                url: syncResult.data?.cosUrl || syncResult.cosUrl,
                originUrl: targetUrl,
              });
              successCount++;
            } else {
              failCount++;
            }
          } else {
            const dl = await nativeApi.downloadOpenMojiEmoji({
              imageUrl: targetUrl,
            });
            if (dl?.ok) {
              images.push({ url: dl.filePath, originUrl: targetUrl });
              successCount++;
            } else {
              failCount++;
            }
          }
        } catch {
          failCount++;
        }
      }
      await syncServiceRuntime("openmoji");
      return {
        success: true,
        message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
        data: { successCount, failCount, images },
      };
    }
    throw new Error(`未实现的 OpenMoji 命令: ${command.action}`);
  },
});

registerLocalService({
  key: "google-icons",
  pluginKey: "google-icons",
  label: "Google Material Icons",
  getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
    const nativeApi = getNativeApi() as any;
    if (!nativeApi?.getGoogleIconsStatus) {
      return {
        label: "Google Material Icons",
        connected: false,
        available: false,
        status: "disconnected",
        state: "offline",
        busy: false,
        message: "当前为浏览器环境，未注入桌面端 Google Icons 能力",
        endpoint: "",
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: ["refreshRuntime", "health"],
        details: { runtime: "browser" },
      } as Partial<ClientServiceStatus>;
    }
    const status = await nativeApi.getGoogleIconsStatus();
    const available = true;
    return {
      label: "Google Material Icons",
      connected: true,
      available,
      status: available ? "connected" : "error",
      state: available ? "idle" : "error",
      busy: false,
      message: status?.message || "Google Icons 可用",
      endpoint: "https://fonts.google.com/icons",
      lastCheckedAt: new Date().toISOString(),
      lastError: available ? null : status?.message || null,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "search",
        "download",
        "sync",
        "collect",
      ],
      details: { siteAvailable: true, runtime: "desktop" },
    } as Partial<ClientServiceStatus>;
  },
  execute: async (command) => {
    if (command.action === "search") {
      const {
        keyword,
        query,
        limit = 20,
        page = 1,
        style,
        size,
      } = command.payload || {};
      const q = query || keyword;
      if (!q) throw new Error("缺少搜索关键词");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.searchGoogleIcons)
        throw new Error("当前环境未注入桌面端 Google Icons 搜索能力");
      const result = await nativeApi.searchGoogleIcons({
        query: q,
        limit,
        page,
        style,
        size,
      });
      return {
        success: result?.success ?? false,
        message: result?.success
          ? `搜索完成: ${result?.count || 0} 条`
          : result?.error || "搜索失败",
        data: result,
      };
    }
    if (command.action === "download") {
      const { imageUrl, filename, style } = command.payload || {};
      if (!imageUrl) throw new Error("缺少 Google Icon 链接");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.downloadGoogleIcon)
        throw new Error("当前环境未注入桌面端 Google Icons 下载能力");
      const data = await nativeApi.downloadGoogleIcon({
        imageUrl,
        filename,
        style,
      });
      return {
        success: !!data?.ok,
        message: data?.ok ? "图标下载完成" : data?.msg || "下载失败",
        data,
      };
    }
    if (command.action === "sync") {
      const { imageUrl, metadata } = command.payload || {};
      if (!imageUrl) throw new Error("缺少 Google Icon 链接");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.syncGoogleIconsToMaterialLibrary)
        throw new Error("当前环境未注入桌面端 Google Icons 同步能力");
      const data = await nativeApi.syncGoogleIconsToMaterialLibrary(
        imageUrl,
        metadata,
      );
      await syncServiceRuntime("google-icons");
      return {
        success: !!data?.ok || !!data?.success,
        message:
          data?.message ||
          (data?.ok ? "素材已同步到素材库" : data?.msg || "同步失败"),
        data,
      };
    }
    if (command.action === "collect") {
      const {
        keyword,
        query,
        maxCount = 10,
        syncToMaterial = true,
        style,
      } = command.payload || {};
      const q = query || keyword;
      if (!q) throw new Error("缺少搜索关键词");
      const nativeApi = getNativeApi() as any;
      if (
        !nativeApi?.searchGoogleIcons ||
        !nativeApi?.syncGoogleIconsToMaterialLibrary
      )
        throw new Error("当前环境未注入桌面端 Google Icons 采集能力");
      const searchResult = await nativeApi.searchGoogleIcons({
        query: q,
        limit: maxCount,
        style,
      });
      if (!searchResult?.success || !searchResult?.items?.length)
        return {
          success: false,
          message: searchResult?.error || "搜索失败",
          data: { successCount: 0, failCount: 0, images: [] },
        };
      const items = searchResult.items;
      const images: any[] = [];
      let successCount = 0;
      let failCount = 0;
      for (const item of items) {
        try {
          const targetUrl = item.svgUrl || item.image;
          if (syncToMaterial) {
            const syncResult = await nativeApi.syncGoogleIconsToMaterialLibrary(
              targetUrl,
              { title: item.title, url: item.url, id: item.id },
            );
            if (syncResult?.success || syncResult?.ok) {
              images.push({
                url: syncResult.data?.cosUrl || syncResult.cosUrl,
                originUrl: targetUrl,
              });
              successCount++;
            } else {
              failCount++;
            }
          } else {
            const dl = await nativeApi.downloadGoogleIcon({
              imageUrl: targetUrl,
            });
            if (dl?.ok) {
              images.push({ url: dl.filePath, originUrl: targetUrl });
              successCount++;
            } else {
              failCount++;
            }
          }
        } catch {
          failCount++;
        }
      }
      await syncServiceRuntime("google-icons");
      return {
        success: true,
        message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
        data: { successCount, failCount, images },
      };
    }
    throw new Error(`未实现的 Google Icons 命令: ${command.action}`);
  },
});

registerLocalService({
  key: "emojipedia",
  pluginKey: "emojipedia",
  label: "Emojipedia Emoji/Sticker",
  getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
    const nativeApi = getNativeApi() as any;
    if (!nativeApi?.getEmojipediaStatus) {
      return {
        label: "Emojipedia Emoji/Sticker",
        connected: false,
        available: false,
        status: "disconnected",
        state: "offline",
        busy: false,
        message: "当前为浏览器环境，未注入桌面端 Emojipedia 能力",
        endpoint: "",
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: ["refreshRuntime", "health"],
        details: { runtime: "browser" },
      } as Partial<ClientServiceStatus>;
    }
    const status = await nativeApi.getEmojipediaStatus();
    const available = true;
    return {
      label: "Emojipedia Emoji/Sticker",
      connected: true,
      available,
      status: available ? "connected" : "error",
      state: available ? "idle" : "error",
      busy: false,
      message: status?.message || "Emojipedia 可用",
      endpoint: "https://emojipedia.org/",
      lastCheckedAt: new Date().toISOString(),
      lastError: available ? null : status?.message || null,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "search",
        "download",
        "sync",
        "collect",
      ],
      details: { siteAvailable: true, runtime: "desktop" },
    } as Partial<ClientServiceStatus>;
  },
  execute: async (command) => {
    if (command.action === "search") {
      const {
        keyword,
        query,
        limit = 20,
        page = 1,
        category,
        platform,
      } = command.payload || {};
      const q = query || keyword;
      if (!q) throw new Error("缺少搜索关键词");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.searchEmojipedia)
        throw new Error("当前环境未注入桌面端 Emojipedia 搜索能力");
      const result = await nativeApi.searchEmojipedia({
        query: q,
        limit,
        page,
        category,
        platform,
      });
      return {
        success: result?.success ?? false,
        message: result?.success
          ? `搜索完成: ${result?.count || 0} 条`
          : result?.error || "搜索失败",
        data: result,
      };
    }
    if (command.action === "download") {
      const { imageUrl, filename, platform } = command.payload || {};
      if (!imageUrl) throw new Error("缺少 Emojipedia 图片链接");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.downloadEmojipediaItem)
        throw new Error("当前环境未注入桌面端 Emojipedia 下载能力");
      const data = await nativeApi.downloadEmojipediaItem({
        imageUrl,
        filename,
        platform,
      });
      return {
        success: !!data?.ok,
        message: data?.ok ? "图片下载完成" : data?.msg || "下载失败",
        data,
      };
    }
    if (command.action === "sync") {
      const { imageUrl, metadata } = command.payload || {};
      if (!imageUrl) throw new Error("缺少 Emojipedia 图片链接");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.syncEmojipediaToMaterialLibrary)
        throw new Error("当前环境未注入桌面端 Emojipedia 同步能力");
      const data = await nativeApi.syncEmojipediaToMaterialLibrary(
        imageUrl,
        metadata,
      );
      await syncServiceRuntime("emojipedia");
      return {
        success: !!data?.ok || !!data?.success,
        message:
          data?.message ||
          (data?.ok ? "素材已同步到素材库" : data?.msg || "同步失败"),
        data,
      };
    }
    if (command.action === "collect") {
      const {
        keyword,
        query,
        maxCount = 10,
        syncToMaterial = true,
        category,
      } = command.payload || {};
      const q = query || keyword;
      if (!q) throw new Error("缺少搜索关键词");
      const nativeApi = getNativeApi() as any;
      if (
        !nativeApi?.searchEmojipedia ||
        !nativeApi?.syncEmojipediaToMaterialLibrary
      )
        throw new Error("当前环境未注入桌面端 Emojipedia 采集能力");
      const searchResult = await nativeApi.searchEmojipedia({
        query: q,
        limit: maxCount,
        category,
      });
      if (!searchResult?.success || !searchResult?.items?.length)
        return {
          success: false,
          message: searchResult?.error || "搜索失败",
          data: { successCount: 0, failCount: 0, images: [] },
        };
      const items = searchResult.items;
      const images: any[] = [];
      let successCount = 0;
      let failCount = 0;
      for (const item of items) {
        try {
          const targetUrl = item.image;
          if (syncToMaterial) {
            const syncResult = await nativeApi.syncEmojipediaToMaterialLibrary(
              targetUrl,
              {
                title: item.title,
                url: item.url,
                id: item.id,
                platform: item.platform,
              },
            );
            if (syncResult?.success || syncResult?.ok) {
              images.push({
                url: syncResult.data?.cosUrl || syncResult.cosUrl,
                originUrl: targetUrl,
              });
              successCount++;
            } else {
              failCount++;
            }
          } else {
            const dl = await nativeApi.downloadEmojipediaItem({
              imageUrl: targetUrl,
            });
            if (dl?.ok) {
              images.push({ url: dl.filePath, originUrl: targetUrl });
              successCount++;
            } else {
              failCount++;
            }
          }
        } catch {
          failCount++;
        }
      }
      await syncServiceRuntime("emojipedia");
      return {
        success: true,
        message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
        data: { successCount, failCount, images },
      };
    }
    throw new Error(`未实现的 Emojipedia 命令: ${command.action}`);
  },
});

registerLocalService({
  key: "svgrepo",
  pluginKey: "svgrepo",
  label: "SVGRepo 50万+开源矢量",
  getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
    const nativeApi = getNativeApi() as any;
    if (!nativeApi?.getSvgrepoStatus) {
      return {
        label: "SVGRepo 50万+开源矢量",
        connected: false,
        available: false,
        status: "disconnected",
        state: "offline",
        busy: false,
        message: "当前为浏览器环境，未注入桌面端 SVGRepo 能力",
        endpoint: "",
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: ["refreshRuntime", "health"],
        details: { runtime: "browser" },
      } as Partial<ClientServiceStatus>;
    }
    const status = await nativeApi.getSvgrepoStatus();
    const available = true;
    return {
      label: "SVGRepo 50万+开源矢量",
      connected: true,
      available,
      status: available ? "connected" : "error",
      state: available ? "idle" : "error",
      busy: false,
      message: status?.message || "SVGRepo 可用",
      endpoint: "https://www.svgrepo.com/",
      lastCheckedAt: new Date().toISOString(),
      lastError: available ? null : status?.message || null,
      supportedCommands: [
        "refreshRuntime",
        "health",
        "search",
        "download",
        "sync",
        "collect",
      ],
      details: { siteAvailable: true, runtime: "desktop" },
    } as Partial<ClientServiceStatus>;
  },
  execute: async (command) => {
    if (command.action === "search") {
      const {
        keyword,
        query,
        limit = 24,
        page = 1,
        style,
      } = command.payload || {};
      const q = query || keyword;
      if (!q) throw new Error("缺少搜索关键词");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.searchSvgrepo)
        throw new Error("当前环境未注入桌面端 SVGRepo 搜索能力");
      const result = await nativeApi.searchSvgrepo({
        query: q,
        limit,
        page,
        style,
      });
      return {
        success: result?.success ?? false,
        message: result?.success
          ? `搜索完成: ${result?.count || 0} 条`
          : result?.error || "搜索失败",
        data: result,
      };
    }
    if (command.action === "download") {
      const { imageUrl, filename } = command.payload || {};
      if (!imageUrl) throw new Error("缺少 SVG 矢量链接");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.downloadSvgrepoImage)
        throw new Error("当前环境未注入桌面端 SVGRepo 下载能力");
      const data = await nativeApi.downloadSvgrepoImage({ imageUrl, filename });
      return {
        success: !!data?.ok,
        message: data?.ok ? "矢量下载完成" : data?.msg || "下载失败",
        data,
      };
    }
    if (command.action === "sync") {
      const { imageUrl, metadata } = command.payload || {};
      if (!imageUrl) throw new Error("缺少 SVG 矢量链接");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.syncSvgrepoToMaterialLibrary)
        throw new Error("当前环境未注入桌面端 SVGRepo 同步能力");
      const data = await nativeApi.syncSvgrepoToMaterialLibrary(
        imageUrl,
        metadata,
      );
      await syncServiceRuntime("svgrepo");
      return {
        success: !!data?.ok || !!data?.success,
        message:
          data?.message ||
          (data?.ok ? "素材已同步到素材库" : data?.msg || "同步失败"),
        data,
      };
    }
    if (command.action === "collect") {
      const {
        keyword,
        query,
        maxCount = 12,
        syncToMaterial = true,
        style,
      } = command.payload || {};
      const q = query || keyword;
      if (!q) throw new Error("缺少搜索关键词");
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.searchSvgrepo || !nativeApi?.syncSvgrepoToMaterialLibrary)
        throw new Error("当前环境未注入桌面端 SVGRepo 采集能力");
      const searchResult = await nativeApi.searchSvgrepo({
        query: q,
        limit: maxCount,
        style,
      });
      if (!searchResult?.success || !searchResult?.items?.length)
        return {
          success: false,
          message: searchResult?.error || "搜索失败",
          data: { successCount: 0, failCount: 0, images: [] },
        };
      const items = searchResult.items;
      const images: any[] = [];
      let successCount = 0;
      let failCount = 0;
      for (const item of items) {
        try {
          const targetUrl = item.svgUrl || item.image;
          if (syncToMaterial) {
            const syncResult = await nativeApi.syncSvgrepoToMaterialLibrary(
              targetUrl,
              {
                title: item.title,
                url: item.url,
                id: item.id,
                style: item.style,
              },
            );
            if (syncResult?.success || syncResult?.ok) {
              images.push({
                url: syncResult.data?.cosUrl || syncResult.cosUrl,
                originUrl: targetUrl,
              });
              successCount++;
            } else {
              failCount++;
            }
          } else {
            const dl = await nativeApi.downloadSvgrepoImage({
              imageUrl: targetUrl,
            });
            if (dl?.ok) {
              images.push({ url: dl.filePath, originUrl: targetUrl });
              successCount++;
            } else {
              failCount++;
            }
          }
        } catch {
          failCount++;
        }
      }
      await syncServiceRuntime("svgrepo");
      return {
        success: true,
        message: `采集完成: 成功 ${successCount} 个, 失败 ${failCount} 个`,
        data: { successCount, failCount, images },
      };
    }
    throw new Error(`未实现的 SVGRepo 命令: ${command.action}`);
  },
});

// ══════════════════════════════════════════════════════════════
// 新闻数据类服务注册 (22平台)
// ══════════════════════════════════════════════════════════════

const newsServicesConfig = [
  // ── 国内新闻 ──────────────────────────────────────────────
  {
    key: "thepaper",
    label: "澎湃新闻",
    searchFn: (api: any, p: any) =>
      api.fetchThePaper({
        category: p.category || "all",
        query: p.keyword || p.query,
      }),
    statusFn: (api: any) => api.getThePaperStatus(),
  },
  {
    key: "36kr",
    label: "36氪",
    searchFn: (api: any, p: any) =>
      api.search36Kr({
        category: p.category || "all",
        query: p.keyword || p.query,
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.get36KrStatus(),
  },
  {
    key: "huxiu",
    label: "虎嗅",
    searchFn: (api: any, p: any) =>
      api.searchHuxiu({
        category: p.category || "all",
        query: p.keyword || p.query,
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getHuxiuStatus(),
  },
  {
    key: "sspai",
    label: "少数派",
    searchFn: (api: any, p: any) =>
      api.fetchSspai({
        category: p.category || p.keyword || p.query || "all",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getSspaiStatus(),
  },
  {
    key: "govcn",
    label: "中国政府网",
    searchFn: (api: any, p: any) =>
      api.fetchGovCN({
        category: p.category || p.keyword || p.query || "policy",
      }),
    statusFn: (api: any) => api.getGovCNStatus(),
  },

  // ── 国外新闻 ──────────────────────────────────────────────
  {
    key: "hackernews",
    label: "Hacker News 热帖",
    searchFn: (api: any, p: any) =>
      api.searchHN({
        type: p.type || p.keyword || p.query || "ai",
        options: { maxCount: p.maxCount || 10, minScore: p.minScore },
      }),
    statusFn: (api: any) => api.getHNStatus(),
  },
  {
    key: "github",
    label: "GitHub 趋势仓库",
    searchFn: (api: any, p: any) =>
      api.searchGithub({
        query: p.keyword || p.query || "ai",
        options: {
          maxCount: p.maxCount || 10,
          language: p.language,
          sort: p.sort,
        },
      }),
    statusFn: (api: any) => api.getGithubStatus(),
  },
  {
    key: "wired",
    label: "Wired",
    searchFn: (api: any, p: any) =>
      api.fetchWired({
        category: p.category || p.keyword || p.query || "all",
      }),
    statusFn: (api: any) => api.getWiredStatus(),
  },
  {
    key: "mittechreview",
    label: "MIT Technology Review",
    searchFn: (api: any, p: any) =>
      api.fetchMIT({
        category: p.category || p.keyword || p.query || "all",
      }),
    statusFn: (api: any) => api.getMITStatus(),
  },
  {
    key: "apnews",
    label: "AP News",
    searchFn: (api: any, p: any) =>
      api.fetchApnews({
        category: p.category || p.keyword || p.query || "technology",
      }),
    statusFn: (api: any) => api.getApnewsStatus(),
  },
  {
    key: "npr",
    label: "NPR 新闻",
    searchFn: (api: any, p: any) =>
      api.fetchNPR({
        category: p.category || p.keyword || p.query || "all",
      }),
    statusFn: (api: any) => api.getNPRStatus(),
  },
  {
    key: "nprtechnology",
    label: "NPR Technology",
    searchFn: (api: any, p: any) =>
      api.fetchNprtechnology({
        category: p.category || p.keyword || p.query || "technology",
      }),
    statusFn: (api: any) => api.getNprtechnologyStatus(),
  },
  {
    key: "bbctechnology",
    label: "BBC Technology",
    searchFn: (api: any, p: any) =>
      api.fetchBbctechnology({
        category: p.category || p.keyword || p.query || "technology",
      }),
    statusFn: (api: any) => api.getBbctechnologyStatus(),
  },

  // ── 娱乐影视 ──────────────────────────────────────────────
  {
    key: "douban_movie",
    label: "豆瓣电影",
    searchFn: (api: any, p: any) =>
      api.fetchDoubanMovie({
        category: p.category || p.keyword || p.query || "hot",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getDoubanMovieStatus(),
  },
  {
    key: "douban_book",
    label: "豆瓣读书",
    searchFn: (api: any, p: any) =>
      api.fetchDoubanBook({
        category: p.category || p.keyword || p.query || "hot",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getDoubanBookStatus(),
  },
  {
    key: "variety",
    label: "Variety",
    searchFn: (api: any, p: any) =>
      api.fetchVariety({
        category: p.category || p.keyword || p.query || "all",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getVarietyStatus(),
  },
  {
    key: "deadline",
    label: "Deadline",
    searchFn: (api: any, p: any) =>
      api.fetchDeadline({
        category: p.category || p.keyword || p.query || "all",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getDeadlineStatus(),
  },
  {
    key: "billboard",
    label: "Billboard",
    searchFn: (api: any, p: any) =>
      api.fetchBillboard({
        category: p.category || p.keyword || p.query || "all",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getBillboardStatus(),
  },
  {
    key: "ign",
    label: "IGN",
    searchFn: (api: any, p: any) =>
      api.fetchIGN({
        category: p.category || p.keyword || p.query || "all",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getIGNStatus(),
  },

  // ── 体育 ─────────────────────────────────────────────────
  {
    key: "flashscore",
    label: "Flashscore",
    searchFn: (api: any, p: any) =>
      api.fetchFlashScore({
        category: p.category || p.keyword || p.query || "all",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getFlashScoreStatus(),
  },

  // ── 政府数据 ─────────────────────────────────────────────
  {
    key: "sse",
    label: "上交所",
    searchFn: (api: any, p: any) =>
      api.fetchSSE({
        category: p.category || p.keyword || p.query || "news",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getSSEStatus(),
  },
  {
    key: "worldometers",
    label: "Worldometers",
    searchFn: (api: any, p: any) =>
      api.fetchWorldometers({
        category: p.category || p.keyword || p.query || "all",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getWorldometersStatus(),
  },
  {
    key: "ourworldindata",
    label: "Our World in Data",
    searchFn: (api: any, p: any) =>
      api.fetchOurWorldInData({
        category: p.category || p.keyword || p.query || "all",
        options: { maxCount: p.maxCount || 10 },
      }),
    statusFn: (api: any) => api.getOurWorldInDataStatus(),
  },
];

for (const cfg of newsServicesConfig) {
  registerLocalService({
    key: cfg.key,
    pluginKey: cfg.key,
    label: cfg.label,
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi) {
        return {
          label: cfg.label,
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: `未注入桌面端 ${cfg.label} 能力`,
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }
      let status: any = { ok: true, available: true };
      try {
        if (cfg.statusFn) status = await cfg.statusFn(nativeApi);
      } catch (e: any) {
        status = { ok: false, available: false, message: e?.message };
      }
      const available = status?.ok !== false && status?.available !== false;
      return {
        label: cfg.label,
        connected: true,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || `${cfg.label} 可用`,
        endpoint: "",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: [
          "refreshRuntime",
          "health",
          "search",
          "collect",
          "fetch",
        ],
        details: { siteAvailable: true, runtime: "desktop" },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi) throw new Error(`当前环境未注入桌面端 ${cfg.label} 能力`);
      const payload = command.payload || {};
      try {
        const res = await cfg.searchFn(nativeApi, payload);
        const rawData = res?.data ?? res;
        const items = rawData?.items ?? (Array.isArray(rawData) ? rawData : []);
        const count = rawData?.count ?? items.length;
        return {
          success: res?.ok !== false && res?.success !== false,
          message: `${cfg.label} 检索完成: 共 ${count} 条`,
          data: {
            successCount: count,
            failCount: 0,
            items,
            count,
            raw: rawData,
          },
        };
      } catch (err: any) {
        return {
          success: false,
          message: err?.message || `${cfg.label} 执行失败`,
          data: { successCount: 0, failCount: 1, items: [] },
        };
      }
    },
  });
}

// ══════════════════════════════════════════════════════════════
// 数据工具类服务注册 (14工具 + Shopify)
// ══════════════════════════════════════════════════════════════

const dataToolsConfig = [
  {
    key: "openmeteo",
    label: "Open-Meteo 天气预报",
    searchFn: (api: any, p: any) =>
      api.searchOpenmeteo({
        latitude: p.latitude ?? 39.9,
        longitude: p.longitude ?? 116.4,
      }),
    statusFn: (api: any) => api.getOpenmeteoStatus(),
  },
  {
    key: "wttr",
    label: "wttr.in 天气",
    searchFn: (api: any, p: any) =>
      api.searchWttr({ city: p.city || "Beijing" }),
    statusFn: (api: any) => api.getWttrStatus(),
  },
  {
    key: "coingecko",
    label: "CoinGecko 加密货币行情",
    searchFn: (api: any, p: any) =>
      api.searchCoingecko({
        ids: p.ids || "bitcoin,ethereum",
        vs_currencies: p.vs_currencies || "usd,cny",
      }),
    statusFn: (api: any) => api.getCoingeckoStatus(),
  },
  {
    key: "frankfurter",
    label: "欧洲央行汇率",
    searchFn: (api: any, p: any) =>
      api.searchFrankfurter({ from: p.from || "USD", to: p.to || "CNY,EUR" }),
    statusFn: (api: any) => api.getFrankfurterStatus(),
  },
  {
    key: "dictionary",
    label: "英语词典",
    searchFn: (api: any, p: any) =>
      api.searchDictionary({ word: p.word || "technology" }),
    statusFn: (api: any) => api.getDictionaryStatus(),
  },
  {
    key: "joke",
    label: "趣味笑话",
    searchFn: (api: any) => api.searchJoke(),
    statusFn: (api: any) => api.getJokeStatus(),
  },
  {
    key: "ipify",
    label: "公网 IP 查询",
    searchFn: (api: any) => api.searchIpify(),
    statusFn: (api: any) => api.getIpifyStatus(),
  },
  {
    key: "sunrisesunset",
    label: "日出日落时间",
    searchFn: (api: any, p: any) =>
      api.searchSunrisesunset({ lat: p.lat ?? 39.9, lng: p.lng ?? 116.4 }),
    statusFn: (api: any) => api.getSunrisesunsetStatus(),
  },
  {
    key: "timeapi",
    label: "全球时区时间",
    searchFn: (api: any, p: any) =>
      api.searchTimeapi({ timezone: p.timezone || "Asia/Shanghai" }),
    statusFn: (api: any) => api.getTimeapiStatus(),
  },
  {
    key: "zippopotam",
    label: "邮编地理查询",
    searchFn: (api: any, p: any) =>
      api.searchZippopotam({
        countryCode: p.countryCode || "us",
        zipCode: p.zipCode || "90210",
      }),
    statusFn: (api: any) => api.getZippopotamStatus(),
  },
  {
    key: "countryis",
    label: "IP 归属国家",
    searchFn: (api: any, p: any) => api.searchCountryis({ ip: p.ip || "8.8.8.8" }),
    statusFn: (api: any) => api.getCountryisStatus(),
  },
  {
    key: "erapi",
    label: "实时外汇汇率",
    searchFn: (api: any, p: any) => api.searchErapi({ base: p.base || "USD" }),
    statusFn: (api: any) => api.getErapiStatus(),
  },
  {
    key: "fawazahmed",
    label: "全球币种汇率",
    searchFn: (api: any, p: any) =>
      api.searchFawazahmed({ base: p.base || "usd" }),
    statusFn: (api: any) => api.getFawazahmedStatus(),
  },
  {
    key: "colorapi",
    label: "颜色代码解析",
    searchFn: (api: any, p: any) =>
      api.searchColorapi({ hex: p.hex || "24B1E0" }),
    statusFn: (api: any) => api.getColorapiStatus(),
  },
  {
    key: "weather_cn",
    label: "中国天气网",
    searchFn: (api: any, p: any) =>
      api.searchWeatherCn({ cityCode: p.cityCode || "101010100" }),
    statusFn: (api: any) => api.getWeatherCnStatus(),
  },
  {
    key: "weather_com",
    label: "Weather.com",
    searchFn: (api: any, p: any) =>
      api.searchWeatherCom({ loc: p.loc || "USNY0996:1:US" }),
    statusFn: (api: any) => api.getWeatherComStatus(),
  },
  {
    key: "yahoo_finance",
    label: "Yahoo Finance",
    searchFn: (api: any, p: any) =>
      api.searchYahooFinance({
        symbol: p.symbol || "AAPL",
        range: p.range || "1d",
        interval: p.interval || "1d",
      }),
    statusFn: (api: any) => api.getYahooFinanceStatus(),
  },
  {
    key: "sina_finance",
    label: "新浪财经",
    searchFn: (api: any, p: any) =>
      api.searchSinaFinance({
        codes: p.codes || "s_sh000001,s_sz399001,s_sz399006",
      }),
    statusFn: (api: any) => api.getSinaFinanceStatus(),
  },
  {
    key: "eastmoney",
    label: "东方财富",
    searchFn: (api: any, p: any) =>
      api.searchEastmoney({ secid: p.secid || "1.000001" }),
    statusFn: (api: any) => api.getEastmoneyStatus(),
  },
  {
    key: "cls_telegraph",
    label: "财联社电报",
    searchFn: (api: any) => api.searchClsTelegraph(),
    statusFn: (api: any) => api.getClsTelegraphStatus(),
  },
  {
    key: "coinmarketcap",
    label: "CoinMarketCap",
    searchFn: (api: any, p: any) =>
      api.searchCoinmarketcap({ limit: p.limit || 20 }),
    statusFn: (api: any) => api.getCoinmarketcapStatus(),
  },
];

for (const cfg of dataToolsConfig) {
  registerLocalService({
    key: cfg.key,
    pluginKey: cfg.key,
    label: cfg.label,
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi) {
        return {
          label: cfg.label,
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: `未注入桌面端 ${cfg.label} 能力`,
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }
      let status: any = { ok: true, available: true };
      try {
        if (cfg.statusFn) status = await cfg.statusFn(nativeApi);
      } catch (e: any) {
        status = { ok: false, available: false, message: e?.message };
      }
      const available = status?.ok !== false && status?.available !== false;
      return {
        label: cfg.label,
        connected: true,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || `${cfg.label} 可用`,
        endpoint: "",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: ["refreshRuntime", "health", "search", "collect", "fetch"],
        details: { siteAvailable: true, runtime: "desktop" },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi) throw new Error(`当前环境未注入桌面端 ${cfg.label} 能力`);
      const payload = command.payload || {};
      try {
        const res = await cfg.searchFn(nativeApi, payload);
        const rawData = res?.data ?? res;
        const items = rawData?.items ?? (Array.isArray(rawData) ? rawData : []);
        const count = rawData?.count ?? items.length;
        return {
          success: res?.ok !== false && res?.success !== false,
          message: `${cfg.label} 检索完成: 共 ${count} 条`,
          data: {
            successCount: count,
            failCount: 0,
            items,
            count,
            raw: rawData,
          },
        };
      } catch (err: any) {
        return {
          success: false,
          message: err?.message || `${cfg.label} 执行失败`,
          data: { successCount: 0, failCount: 1, items: [] },
        };
      }
    },
  });
}

// ══════════════════════════════════════════════════════════════
// 热搜采集服务注册 (21平台)
// ══════════════════════════════════════════════════════════════

const hotsearchConfig = [
  { key: "weibo", label: "微博" },
  { key: "douyin", label: "抖音" },
  { key: "bilibili", label: "哔哩哔哩" },
  { key: "zhihu", label: "知乎" },
  { key: "toutiao", label: "今日头条" },
  { key: "douban", label: "豆瓣" },
  { key: "kuaishou", label: "快手" },
  { key: "v2ex", label: "V2EX" },
  { key: "36kr", label: "36氪" },
  { key: "ithome", label: "IT之家" },
  { key: "google_trends", label: "Google Trends" },
  { key: "hackernews", label: "Hacker News" },
  { key: "github", label: "GitHub" },
  { key: "wikipedia", label: "维基百科" },
  { key: "bbc_news", label: "BBC News" },
  { key: "cnn", label: "CNN" },
  { key: "nytimes", label: "New York Times" },
  { key: "aljazeera", label: "Al Jazeera" },
  { key: "devto", label: "Dev.to" },
  { key: "ebay_trending", label: "eBay Trending" },
  { key: "shopify_trending", label: "Shopify Trending" },
  { key: "baidu", label: "百度热搜" },
  { key: "lobsters", label: "Lobsters" },
  { key: "tencent_news", label: "腾讯新闻" },
  { key: "tencent_tech", label: "腾讯科技" },
  { key: "xiaohongshu", label: "小红书" },
];

for (const cfg of hotsearchConfig) {
  registerLocalService({
    key: cfg.key,
    pluginKey: cfg.key,
    label: cfg.label,
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi) {
        return {
          label: cfg.label,
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: `未注入桌面端热搜能力`,
          endpoint: "",
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }
      let status: any = { ok: true, available: true };
      try {
        status = await nativeApi.hotsearchStatus();
      } catch (e: any) {
        status = { ok: false, available: false, message: e?.message };
      }
      const available = status?.ok !== false && status?.available !== false;
      return {
        label: cfg.label,
        connected: true,
        available,
        status: available ? "connected" : "error",
        state: available ? "idle" : "error",
        busy: false,
        message: status?.message || `${cfg.label} 可用`,
        endpoint: "",
        lastCheckedAt: new Date().toISOString(),
        lastError: available ? null : status?.message || null,
        supportedCommands: ["refreshRuntime", "health", "search", "collect", "fetch"],
        details: { runtime: "desktop" },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi) throw new Error("当前环境未注入桌面端热搜能力");
      const payload = command.payload || {};
      try {
        const res = await nativeApi.hotsearchSearch({ key: cfg.key, ...payload });
        const rawData = res?.data ?? res;
        const items = rawData?.items ?? [];
        const count = rawData?.count ?? items.length;
        const success = res?.ok !== false && rawData?.success !== false && rawData?.error == null;
        return {
          success,
          message: rawData?.error
            ? rawData.error
            : success
              ? `${cfg.label} 采集完成: 共 ${count} 条`
              : `${cfg.label} 执行失败`,
          data: { successCount: count, failCount: success ? 0 : 1, items, count, raw: rawData },
        };
      } catch (err: any) {
        return {
          success: false,
          message: err?.message || `${cfg.label} 执行失败`,
          data: { successCount: 0, failCount: 1, items: [] },
        };
      }
    },
  });
}

// ══════════════════════════════════════════════════════════════
// 抖音精选视频采集服务注册
// ══════════════════════════════════════════════════════════════

registerLocalService({
  key: "douyin_jingxuan",
  pluginKey: "douyin_jingxuan",
  label: "抖音精选获取首页推荐内容",
  getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
    const nativeApi = getNativeApi() as any;
    if (!nativeApi) {
      return {
        label: "抖音精选获取首页推荐内容",
        connected: false,
        available: false,
        status: "disconnected",
        state: "offline",
        busy: false,
        message: "未注入桌面端抖音精选采集能力",
        endpoint: "",
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: ["refreshRuntime", "health"],
        details: { runtime: "browser" },
      } as Partial<ClientServiceStatus>;
    }
    return {
      label: "抖音精选获取首页推荐内容",
      connected: true,
      available: true,
      status: "connected",
      state: "idle",
      busy: false,
      message: "抖音精选采集服务可用",
      endpoint: "",
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
      supportedCommands: ["refreshRuntime", "health", "search", "status"],
      details: { runtime: "desktop" },
    } as Partial<ClientServiceStatus>;
  },
  execute: async (command) => {
    const nativeApi = getNativeApi() as any;
    if (!nativeApi?.executeCapability) {
      throw new Error("当前环境未注入桌面端能力调度器");
    }
    const payload = command.payload || {};
    const action = command.action || "search";

    if (action === "search") {
      const res = await nativeApi.executeCapability("douyin_jingxuan", "search", {
        category: payload.category || "全部",
        limit: payload.limit || payload.maxCount || 20,
        maxCount: payload.maxCount || payload.limit || 20,
        page: payload.page || 1,
      });
      const isOk = res?.ok !== false && res?.success !== false;
      if (!isOk) {
        return {
          success: false,
          message: res?.error || res?.message || "抖音精选采集失败",
          data: { successCount: 0, failCount: 1, items: [], error: res?.error || res?.message },
        };
      }
      const realData = res?.data?.data || res?.data || res || {};
      const items = realData?.items || [];
      const count = realData?.count ?? items.length;
      return {
        success: true,
        message: `抖音精选采集完成: 共 ${count} 条`,
        data: {
          success: true,
          successCount: count,
          failCount: 0,
          items,
          count,
          page: realData?.page || 1,
          nextPage: realData?.nextPage || null,
          category: realData?.category || payload.category || "全部",
          total: realData?.total || count,
          raw: realData,
        },
      };
    }

    if (action === "status") {
      const res = await nativeApi.executeCapability("douyin_jingxuan", "status", {});
      return {
        success: res?.ok !== false && res?.success !== false,
        message: res?.ok ? "抖音精选服务状态正常" : res?.message || "状态查询失败",
        data: res?.data ?? res,
      };
    }

    throw new Error(`不支持的操作: ${action}`);
  },
});

// ══════════════════════════════════════════════════════════════
// 10大图片搜索引擎服务注册 (百度, 必应, DDG, 搜狗, 360, Wallhaven, Unsplash, Flickr, GoogleImages, Yandex)
// ══════════════════════════════════════════════════════════════

const imageEnginesConfig = [
  { key: "baidu", label: "百度图片搜索", endpoint: "https://image.baidu.com/" },
  { key: "bing", label: "必应图片搜索", endpoint: "https://www.bing.com/images/" },
  { key: "duckduckgo", label: "DuckDuckGo 图搜", endpoint: "https://duckduckgo.com/" },
  { key: "sogou", label: "搜狗图片搜索", endpoint: "https://pic.sogou.com/" },
  { key: "so", label: "360 图片搜索", endpoint: "https://image.so.com/" },
  { key: "wallhaven", label: "Wallhaven 4K壁纸", endpoint: "https://wallhaven.cc/" },
  { key: "unsplash", label: "Unsplash 摄影图库", endpoint: "https://unsplash.com/" },
  { key: "flickr", label: "Flickr 摄影社区", endpoint: "https://www.flickr.com/" },
  { key: "googleimages", label: "谷歌图片搜索", endpoint: "https://www.google.com/imghp" },
  { key: "yandex", label: "Yandex 艺术壁纸", endpoint: "https://yandex.com/images/" },
];

for (const cfg of imageEnginesConfig) {
  registerLocalService({
    key: cfg.key,
    pluginKey: cfg.key,
    label: cfg.label,
    getRuntime: async (): Promise<Partial<ClientServiceStatus>> => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi) {
        return {
          label: cfg.label,
          connected: false,
          available: false,
          status: "disconnected",
          state: "offline",
          busy: false,
          message: `未注入桌面端 ${cfg.label} 能力`,
          endpoint: cfg.endpoint,
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
          supportedCommands: ["refreshRuntime", "health"],
          details: { runtime: "browser" },
        } as Partial<ClientServiceStatus>;
      }
      return {
        label: cfg.label,
        connected: true,
        available: true,
        status: "connected",
        state: "idle",
        busy: false,
        message: `${cfg.label} 可用`,
        endpoint: cfg.endpoint,
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        supportedCommands: ["refreshRuntime", "health", "search", "download", "sync", "collect"],
        details: { siteAvailable: true, runtime: "desktop" },
      } as Partial<ClientServiceStatus>;
    },
    execute: async (command) => {
      const nativeApi = getNativeApi() as any;
      if (!nativeApi?.executeCapability) {
        throw new Error(`当前环境未注入桌面端能力调度器`);
      }
      const payload = command.payload || {};
      const action = command.action || "search";

      if (action === "search") {
        const query = (payload.keyword || payload.query || "").trim();
        const limit = Number(payload.limit) || Number(payload.pageSize) || 20;
        const page = Number(payload.page) || 1;
        const res = await nativeApi.executeCapability(cfg.key, "search", {
          keyword: query,
          query,
          limit,
          pageSize: limit,
          page,
        });
        const isOk = res?.ok !== false && res?.success !== false;
        const realData = res?.data ?? res;
        const items = realData?.items ?? (Array.isArray(realData) ? realData : []);
        const count = realData?.count ?? items.length;
        if (!isOk) {
          return {
            success: false,
            message: res?.error || res?.message || `${cfg.label} 检索失败`,
            data: {
              successCount: 0,
              failCount: 1,
              items: [],
              count: 0,
              error: res?.error || res?.message,
            },
          };
        }
        return {
          success: true,
          message: `${cfg.label} 检索完成: 共 ${count} 条`,
          data: {
            success: true,
            successCount: count,
            failCount: 0,
            items,
            count,
            page,
            query,
            total: realData?.total || count,
            links: realData?.links || [],
            nextPage: realData?.nextPage || null,
            raw: realData,
          },
        };
      }

      if (action === "sync" || action === "collect") {
        const imageUrl = payload.imageUrl || payload.image;
        if (imageUrl) {
          const res = await nativeApi.executeCapability(cfg.key, "collect", {
            imageUrl,
            metadata: payload.metadata || payload,
          });
          return {
            success: res?.ok !== false && res?.success !== false,
            message: res?.message || (res?.ok ? "已同步到素材库" : "同步失败"),
            data: res,
          };
        }
        const query = payload.query || payload.keyword || "";
        const maxCount = payload.maxCount || payload.limit || 10;
        const res = await nativeApi.executeCapability(cfg.key, "collect", { query, maxCount });
        return {
          success: res?.ok !== false && res?.success !== false,
          message: `${cfg.label} 批量采集完成`,
          data: res,
        };
      }

      if (action === "download") {
        const imageUrl = payload.imageUrl || payload.image;
        const filename = payload.filename;
        const res = await nativeApi.executeCapability(cfg.key, "download", { imageUrl, filename });
        return {
          success: res?.ok !== false && res?.success !== false,
          message: res?.ok ? "下载完成" : res?.error || "下载失败",
          data: res,
        };
      }

      throw new Error(`不支持的操作: ${action}`);
    },
  });

}

function emitClientInfo() {
  if (!socket || !socket.connected) return;
  const payload = buildClientInfoPayloadForWs();
  const fingerprint = buildWsFingerprint(payload);
  const now = Date.now();
  if (
    fingerprint === lastClientInfoFingerprint &&
    now - lastClientInfoEmittedAt < WS_CLIENT_INFO_REFRESH_MS
  ) {
    return;
  }
  socket.emit("client-info", payload);
  lastClientInfoFingerprint = fingerprint;
  lastClientInfoEmittedAt = now;
}

async function connect(endpoint?: string) {
  await hydrateStableDeviceKey();

  let targetEndpoint = endpoint;
  if (!targetEndpoint) {
    try {
      targetEndpoint = getWsEndpoint();
    } catch {
      targetEndpoint = wsState.endpoint || DEFAULT_WS_ENDPOINT;
    }
  }
  wsState.endpoint = targetEndpoint || DEFAULT_WS_ENDPOINT;
  void fetchNetworkProfile();

  let token: string | undefined;
  try {
    token = await getTokenFromClient();
  } catch (error) {
    emitter.emit("log", {
      level: "warn",
      message: `[ws] 获取 token 失败，跳过 WebSocket 连接: ${serializeError(error)}`,
    });
  }

  if (!token) {
    lastAuthToken = undefined;
    cleanupSocket();
    updateState({
      status: "disconnected",
      lastError: null,
      retryCount: 0,
      connectedAt: null,
    });
    return;
  }

  if (socket && socket.connected) {
    if (lastAuthToken !== token) {
      lastAuthToken = token;
      recoverConnection("connect_token_changed");
    }
    return;
  }

  lastAuthToken = token;
  cleanupSocket();
  intentionalDisconnect = false;

  updateState({
    status: "connecting",
    lastError: null,
    retryCount: 0,
  });

  socket = io(targetEndpoint, {
    transports: ["websocket"],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 2000,
    reconnectionDelayMax: 12_000,
    timeout: 8000,
    // WebSocket 握手 query 只保留最小路由字段，避免浏览器环境下 URL 过长导致连接失败。
    // token 通过 auth 传递，完整的 clientInfo 会在 connect 后通过 `client-info` 事件补发。
    query: buildQuery(),
    auth: token
      ? {
          token,
        }
      : undefined,
  });

  bindSocketEvents(socket);
}

function disconnect() {
  intentionalDisconnect = true;
  cleanupSocket();
  updateState({
    status: "disconnected",
    lastError: null,
    retryCount: 0,
    connectedAt: null,
  });
}

function reconnect() {
  intentionalDisconnect = false;
  cleanupSocket();
  void connect();
}

function setEndpoint(endpoint: string) {
  wsState.endpoint = endpoint || DEFAULT_WS_ENDPOINT;
  reconnect();
}

function updateClientInfo(
  payload: Partial<ClientInfoPayload>,
  options?: { emit?: boolean },
) {
  Object.assign(clientInfo, payload);
  if (options?.emit !== false) {
    emitClientInfo();
  }
}

function updateServiceStatus(
  serviceKey: string,
  payload: Partial<ClientServiceStatus>,
  options?: { emitClientInfo?: boolean },
) {
  const pluginKey = normalizePluginKey(serviceKey);
  const previous = clientInfo.services?.[pluginKey];
  const rawKey = String(serviceKey || "").trim();
  const hasCurrentTaskId = Object.prototype.hasOwnProperty.call(
    payload,
    "currentTaskId",
  );
  const hasLastError = Object.prototype.hasOwnProperty.call(
    payload,
    "lastError",
  );
  const next: ClientServiceStatus = {
    key: pluginKey,
    pluginKey,
    label: payload.label || previous?.label || pluginKey,
    connected: payload.connected ?? previous?.connected ?? false,
    available: payload.available ?? previous?.available ?? false,
    status: payload.status || previous?.status || "unknown",
    state: payload.state || previous?.state || "offline",
    busy: payload.busy ?? previous?.busy ?? false,
    message: payload.message ?? previous?.message,
    version: payload.version ?? previous?.version,
    endpoint: payload.endpoint ?? previous?.endpoint,
    lastCheckedAt: payload.lastCheckedAt || new Date().toISOString(),
    currentTaskId: hasCurrentTaskId
      ? (payload.currentTaskId ?? null)
      : (previous?.currentTaskId ?? null),
    lastError: hasLastError
      ? (payload.lastError ?? null)
      : (previous?.lastError ?? null),
    debugAvailable: payload.debugAvailable ?? previous?.debugAvailable ?? false,
    supportedCommands:
      payload.supportedCommands ?? previous?.supportedCommands ?? [],
    supportedTaskTypes:
      payload.supportedTaskTypes ?? previous?.supportedTaskTypes ?? [],
    autoDispatchEnabled:
      payload.autoDispatchEnabled ?? previous?.autoDispatchEnabled ?? true,
    details: {
      ...(previous?.details || {}),
      ...(payload.details || {}),
    },
  };

  updateClientInfo(
    {
      services: {
        ...(clientInfo.services || {}),
        [pluginKey]: next,
        ...(rawKey && rawKey !== pluginKey
          ? {
              [rawKey]: next,
            }
          : {}),
      },
    },
    {
      emit: options?.emitClientInfo !== false,
    },
  );

  return next;
}

void hydrateStableDeviceKey();
void fetchNetworkProfile();
bindConnectionRecoveryListeners();

// 服务切换方法
async function switchService(mode: "local" | "remote") {
  setServiceMode(mode);
  const newEndpoint = getWsEndpoint();
  setEndpoint(newEndpoint); // 这会先断开旧连接，再连接新地址
}

export const websocketClient = {
  state: wsState,
  identity,
  network: networkProfile,
  profile: clientInfo,
  connect,
  disconnect,
  reconnect,
  setEndpoint,
  switchService,
  updateClientInfo,
  updateServiceStatus,
  syncServiceRuntime,
  executeLocalServiceCommand,
  events: emitter,
  refreshLocation: fetchNetworkProfile,
};

// 导出制作入口，便于界面直接触发套图制作
export async function startPsdSetProduction(
  psdSetId: string,
  dispatchToken?: string | null,
  profileId?: string | null,
) {
  return handlePsdSetProduction(psdSetId, undefined, dispatchToken, profileId);
}

// 查询制作中的状态，避免并发制作
export function isPsdSetProductionInProgress() {
  return isProductionInProgress;
}

export function getCurrentPsdSetProductionTaskId() {
  return currentProductionTaskId;
}

export function getCurrentPsdSetProductionDispatchToken() {
  return currentProductionDispatchToken;
}

const PSD_SET_POLL_INTERVAL_MS = 4000;
const PSD_SET_RECOVERY_INTERVAL_MS = 30000;
/**
 * 空闲退避：连续领不到套图任务时拉长下次尝试间隔。
 * 定时器仍按 4s 触发，但未到退避时间的轮次直接跳过，不发网络请求。
 */
const PSD_SET_IDLE_BACKOFF_STEPS_MS = [8000, 16000, 30000];
const PSD_SET_MAX_BACKOFF_MS = 30000;
let psdSetPollTimer: ReturnType<typeof setInterval> | null = null;
let psdSetPollInFlight = false;
let lastPsdSetRecoveryAt = 0;
let psdSetNextPollNotBefore = 0;
let psdSetClaimIdleStreak = 0;

function markPsdSetClaimIdle() {
  psdSetClaimIdleStreak += 1;
  const backoff =
    PSD_SET_IDLE_BACKOFF_STEPS_MS[
      Math.min(
        psdSetClaimIdleStreak - 1,
        PSD_SET_IDLE_BACKOFF_STEPS_MS.length - 1,
      )
    ] || PSD_SET_MAX_BACKOFF_MS;
  psdSetNextPollNotBefore = Math.max(
    psdSetNextPollNotBefore,
    Date.now() + backoff,
  );
}

function markPsdSetClaimActive() {
  psdSetClaimIdleStreak = 0;
  psdSetNextPollNotBefore = 0;
}

function pickFirstNonEmptyString(...values: unknown[]) {
  for (const value of values) {
    const text = String(value || "").trim();
    if (text) return text;
  }
  return "";
}

function normalizePsAutomationDispatchConfig(setting: unknown) {
  const root =
    setting && typeof setting === "object"
      ? (setting as Record<string, any>)
      : {};
  const source =
    root.psAutomation && typeof root.psAutomation === "object"
      ? (root.psAutomation as Record<string, any>)
      : root;
  const autoSchedulingEnabled = source.autoSchedulingEnabled === true;
  const autoDispatchMachineCode = pickFirstNonEmptyString(
    source.autoDispatchMachineCode,
  );
  const autoDispatchClientId = pickFirstNonEmptyString(
    source.autoDispatchClientId,
  );
  const currentMachineCode = pickFirstNonEmptyString(identity.machineCode);
  const currentClientId = pickFirstNonEmptyString(identity.clientId);
  const targetMode = autoDispatchMachineCode
    ? ("machineCode" as const)
    : autoDispatchClientId
      ? ("clientId" as const)
      : null;
  const targetValue =
    targetMode === "machineCode"
      ? autoDispatchMachineCode
      : targetMode === "clientId"
        ? autoDispatchClientId
        : "";
  const currentValue =
    targetMode === "machineCode"
      ? currentMachineCode
      : targetMode === "clientId"
        ? currentClientId
        : "";
  const isMatch =
    autoSchedulingEnabled && !!targetValue && targetValue === currentValue;

  return {
    autoSchedulingEnabled,
    autoDispatchMachineCode,
    autoDispatchClientId,
    currentMachineCode,
    currentClientId,
    targetMode,
    targetValue,
    currentValue,
    isMatch,
  };
}

function isPhotoshopReadyForPoll(): boolean {
  const service = clientInfo.services?.["ps-automation"];
  if (!service) return false;
  const state = String(service?.state || service?.status || "").toLowerCase();
  if (state === "error" || state === "offline" || state === "disconnected") {
    return false;
  }
  return !!(
    service?.available === true ||
    service?.details?.photoshopReady === true ||
    service?.details?.photonReady === true
  );
}

function getPsAutomationServiceDetails(): Record<string, any> {
  const service = clientInfo.services?.["ps-automation"];
  const details = service?.details;
  return details && typeof details === "object"
    ? (details as Record<string, any>)
    : {};
}

/**
 * 仅判断 Photoshop 引擎本身是否可用。
 * 注意：service.available 在 Photon 就绪时也为 true，不能用来区分引擎。
 */
function isPhotoshopEngineReady(): boolean {
  return getPsAutomationServiceDetails().photoshopReady === true;
}

/** 判断 Photon 引擎是否可用（本机未安装 Photoshop 时的出图链路）。 */
function isPhotonEngineReady(): boolean {
  return getPsAutomationServiceDetails().photonReady === true;
}

/**
 * 出图引擎显示名（仅用于状态展示，不参与引擎选择）。
 * PS 就绪时显示 Photoshop；否则本机装了 Photon 就显示 Photon；都没有时沿用 Photoshop 文案，保持旧行为。
 */
function resolveCanvasEngineLabel(
  details: Record<string, any> = getPsAutomationServiceDetails(),
): "Photoshop" | "Photon" {
  if (details?.photoshopReady === true) return "Photoshop";
  if (details?.photonReady === true || details?.photonInstalled === true) {
    return "Photon";
  }
  return "Photoshop";
}

/**
 * 选择本次出图使用的引擎：
 * 1. 配置里显式指定 photoshop / photon 时，以配置为准；
 * 2. 未指定时优先 Photoshop（保持原有默认行为），PS 不可用再回退 Photon。
 */
function resolveProductionEngine(
  configuredEngine: unknown,
): "photoshop" | "photon" {
  const configured = String(configuredEngine || "").trim().toLowerCase();
  if (configured === "photon" || configured === "photoshop") {
    return configured;
  }
  if (isPhotoshopEngineReady()) return "photoshop";
  if (isPhotonEngineReady()) return "photon";
  return "photoshop";
}

const PHOTON_STATUS_PROBE_TTL_MS = 60_000;
let lastPhotonProbeAt = 0;
let lastPhotonStatus: Awaited<
  ReturnType<typeof photoshopApi.checkPhotonStatus>
> | null = null;

async function probePhotonStatus(force = false) {
  const now = Date.now();
  if (
    !force &&
    lastPhotonStatus &&
    now - lastPhotonProbeAt < PHOTON_STATUS_PROBE_TTL_MS
  ) {
    return lastPhotonStatus;
  }
  try {
    const status = await photoshopApi.checkPhotonStatus();
    lastPhotonStatus = status;
    lastPhotonProbeAt = now;
    return status;
  } catch {
    lastPhotonProbeAt = now;
    return lastPhotonStatus;
  }
}

let lastPsProbeTime = 0;
async function tryHealPhotoshopRuntime(): Promise<boolean> {
  const now = Date.now();
  if (now - lastPsProbeTime < 10000) {
    return isPhotoshopReadyForPoll() && !hasRuntimeError();
  }
  lastPsProbeTime = now;
  try {
    const status = await photoshopApi.getPhotoshopStatus();
    if (status && status.is_running && status.is_available) {
      updateServiceStatus("photoshop", {
        label: "Photoshop",
        connected: true,
        available: true,
        status: "connected",
        state: "idle",
        busy: false,
        lastError: null,
        message: "Photoshop 自动化服务就绪",
        details: {
          photoshopReady: true,
          photoshopStatus: "ready",
          serviceHealthy: true,
        },
      });
      return true;
    }
  } catch {
    // 探活失败保持原状
  }
  return isPhotoshopReadyForPoll() && !hasRuntimeError();
}

function hasRuntimeError(): boolean {
  const service = clientInfo.services?.["ps-automation"];
  if (!service) return false;
  const lastError = String(service?.lastError || "").toLowerCase();
  if (!lastError) return false;
  return (
    lastError.includes("ps 自动化连接异常") ||
    lastError.includes("network error") ||
    lastError.includes("econnrefused") ||
    lastError.includes("econnreset") ||
    lastError.includes("etimedout") ||
    lastError.includes("timeout") ||
    lastError.includes("socket hang up") ||
    lastError.includes("ps 处理服务未启动") ||
    lastError.includes("出图服务未启动") ||
    lastError.includes("出图服务连接异常")
  );
}

// 检查是否应该尝试领取任务（不检查 PS 就绪状态）
function canClaimNextTask(): boolean {
  if (!identity.clientId) return false;
  if (wsState.status !== "connected") return false;
  // 明确检查 autoDispatchEnabled === true，null 或 false 都不允许
  if (psAutomationControlState.autoDispatchEnabled !== true) return false;
  if (isProductionInProgress) return false;
  return true;
}

function canPollNextPsdSetTask(): boolean {
  if (!canClaimNextTask()) return false;
  if (!isPhotoshopReadyForPoll()) return false;
  if (hasRuntimeError()) return false;
  return true;
}

async function recoverPsdSetClientOrphans(
  reason = "客户端本地空闲，释放遗留套图任务",
) {
  if (!identity.clientId && !identity.machineCode) {
    return 0;
  }

  lastPsdSetRecoveryAt = Date.now();
  try {
    const recovery = await stickerPsdSetApi.recoverClientOrphans({
      clientId: identity.clientId,
      machineCode: identity.machineCode,
      reason,
    });
    const releasedCount = Number(
      recovery?.data?.releasedCount ?? recovery?.releasedCount ?? 0,
    );
    if (releasedCount > 0) {
      psdSetConsoleDebug("poll.recovery.released", { recovery }, "warn");
      emitter.emit("log", {
        level: "warn",
        message: `[psd-set] 已释放 ${releasedCount} 个遗留执行态，继续领取任务`,
      });
      isProductionInProgress = false;
      currentProductionTaskId = null;
      currentProductionPsdSetId = null;
      currentProductionDispatchToken = null;
      currentProductionProfileId = null;
      emitPsAutomationStatus({
        running: false,
        progress: null,
        queueCount: 0,
        currentPsSetId: null,
        currentPsSetName: null,
        profileId: null,
        dispatchToken: null,
        currentStep: reason,
      });
    }
    return releasedCount;
  } catch (error) {
    psdSetConsoleDebug(
      "poll.recovery.error",
      { error: serializeError(error) },
      "warn",
    );
    return 0;
  }
}

let psdSetPollStartedAt = 0;

async function pollNextPsdSetTask() {
  // 空闲退避：未到退避到期时间的轮次直接跳过，不发网络请求
  if (Date.now() < psdSetNextPollNotBefore) {
    return;
  }
  if (psdSetPollInFlight) {
    const flightAge = Date.now() - psdSetPollStartedAt;
    if (
      (!isProductionInProgress && flightAge > 60000) ||
      flightAge > 35 * 60 * 1000
    ) {
      psdSetConsoleDebug(
        "poll.watchdog.reset-in-flight",
        { flightAge },
        "warn",
      );
      psdSetPollInFlight = false;
    } else {
      psdSetConsoleDebug("poll.skip-in-flight", {
        reason: "psdSetPollInFlight=true",
        flightAge,
      });
      return;
    }
  }

  psdSetPollInFlight = true;
  psdSetPollStartedAt = Date.now();
  psdSetConsoleDebug("poll.tick.start", {
    canClaim: canClaimNextTask(),
    canPoll: canPollNextPsdSetTask(),
  });

  // 只有满足基本条件才尝试领取任务
  try {
    if (
      psAutomationControlState.autoDispatchEnabled === true &&
      wsState.status === "connected" &&
      Date.now() - lastPsdSetRecoveryAt > PSD_SET_RECOVERY_INTERVAL_MS
    ) {
      await recoverPsdSetClientOrphans();
    }

    if (!canClaimNextTask()) {
      const reasons: string[] = [];
      if (!identity.clientId) reasons.push("clientId为空");
      if (wsState.status !== "connected")
        reasons.push(`ws状态=${wsState.status}`);
      if (psAutomationControlState.autoDispatchEnabled !== true)
        reasons.push(
          `autoDispatchEnabled=${psAutomationControlState.autoDispatchEnabled}`,
        );
      if (isProductionInProgress) reasons.push("制作进行中");
      psdSetConsoleDebug(
        "poll.skip-cannot-claim",
        {
          reasons,
        },
        "warn",
      );
      emitter.emit("log", {
        level: "warn",
        message: `[psd-set] 无法领取任务: ${reasons.join(", ")}`,
      });
      return;
    }

    // 如果出图服务未就绪或存在运行时错误，尝试快速探活自愈，避免一次性偶发异常导致永久卡死
    if (!isPhotoshopReadyForPoll() || hasRuntimeError()) {
      await tryHealPhotoshopRuntime();
    }

    // 如果出图服务未就绪，跳过本次轮询（但不停止定时器）
    if (!isPhotoshopReadyForPoll()) {
      psdSetConsoleDebug(
        "poll.skip-ps-not-ready",
        {
          psService: clientInfo.services?.["ps-automation"] || null,
        },
        "warn",
      );
      emitter.emit("log", {
        level: "warn",
        message: `[psd-set] 出图服务未就绪，跳过本次轮询`,
      });
      return;
    }
    if (hasRuntimeError()) {
      psdSetConsoleDebug(
        "poll.skip-runtime-error",
        {
          psService: clientInfo.services?.["ps-automation"] || null,
        },
        "warn",
      );
      emitter.emit("log", {
        level: "warn",
        message: `[psd-set] 存在运行时错误，跳过本次轮询`,
      });
      return;
    }

    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 开始领取任务...`,
    });

    const res = await stickerPsdSetApi.claimNext({
      clientId: identity.clientId,
      machineCode: identity.machineCode,
    });

    psdSetConsoleDebug("poll.claim.response", {
      request: {
        clientId: identity.clientId,
        machineCode: identity.machineCode,
      },
      response: res,
    });
    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 领取任务响应: success=${res?.success}, claimed=${res?.claimed}, reason=${res?.reason}, message=${res?.message}`,
    });

    if (!res?.success) {
      markPsdSetClaimIdle();
      return;
    }

    if (!res?.claimed) {
      psdSetConsoleDebug("poll.claim.not-claimed", {
        response: res,
      });
      markPsdSetClaimIdle();
      return;
    }

    const task = res.data;
    if (!task) {
      psdSetConsoleDebug(
        "poll.claim.missing-task",
        {
          response: res,
        },
        "warn",
      );
      return;
    }
    markPsdSetClaimActive();

    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 自动领取任务成功: ${task.psdSetId}`,
    });
    psdSetConsoleDebug("poll.claim.accepted", {
      task,
    });

    await handlePsdSetProduction(
      task.psdSetId,
      `client-claim-${task.psdSetId}`,
      task.dispatchToken,
      task.profileId || null,
    );
    psdSetConsoleDebug("poll.production.finished", {
      psdSetId: task.psdSetId,
      dispatchToken: task.dispatchToken || null,
      profileId: task.profileId || null,
    });
  } catch (error) {
    psdSetConsoleDebug(
      "poll.error",
      {
        error: serializeError(error),
      },
      "error",
    );
    emitter.emit("log", {
      level: "warn",
      message: `[psd-set] 轮询领取任务失败: ${error instanceof Error ? error.message : String(error)}`,
    });
    // 网络异常同样退避，避免 4s 间隔连续打超时请求
    markPsdSetClaimIdle();
  } finally {
    psdSetPollInFlight = false;
  }
}

// 从服务器查询自动制作配置状态
async function fetchPsAutomationDispatchConfig() {
  try {
    psdSetConsoleDebug("config.fetch.start", {
      identity: {
        clientId: identity.clientId || null,
        machineCode: identity.machineCode || null,
      },
    });
    // 从用户设置中获取 psAutomation 配置
    const setting = await getUserSetting("psAutomation");
    const dispatchConfig = normalizePsAutomationDispatchConfig(setting);
    psdSetConsoleDebug("config.fetch.result", {
      setting,
      dispatchConfig,
    });

    psAutomationControlState.autoDispatchEnabled = dispatchConfig.isMatch;
    autoPsdBatchState.autoDispatchEnabled = dispatchConfig.isMatch;

    // 持久化到本地存储
    persistPsAutomationAutoDispatchEnabled(dispatchConfig.isMatch);

    emitter.emit("log", {
      level: "info",
      message: `[psd-set] 配置同步: 开启=${dispatchConfig.autoSchedulingEnabled}, 目标机器码=${dispatchConfig.autoDispatchMachineCode || "-"}, 目标客户端=${dispatchConfig.autoDispatchClientId || "-"}, 当前机器码=${dispatchConfig.currentMachineCode}, 当前客户端=${dispatchConfig.currentClientId}, 匹配=${dispatchConfig.isMatch}`,
    });
    psdSetConsoleDebug("config.fetch.decision", {
      autoSchedulingEnabled: dispatchConfig.autoSchedulingEnabled,
      autoDispatchMachineCode: dispatchConfig.autoDispatchMachineCode,
      autoDispatchClientId: dispatchConfig.autoDispatchClientId,
      currentMachineCode: dispatchConfig.currentMachineCode,
      currentClientId: dispatchConfig.currentClientId,
      targetMode: dispatchConfig.targetMode,
      targetValue: dispatchConfig.targetValue,
      currentValue: dispatchConfig.currentValue,
      isMatch: dispatchConfig.isMatch,
    });

    emitPsAutomationStatus();

    // 根据状态启动或停止轮询
    if (dispatchConfig.isMatch) {
      startPsdSetPolling();
    } else {
      stopPsdSetPolling();
    }
  } catch (error) {
    // 临时网络或请求失败，保留当前状态稍后重试，绝不能将用户开启状态持久化覆写为 false
    emitter.emit("log", {
      level: "warn",
      message: `[psd-set] 定时同步自动制作配置异常，保留当前状态稍后重试: ${error instanceof Error ? error.message : String(error)}`,
    });
    psdSetConsoleDebug(
      "config.fetch.error",
      {
        error: serializeError(error),
      },
      "warn",
    );
  }
}

// 定时同步配置的间隔。
// 原为 30s 常驻轮询（与 platformTaskPolling 合计占 getSetting 请求量的绝大部分）。
// 现在配置变更由服务端通过 user-setting-changed 主动推送，这里只保留低频兜底，
// 防止推送在断线/重连间隙丢失后配置长期不刷新。
const PS_CONFIG_SYNC_INTERVAL_MS = 300000;
let psConfigSyncTimer: ReturnType<typeof setInterval> | null = null;

function startPsConfigSync() {
  if (psConfigSyncTimer) return;
  // 立即执行一次
  void fetchPsAutomationDispatchConfig();
  // 定时执行
  psConfigSyncTimer = setInterval(() => {
    void fetchPsAutomationDispatchConfig();
  }, PS_CONFIG_SYNC_INTERVAL_MS);
}

// 将服务端「已绑定 · 客户端 Agent」配置交给主进程。API Key 始终只保留在主进程内存中。
async function syncBoundClientAgentConfig() {
  const nativeApi = getNativeApi() as any;
  const syncCloudConfig = nativeApi?.agent?.syncCloudConfig;
  if (typeof syncCloudConfig !== "function") return;

  const token = await getTokenFromClient();
  if (!token) return;

  const config = await syncCloudConfig({
    serverBase: getRemoteApiBase(),
    token,
  });

  if (config && typeof config === "object") {
    clientAgentConfig.keyId = config.keyId || null;
    clientAgentConfig.model = config.model || "";
    clientAgentConfig.baseUrl = config.baseUrl || "";
    clientAgentConfig.enabled = !!config.enabled;
    clientAgentConfig.loaded = true;
    void syncServiceRuntime("client-agent");
  }
}


// 获取客户端 Agent 配置
async function fetchClientAgentConfig(): Promise<boolean> {
  // ai.client-agent.execute 的默认调用规范是 openai.chat；只认该规范下的绑定，
  // 不做跨 spec 回退（明文凭据由主进程 syncCloudAgentConfig 严格按功能绑定取）。
  const pickSpecBinding = (binding: any) => {
    if (!binding || typeof binding !== "object") return null;
    if (binding?.keyId) return binding; // 兼容旧扁平结构
    return binding["openai.chat"] || null;
  };

  try {
    // 从 AI 设置获取 featureBindings（新结构：[code][specCode] = { keyId, ... }）
    const aiSetting = await getAiSetting();
    if (aiSetting?.featureBindings) {
      const item = pickSpecBinding(aiSetting.featureBindings["ai.client-agent.execute"]);
      if (item?.keyId) {
        clientAgentConfig.keyId = item.keyId;
        clientAgentConfig.model = item.model || item.params?.model || "";
        clientAgentConfig.baseUrl = item.params?.baseUrl || "";
        clientAgentConfig.enabled = true;
        clientAgentConfig.loaded = true;
        return true;
      }
    }

    // 兼容旧的用户设置方式
    const setting = await getUserSetting();
    const item = pickSpecBinding(setting?.featureBindings?.["ai.client-agent.execute"]);
    if (item?.keyId) {
      clientAgentConfig.keyId = item.keyId;
      clientAgentConfig.model = item.model || item.params?.model || "";
      clientAgentConfig.baseUrl = item.params?.baseUrl || "";
      clientAgentConfig.enabled = true;
      clientAgentConfig.loaded = true;
      return true;
    }

    clientAgentConfig.loaded = true;
    return false;
  } catch (error) {
    clientAgentConfig.loaded = true;
    return false;
  } finally {
    await syncBoundClientAgentConfig();
  }
}
function startClientAgentConfigSync() {
  void fetchClientAgentConfig().then((loaded) => {
    // 如果本地获取失败，尝试从云端同步
    if (!loaded || !clientAgentConfig.enabled) {
      void syncBoundClientAgentConfig().then((synced) => {
        if (synced) {
          emitter.emit("log", {
            level: "info",
            message: "[agent] 配置已从云端同步",
          });
        }
      });
    }
  });
}

function stopPsConfigSync() {
  if (psConfigSyncTimer) {
    clearInterval(psConfigSyncTimer);
    psConfigSyncTimer = null;
  }
}

function startPsdSetPolling() {
  if (psdSetPollTimer) {
    psdSetConsoleDebug("poll.timer.already-running", {
      intervalMs: PSD_SET_POLL_INTERVAL_MS,
    });
    return;
  }
  psdSetConsoleDebug("poll.timer.start", {
    intervalMs: PSD_SET_POLL_INTERVAL_MS,
  });
  emitter.emit("log", {
    level: "info",
    message: `[psd-set] 启动轮询定时器，间隔 ${PSD_SET_POLL_INTERVAL_MS}ms`,
  });
  psdSetPollTimer = setInterval(() => {
    void pollNextPsdSetTask();
  }, PSD_SET_POLL_INTERVAL_MS);
  // 重启轮询时清掉上一轮遗留的退避，保证开启后立即尝试领取
  psdSetNextPollNotBefore = 0;
  psdSetClaimIdleStreak = 0;
  void recoverPsdSetClientOrphans("客户端开启自动制作，释放遗留套图任务");
  void pollNextPsdSetTask();
}

export function stopPsdSetPolling() {
  if (psdSetPollTimer) {
    psdSetConsoleDebug("poll.timer.stop", {
      intervalMs: PSD_SET_POLL_INTERVAL_MS,
    });
    clearInterval(psdSetPollTimer);
    psdSetPollTimer = null;
  } else {
    psdSetConsoleDebug("poll.timer.stop-noop", {
      intervalMs: PSD_SET_POLL_INTERVAL_MS,
    });
  }
}

export function getPsdSetPollingStatus() {
  return {
    running: !!psdSetPollTimer,
    canPoll: canPollNextPsdSetTask(),
  };
}
