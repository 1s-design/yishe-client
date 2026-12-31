import {
  getTaskDetail,
  peekNextPublishTask,
  type QueueMessage,
  updateTaskStatus,
} from "../api/queue";
import {
  cancelUploaderTasksBySource,
  closeUploaderBrowser,
  getUploaderProfiles,
  prefetchMedia,
  type UploaderTaskSourceId,
} from "../api/uploader";
import { PLATFORM_IMAGE_PROCESS_RULES } from "../config/platform-executors";
import {
  getExecutableTaskDisplayList,
  getTaskExecutor,
  isExecutableTaskType,
} from "../config/executable-tasks";
import type { PlatformTaskExecutionContext } from "../config/platform-executors";

export type PublishTaskRuntimeStatus =
  | "assigned"
  | "running"
  | "completed"
  | "failed"
  | "pending";

export interface PublishTaskRuntimeSnapshot {
  taskId: string;
  taskType: string;
  queue: string;
  status: PublishTaskRuntimeStatus;
  dispatchToken?: string | null;
  profileId?: string | null;
  message?: string;
  currentStep?: string | null;
  progress?: number | null;
  runtime?: Record<string, any> | null;
  error?: string | null;
  errorCode?: string | null;
}

type ExecutePublishTaskOptions = {
  onRuntime?: (snapshot: PublishTaskRuntimeSnapshot) => void | Promise<void>;
  profileId?: string;
  dispatchToken?: string | null;
  claimIdentity?: {
    clientId?: string;
    machineCode?: string;
    profileId?: string;
  };
};

const PUBLISH_TASK_HEARTBEAT_INTERVAL_MS = 10_000;
const PUBLISH_TASK_RUNTIME_UPDATE_MIN_INTERVAL_MS = 5_000;
const PUBLISH_TASK_STATUS_FALLBACK_RETRY_DELAYS_MS = [800, 2000, 5000];
const MISSING_PROFILE_ERROR_PREFIX = "指定环境不存在";

// 媒体预热：记录已预热的下一条任务 taskId，同一任务不重复预热
const prefetchedMediaTaskIds = new Set<string>();
const PREFETCHED_MEDIA_TASK_ID_LIMIT = 50;

async function warmupNextTaskMedia(options?: ExecutePublishTaskOptions) {
  const identity = options?.claimIdentity || {};
  const peek = await peekNextPublishTask({
    clientId: identity.clientId || undefined,
    machineCode: identity.machineCode || undefined,
    profileId: identity.profileId || undefined,
  });
  const nextTaskId = String(peek?.data?.taskId || "").trim();
  if (!nextTaskId || prefetchedMediaTaskIds.has(nextTaskId)) {
    return;
  }
  if (prefetchedMediaTaskIds.size >= PREFETCHED_MEDIA_TASK_ID_LIMIT) {
    prefetchedMediaTaskIds.clear();
  }
  prefetchedMediaTaskIds.add(nextTaskId);

  const mediaUrls = Array.isArray(peek?.data?.mediaUrls)
    ? peek.data.mediaUrls
        .map((url) => String(url || "").trim())
        .filter(Boolean)
    : [];
  if (mediaUrls.length === 0) {
    return;
  }

  // 从 taskType 提取 platform key，查平台图片尺寸规则
  let maxDimension: number | undefined;
  const taskType = String(peek?.data?.taskType || "").trim();
  if (taskType) {
    const platformKey = taskType.split("-").pop();
    if (platformKey) {
      const rule =
        PLATFORM_IMAGE_PROCESS_RULES[platformKey] ||
        PLATFORM_IMAGE_PROCESS_RULES.default;
      if (rule?.width || rule?.height) {
        maxDimension = Math.max(rule.width ?? 0, rule.height ?? 0) || undefined;
      }
    }
  }

  await prefetchMedia(mediaUrls, { maxDimension });
}

// fire-and-forget：预热失败绝不影响当前任务执行
function triggerNextTaskMediaPrefetch(options?: ExecutePublishTaskOptions) {
  void warmupNextTaskMedia(options).catch(() => undefined);
}

class PublishTaskRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishTaskRetryableError";
  }
}

function resolveResponseData<T>(response: any): T {
  if (
    response &&
    typeof response === "object" &&
    "data" in response &&
    response.data !== undefined
  ) {
    const innerData = response.data;
    if (
      innerData &&
      typeof innerData === "object" &&
      "data" in innerData &&
      innerData.data !== undefined
    ) {
      return innerData.data as T;
    }
    return innerData as T;
  }
  return response as T;
}

async function ensureLocalBrowserProfileExists(profileId?: string | null) {
  const normalizedProfileId = String(profileId || "").trim();
  if (!normalizedProfileId) {
    return;
  }

  const profilesResponse = await getUploaderProfiles();
  if (!profilesResponse.success) {
    return;
  }

  const profileItems = Array.isArray(profilesResponse.data?.items)
    ? profilesResponse.data.items
    : [];
  if (
    profileItems.length > 0 &&
    !profileItems.some(
      (item) => String(item?.id || "").trim() === normalizedProfileId,
    )
  ) {
    throw new PublishTaskRetryableError(
      `${MISSING_PROFILE_ERROR_PREFIX}: ${normalizedProfileId}`,
    );
  }
}

function getTaskLabel(taskType: string) {
  const matched = getExecutableTaskDisplayList().find(
    (item) => item.value === taskType,
  );
  return matched?.label || taskType;
}

function resolveQueueName(task: QueueMessage | null, fallbackQueue: string) {
  return String(task?.queue || fallbackQueue || "").trim();
}

function resolveTaskProfileId(
  task: QueueMessage | null | undefined,
  fallback?: string | null,
) {
  return (
    String(
      fallback ||
        task?.metadata?.profileId ||
        task?.metadata?.browserAutomationProfileId ||
        task?.metadata?.publishDispatch?.profileId ||
        task?.data?.meta?.profileId ||
        task?.data?.meta?.browserAutomationProfileId ||
        task?.data?.meta?.publishDispatch?.profileId ||
        task?.data?.publishData?.profileId ||
        task?.data?.publishData?.browserAutomationProfileId ||
        task?.data?.publishData?.meta?.profileId ||
        "",
    ).trim() || null
  );
}

function stringifyRuntimeError(value: any): string {
  if (!value) return "";
  if (typeof value === "string") return value.trim();
  if (value instanceof Error) return value.message || String(value);
  if (typeof value === "object") {
    return String(
      value.message || value.errorMessage || value.reason || value.detail || "",
    ).trim();
  }
  return String(value).trim();
}

function resolveFailedRuntimeMessage(task: any, runtime: any): string {
  const result = task?.result;
  if (Array.isArray(result?.results)) {
    const platformReasons = result.results
      .filter((item: any) => item?.success === false)
      .map((item: any) => {
        const platform =
          String(item?.platform || "未知平台").trim() || "未知平台";
        const reason =
          stringifyRuntimeError(item?.message) ||
          stringifyRuntimeError(item?.error) ||
          stringifyRuntimeError(item?.data?.message) ||
          stringifyRuntimeError(item?.data?.error) ||
          "未知错误";
        return `${platform}: ${reason}`;
      })
      .filter(Boolean);
    if (platformReasons.length) {
      return platformReasons.join("；");
    }
  }

  return (
    stringifyRuntimeError(task?.error) ||
    stringifyRuntimeError(result?.message) ||
    stringifyRuntimeError(result?.error) ||
    stringifyRuntimeError(runtime?.error) ||
    stringifyRuntimeError(runtime?.lastLogMessage) ||
    "任务执行失败"
  );
}

export function buildPublishTaskCapabilitySummary() {
  return getExecutableTaskDisplayList().map((item) => ({
    taskType: item.value,
    label: item.label,
  }));
}

function upsertExecutionControl(
  taskId: string,
  patch: Partial<PublishTaskExecutionControl>,
) {
  const normalizedTaskId = String(taskId || "").trim();
  if (!normalizedTaskId) {
    throw new Error("缺少 taskId");
  }

  const current = publishTaskExecutionControls.get(normalizedTaskId) || {
    taskId: normalizedTaskId,
    taskType: String(patch.taskType || "").trim(),
    queue: String(patch.queue || "").trim(),
    profileId: String(patch.profileId || "").trim() || null,
    dispatchToken: String(patch.dispatchToken || "").trim() || null,
    stopRequested: false,
    stopReason: null,
  };
  const next: PublishTaskExecutionControl = {
    ...current,
    ...patch,
    taskId: normalizedTaskId,
    taskType:
      String(patch.taskType ?? current.taskType ?? "").trim() ||
      current.taskType,
    queue: String(patch.queue ?? current.queue ?? "").trim() || current.queue,
    profileId:
      patch.profileId !== undefined
        ? String(patch.profileId || "").trim() || null
        : current.profileId,
    dispatchToken:
      patch.dispatchToken !== undefined
        ? String(patch.dispatchToken || "").trim() || null
        : current.dispatchToken,
  };
  publishTaskExecutionControls.set(normalizedTaskId, next);
  return next;
}

function findExecutionControl(
  input: {
    taskId?: string | null;
    dispatchToken?: string | null;
    profileId?: string | null;
  } = {},
) {
  const normalizedTaskId = String(input.taskId || "").trim();
  if (normalizedTaskId && publishTaskExecutionControls.has(normalizedTaskId)) {
    return publishTaskExecutionControls.get(normalizedTaskId) || null;
  }

  const normalizedDispatchToken = String(input.dispatchToken || "").trim();
  if (normalizedDispatchToken) {
    for (const control of publishTaskExecutionControls.values()) {
      if (control.dispatchToken === normalizedDispatchToken) {
        return control;
      }
    }
  }

  const normalizedProfileId = String(input.profileId || "").trim();
  if (normalizedProfileId) {
    for (const control of publishTaskExecutionControls.values()) {
      if (control.profileId === normalizedProfileId) {
        return control;
      }
    }
  }

  return null;
}

async function performStopCleanup(control: PublishTaskExecutionControl) {
  const reason = control.stopReason || "任务已停止";

  try {
    await cancelUploaderTasksBySource(
      [control.taskId as UploaderTaskSourceId],
      reason,
    );
  } catch (error) {
    console.warn("[publish-task] cancel uploader task failed:", error);
  }

  if (control.profileId) {
    try {
      await closeUploaderBrowser(control.profileId);
    } catch (error) {
      console.warn("[publish-task] close browser profile failed:", error);
    }
  }
}

async function ensureExecutionActive(control: PublishTaskExecutionControl) {
  if (!control.stopRequested) {
    return;
  }

  await performStopCleanup(control);
  throw new PublishTaskStoppedError(control.stopReason || "任务已停止");
}

export async function stopPublishQueueTaskExecution(input: {
  taskId?: string | null;
  taskType?: string | null;
  queue?: string | null;
  profileId?: string | null;
  dispatchToken?: string | null;
  reason?: string | null;
}) {
  const control =
    findExecutionControl({
      taskId: input.taskId,
      dispatchToken: input.dispatchToken,
      profileId: input.profileId,
    }) ||
    upsertExecutionControl(String(input.taskId || "").trim(), {
      taskType: String(input.taskType || "").trim(),
      queue: String(input.queue || input.taskType || "").trim(),
      profileId: String(input.profileId || "").trim() || null,
      dispatchToken: String(input.dispatchToken || "").trim() || null,
    });

  control.stopRequested = true;
  control.stopReason = String(input.reason || "").trim() || "任务已停止";
  if (input.profileId) {
    control.profileId = String(input.profileId || "").trim() || null;
  }

  await performStopCleanup(control);

  return {
    taskId: control.taskId,
    taskType: control.taskType,
    queue: control.queue,
    profileId: control.profileId,
    dispatchToken: control.dispatchToken,
    reason: control.stopReason,
  };
}

async function emitRuntime(
  options: ExecutePublishTaskOptions | undefined,
  snapshot: PublishTaskRuntimeSnapshot,
) {
  try {
    await options?.onRuntime?.({
      ...snapshot,
      dispatchToken:
        snapshot.dispatchToken !== undefined
          ? snapshot.dispatchToken
          : String(options?.dispatchToken || "").trim() || null,
    });
  } catch (error) {
    console.warn("[publish-task] runtime callback failed:", error);
  }
}

function startPublishTaskHeartbeat(
  options: ExecutePublishTaskOptions | undefined,
  buildSnapshot: () => PublishTaskRuntimeSnapshot | null,
) {
  if (!options?.onRuntime) {
    return () => undefined;
  }

  const timer = window.setInterval(() => {
    const snapshot = buildSnapshot();
    if (!snapshot) {
      return;
    }
    void emitRuntime(options, snapshot);
  }, PUBLISH_TASK_HEARTBEAT_INTERVAL_MS);

  return () => window.clearInterval(timer);
}

function buildRuntimeSnapshotFingerprint(
  snapshot: PublishTaskRuntimeSnapshot | null,
) {
  if (!snapshot) {
    return "";
  }

  return JSON.stringify({
    status: snapshot.status || null,
    message: snapshot.message || null,
    currentStep: snapshot.currentStep || null,
    progress: snapshot.progress ?? null,
    error: snapshot.error || null,
    runtimeStatus: snapshot.runtime?.status || null,
    runtimeStep: snapshot.runtime?.step || null,
    runtimeLogCount: snapshot.runtime?.logCount ?? null,
    runtimeLastLogId: snapshot.runtime?.lastLogId || null,
    runtimeLastLogMessage: snapshot.runtime?.lastLogMessage || null,
  });
}

function createRuntimeUpdateEmitter(
  options: ExecutePublishTaskOptions | undefined,
) {
  let lastFingerprint = "";
  let lastEmittedAt = 0;

  return async (snapshot: PublishTaskRuntimeSnapshot) => {
    const fingerprint = buildRuntimeSnapshotFingerprint(snapshot);
    const now = Date.now();
    const terminal =
      snapshot.status === "completed" ||
      snapshot.status === "failed" ||
      snapshot.status === "pending";
    const shouldEmit =
      terminal ||
      fingerprint !== lastFingerprint ||
      now - lastEmittedAt >= PUBLISH_TASK_RUNTIME_UPDATE_MIN_INTERVAL_MS;
    if (!shouldEmit) {
      return;
    }

    lastFingerprint = fingerprint;
    lastEmittedAt = now;
    await emitRuntime(options, snapshot);
  };
}

async function retryFallbackTaskStatusUpdate(
  type: string,
  taskId: string,
  status: "pending" | "failed",
  errorMessage: string,
  dispatchToken?: string | null,
) {
  let lastError: unknown = null;
  for (
    let attempt = 0;
    attempt <= PUBLISH_TASK_STATUS_FALLBACK_RETRY_DELAYS_MS.length;
    attempt += 1
  ) {
    try {
      await updateTaskStatus(
        type,
        taskId,
        status,
        errorMessage,
        dispatchToken || undefined,
      );
      return true;
    } catch (error) {
      lastError = error;
      const delay = PUBLISH_TASK_STATUS_FALLBACK_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        break;
      }
      await new Promise((resolve) => window.setTimeout(resolve, delay));
    }
  }

  console.warn("[publish-task] fallback status update failed:", lastError);
  return false;
}

async function emitTerminalRuntimeBestEffort(
  options: ExecutePublishTaskOptions | undefined,
  snapshot: PublishTaskRuntimeSnapshot,
) {
  try {
    await emitRuntime(options, snapshot);
    return true;
  } catch (error) {
    console.warn("[publish-task] terminal runtime emit failed:", error);
    return false;
  }
}

class PublishTaskStoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishTaskStoppedError";
  }
}

type PublishTaskExecutionControl = {
  taskId: string;
  taskType: string;
  queue: string;
  profileId: string | null;
  dispatchToken: string | null;
  stopRequested: boolean;
  stopReason: string | null;
};

const publishTaskExecutionControls = new Map<
  string,
  PublishTaskExecutionControl
>();

export async function executePublishQueueTask(
  taskId: string,
  taskType: string,
  queue?: string,
  options?: ExecutePublishTaskOptions,
) {
  const normalizedTaskId = String(taskId || "").trim();
  const normalizedTaskType = String(taskType || "").trim();
  const normalizedQueue = String(queue || normalizedTaskType || "").trim();
  const forcedProfileId = String(options?.profileId || "").trim() || null;
  const dispatchToken = String(options?.dispatchToken || "").trim() || null;

  if (!normalizedTaskId) {
    throw new Error("缺少 taskId");
  }
  if (!normalizedTaskType) {
    throw new Error("缺少 taskType");
  }
  if (!normalizedQueue) {
    throw new Error("缺少 queue");
  }

  const executionControl = upsertExecutionControl(normalizedTaskId, {
    taskType: normalizedTaskType,
    queue: normalizedQueue,
    profileId: forcedProfileId,
    dispatchToken,
    stopRequested: false,
    stopReason: null,
  });

  await emitRuntime(options, {
    taskId: normalizedTaskId,
    taskType: normalizedTaskType,
    queue: normalizedQueue,
    status: "assigned",
    dispatchToken,
    profileId: forcedProfileId,
    message: `任务已分配，准备执行 ${getTaskLabel(normalizedTaskType)}`,
    currentStep: "加载任务详情",
    progress: 0,
  });
  let detail: QueueMessage | null = null;
  let lastRuntimeSnapshot: PublishTaskRuntimeSnapshot | null = null;
  const emitRuntimeUpdate = createRuntimeUpdateEmitter(options);
  const stopHeartbeat = startPublishTaskHeartbeat(options, () => {
    if (!lastRuntimeSnapshot) {
      return null;
    }

    if (
      lastRuntimeSnapshot.status === "completed" ||
      lastRuntimeSnapshot.status === "failed" ||
      lastRuntimeSnapshot.status === "pending"
    ) {
      return null;
    }

    return {
      ...lastRuntimeSnapshot,
      status: "running",
      message: lastRuntimeSnapshot.message || "任务执行中",
      currentStep: lastRuntimeSnapshot.currentStep || "任务执行中",
    };
  });
  try {
    await ensureExecutionActive(executionControl);
    const response = await getTaskDetail(normalizedQueue, normalizedTaskId);
    detail = resolveResponseData<QueueMessage | null>(response);
    if (!detail) {
      throw new Error("任务不存在或已被删除");
    }

    if (forcedProfileId) {
      detail = {
        ...detail,
        metadata: {
          ...(detail.metadata || {}),
          profileId: forcedProfileId,
          browserAutomationProfileId: forcedProfileId,
        },
        data: {
          ...(detail.data || {}),
          meta: {
            ...(detail.data?.meta || {}),
            profileId: forcedProfileId,
            browserAutomationProfileId: forcedProfileId,
          },
        },
      };
    }

    executionControl.profileId = resolveTaskProfileId(detail, forcedProfileId);
    await ensureLocalBrowserProfileExists(executionControl.profileId);
    await ensureExecutionActive(executionControl);

    if (detail.status === "waiting") {
      throw new PublishTaskRetryableError("任务仍在准备中，请稍后再试");
    }

    if (!isExecutableTaskType(detail.type)) {
      throw new Error(`当前客户端暂不支持执行该任务类型：${detail.type}`);
    }

    if (detail.data?.meta?.titleStatus === "pending") {
      throw new PublishTaskRetryableError("标题仍在生成中，请稍后再试");
    }

    const executor = getTaskExecutor(detail.type);
    if (!executor) {
      throw new Error(`未找到任务执行器：${detail.type}`);
    }

    const executionContext: PlatformTaskExecutionContext = {
      dispatchToken,
      throwIfStopped: async (payload) => {
        if (payload?.profileId) {
          executionControl.profileId =
            String(payload.profileId || "").trim() || null;
        }
        await ensureExecutionActive(executionControl);
      },
      onTaskStatusUpdate: async ({ status, error }) => {
        lastRuntimeSnapshot = {
          taskId: detail!.id,
          taskType: detail!.type,
          queue: resolveQueueName(detail, normalizedQueue),
          dispatchToken,
          profileId: resolveTaskProfileId(detail, forcedProfileId),
          status:
            status === "failed"
              ? "failed"
              : status === "completed"
                ? "completed"
                : "running",
          message:
            status === "failed"
              ? error || "任务执行失败"
              : status === "completed"
                ? `任务执行完成：${getTaskLabel(detail!.type)}`
                : `任务执行中：${getTaskLabel(detail!.type)}`,
          currentStep:
            status === "completed"
              ? "执行完成"
              : status === "failed"
                ? "执行失败"
                : "任务处理中",
          progress: status === "completed" ? 100 : undefined,
          error: error || null,
        };
        await emitRuntimeUpdate(lastRuntimeSnapshot);
      },
      onRuntimeUpdate: async ({ runtime, mappedStatus, task }) => {
        const failureMessage =
          mappedStatus === "failed"
            ? resolveFailedRuntimeMessage(task, runtime)
            : "";
        lastRuntimeSnapshot = {
          taskId: detail!.id,
          taskType: detail!.type,
          queue: resolveQueueName(detail, normalizedQueue),
          dispatchToken,
          profileId: resolveTaskProfileId(detail, forcedProfileId),
          status:
            mappedStatus === "failed"
              ? "failed"
              : mappedStatus === "completed"
                ? "completed"
                : "running",
          message:
            mappedStatus === "failed"
              ? failureMessage
              : task?.step ||
                runtime?.message ||
                (mappedStatus === "completed" ? "任务执行完成" : "任务执行中"),
          currentStep:
            mappedStatus === "failed"
              ? "执行失败"
              : task?.step || runtime?.step || runtime?.status || "任务执行中",
          progress:
            typeof task?.progress === "number"
              ? task.progress
              : typeof runtime?.progress === "number"
                ? runtime.progress
                : null,
          runtime: runtime || null,
          error: mappedStatus === "failed" ? failureMessage : null,
          errorCode:
            mappedStatus === "failed"
              ? runtime?.errorCode || runtime?.data?.errorCode || null
              : null,
        };
        await emitRuntimeUpdate(lastRuntimeSnapshot);
      },
    };

    lastRuntimeSnapshot = {
      taskId: detail.id,
      taskType: detail.type,
      queue: resolveQueueName(detail, normalizedQueue),
      status: "running",
      dispatchToken,
      profileId: resolveTaskProfileId(detail, forcedProfileId),
      message: `开始执行 ${getTaskLabel(detail.type)}`,
      currentStep: "开始执行",
      progress: 0,
    };
    await emitRuntime(options, lastRuntimeSnapshot);

    const executionPromise = executor(detail, executionContext);
    // 执行器启动后，后台预热下一条任务的媒体文件（每任务周期最多 1 次）
    triggerNextTaskMediaPrefetch(options);
    await executionPromise;

    lastRuntimeSnapshot = {
      taskId: detail.id,
      taskType: detail.type,
      queue: resolveQueueName(detail, normalizedQueue),
      status: "completed",
      dispatchToken,
      profileId: resolveTaskProfileId(detail, forcedProfileId),
      message: `执行完成：${getTaskLabel(detail.type)}`,
      currentStep: "执行完成",
      progress: 100,
    };
    await emitRuntime(options, lastRuntimeSnapshot);

    return detail;
  } catch (error: any) {
    const errorMessage = error?.message || String(error);
    const fallbackStatus: "pending" | "failed" =
      error instanceof PublishTaskRetryableError ? "pending" : "failed";

    if (detail) {
      await retryFallbackTaskStatusUpdate(
        detail.type,
        detail.id,
        fallbackStatus,
        errorMessage,
        dispatchToken,
      );
    }

    lastRuntimeSnapshot = {
      taskId: detail?.id || normalizedTaskId,
      taskType: detail?.type || normalizedTaskType,
      queue: resolveQueueName(detail, normalizedQueue),
      status: fallbackStatus,
      dispatchToken,
      profileId: resolveTaskProfileId(detail, forcedProfileId),
      message: errorMessage,
      currentStep: fallbackStatus === "pending" ? "等待重新调度" : "执行失败",
      error: errorMessage,
      errorCode:
        error?.errorCode || error?.data?.errorCode || error?.code || null,
    };
    await emitTerminalRuntimeBestEffort(options, lastRuntimeSnapshot);
    throw error;
  } finally {
    stopHeartbeat();
    if (
      lastRuntimeSnapshot &&
      !["completed", "failed", "pending"].includes(lastRuntimeSnapshot.status)
    ) {
      const finalSnapshot: PublishTaskRuntimeSnapshot = {
        ...lastRuntimeSnapshot,
        status: "failed",
        message: lastRuntimeSnapshot.message || "任务已停止或执行中断",
        currentStep: "执行中断",
        error: lastRuntimeSnapshot.error || "任务已停止或执行中断",
      };
      await emitTerminalRuntimeBestEffort(options, finalSnapshot);
    }
    publishTaskExecutionControls.delete(normalizedTaskId);
  }
}
