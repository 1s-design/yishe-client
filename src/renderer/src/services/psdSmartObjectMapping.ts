import type { SmartObjectConfig } from "../api/photoshop";

type ResizeMode = NonNullable<SmartObjectConfig["resize_mode"]>;

export interface PsdSmartObjectSlot {
  smart_object_name?: string;
  image_path?: string;
  fixed_image_url?: string;
  fixed_image_path?: string;
  disabled?: boolean;
  resize_mode?: ResizeMode;
  custom_options?: SmartObjectConfig["custom_options"];
  tile_size?: number;
  background_image_path?: string;
  rotation?: number;
  [key: string]: any;
}

export interface PsdSmartObjectMappingInput {
  imagePaths: string[];
  configuredSmartObjects?: PsdSmartObjectSlot[];
  analyzedSmartObjects?: Array<{
    name?: string;
    path?: string;
    [key: string]: any;
  }>;
  defaultResizeMode?: ResizeMode;
  defaultRotation?: number;
}

export interface PsdSmartObjectMappingResult {
  smartObjects: SmartObjectConfig[];
  strategy:
    | "configured-slots"
    | "configured-template-expanded-by-analysis"
    | "configured-slots-merged-with-analysis"
    | "analyzed-psd-slots"
    | "image-count-slots";
  caseKey:
    | "single-image-single-slot"
    | "single-image-multiple-slots"
    | "multiple-images-single-slot"
    | "multiple-images-equal-slots"
    | "multiple-images-fewer-than-slots"
    | "multiple-images-more-than-slots"
    | "all-fixed-slots";
  caseDescription: string;
  slotCount: number;
  fixedSlotCount: number;
  dynamicSlotCount: number;
  disabledSlotCount: number;
  imageCount: number;
  reusedLastImage: boolean;
  appendedImageSlots: number;
}

const DEFAULT_RESIZE_MODE: ResizeMode = "contain";
const IGNORE_SMART_OBJECT_MARKER = "ignore";

export function isSlotDisabled(slot?: PsdSmartObjectSlot | null): boolean {
  if (!slot || typeof slot !== "object") {
    return false;
  }
  const raw = (slot as any).disabled;
  if (typeof raw === "boolean") {
    return raw;
  }
  if (typeof raw === "number") {
    return raw === 1;
  }
  if (typeof raw === "string") {
    return raw.trim().toLowerCase() === "true" || raw.trim() === "1";
  }
  return false;
}

export function resolveSlotFixedImageSource(slot?: PsdSmartObjectSlot | null): string {
  if (!slot || typeof slot !== "object") {
    return "";
  }
  return String(
    slot.fixed_image_path ||
      slot.fixed_image_url ||
      slot.image_path ||
      "",
  ).trim();
}

function normalizeImagePaths(imagePaths: string[]) {
  return imagePaths.map((item) => String(item || "").trim()).filter(Boolean);
}

function isProcessableAnalyzedSmartObject(item: any) {
  const name = String(item?.name || "").trim();
  return !name.toLowerCase().includes(IGNORE_SMART_OBJECT_MARKER);
}

function getAnalyzedSmartObjectIdentity(item: any) {
  const smartObject = item?.smart_object || {};
  const uniqueId = String(smartObject?.unique_id || "").trim();
  if (uniqueId) {
    return `unique:${uniqueId}`;
  }

  const path = String(item?.path || "").trim();
  const name = String(item?.name || "").trim();
  const bounds = item?.bounds || {};
  const position = item?.position || {};
  const size = item?.size || {};
  const x1 = bounds.x1 ?? bounds.left ?? position.left ?? position.x ?? "";
  const y1 = bounds.y1 ?? bounds.top ?? position.top ?? position.y ?? "";
  const x2 = bounds.x2 ?? bounds.right ?? position.right ?? "";
  const y2 = bounds.y2 ?? bounds.bottom ?? position.bottom ?? "";
  const width = size.width ?? item?.width ?? "";
  const height = size.height ?? item?.height ?? "";

  return [
    "geometry",
    path,
    name,
    String(x1),
    String(y1),
    String(x2),
    String(y2),
    String(width),
    String(height),
  ].join("|");
}

function dedupeAnalyzedSmartObjects(items: NonNullable<PsdSmartObjectMappingInput["analyzedSmartObjects"]>) {
  const result: NonNullable<PsdSmartObjectMappingInput["analyzedSmartObjects"]> = [];
  const seen = new Set<string>();
  for (const item of items) {
    const identity = getAnalyzedSmartObjectIdentity(item);
    if (seen.has(identity)) {
      continue;
    }
    seen.add(identity);
    result.push(item);
  }
  return result;
}

function buildSlotsFromAnalysis(analyzedSmartObjects?: PsdSmartObjectMappingInput["analyzedSmartObjects"]) {
  if (!Array.isArray(analyzedSmartObjects)) {
    return [];
  }

  return dedupeAnalyzedSmartObjects(analyzedSmartObjects)
    .filter(isProcessableAnalyzedSmartObject)
    .map((item) => {
      const name = String(item?.name || "").trim();
      return name ? { smart_object_name: name } : {};
    });
}

function resolveSlotSource(input: {
  configuredSlots: PsdSmartObjectSlot[];
  analyzedSlots: PsdSmartObjectSlot[];
  imageCount: number;
}): {
  slots: PsdSmartObjectSlot[];
  disabledSlotCount: number;
  strategy: PsdSmartObjectMappingResult["strategy"];
} {
  const disabledSlots = input.configuredSlots.filter((slot) => isSlotDisabled(slot));
  const activeConfiguredSlots = input.configuredSlots.filter((slot) => !isSlotDisabled(slot));
  const disabledSlotCount = disabledSlots.length;
  const disabledNameSet = new Set(
    disabledSlots
      .map((slot) => String(slot?.smart_object_name || "").trim().toLowerCase())
      .filter(Boolean),
  );

  // 从 PSD 分析出的槽位中排除被显式 disabled 的智能对象名称
  const activeAnalyzedSlots =
    disabledNameSet.size > 0
      ? input.analyzedSlots.filter((slot) => {
          const name = String(slot?.smart_object_name || "").trim().toLowerCase();
          return !name || !disabledNameSet.has(name);
        })
      : input.analyzedSlots;

  // 若用户只配置了被 disabled 的命名槽位（例如只写了 { smart_object_name: "background", disabled: true }），
  // 自动使用排除禁用项后的 PSD 分析槽位
  if (activeConfiguredSlots.length === 0 && disabledSlotCount > 0) {
    if (disabledNameSet.size > 0 && activeAnalyzedSlots.length > 0) {
      return {
        slots: activeAnalyzedSlots,
        disabledSlotCount,
        strategy: "configured-slots-merged-with-analysis",
      };
    }
    return {
      slots: [],
      disabledSlotCount,
      strategy: "configured-slots",
    };
  }

  if (activeConfiguredSlots.length === 1 && activeAnalyzedSlots.length > 1) {
    const templateSlot = activeConfiguredSlots[0];
    const configuredName = String(templateSlot?.smart_object_name || "").trim();
    const configuredFixed = resolveSlotFixedImageSource(templateSlot);

    // 仅当单个启用的配置项是“无名称且无固定图的通用模板”时，才展开复制到所有未禁用的分析槽位
    if (!configuredName && !configuredFixed) {
      return {
        slots: activeAnalyzedSlots.map((analyzedSlot) => ({
          ...templateSlot,
          ...analyzedSlot,
        })),
        disabledSlotCount,
        strategy: "configured-template-expanded-by-analysis",
      };
    }

    // 如果只配了单个指定名称的固定槽位（如只写死了 background），自动与 PSD 分析出的其余动态槽位合并
    if (configuredName && configuredFixed) {
      const targetLower = configuredName.toLowerCase();
      let matched = false;
      const merged = activeAnalyzedSlots.map((analyzedSlot) => {
        const analyzedName = String(analyzedSlot?.smart_object_name || "").trim();
        if (!matched && analyzedName.toLowerCase() === targetLower) {
          matched = true;
          return {
            ...analyzedSlot,
            ...templateSlot,
            smart_object_name: analyzedName || configuredName,
          };
        }
        return analyzedSlot;
      });
      if (!matched) {
        merged.push(templateSlot);
      }
      return {
        slots: merged,
        disabledSlotCount,
        strategy: "configured-slots-merged-with-analysis",
      };
    }
  }

  if (activeConfiguredSlots.length > 0) {
    return {
      slots: activeConfiguredSlots,
      disabledSlotCount,
      strategy: "configured-slots",
    };
  }

  if (activeAnalyzedSlots.length > 0) {
    return {
      slots: activeAnalyzedSlots,
      disabledSlotCount,
      strategy: "analyzed-psd-slots",
    };
  }

  return {
    slots: Array.from({ length: input.imageCount }, () => ({})),
    disabledSlotCount,
    strategy: "image-count-slots",
  };
}

function describeMappingCase(
  imageCount: number,
  dynamicSlotCount: number,
  fixedSlotCount: number,
  disabledSlotCount: number,
): {
  caseKey: PsdSmartObjectMappingResult["caseKey"];
  caseDescription: string;
} {
  const notes: string[] = [];
  if (fixedSlotCount > 0) {
    notes.push(`${fixedSlotCount} 个固定图片槽位跳过动态分配`);
  }
  if (disabledSlotCount > 0) {
    notes.push(`${disabledSlotCount} 个已禁用槽位跳过替换`);
  }
  const suffix = notes.length > 0 ? `（${notes.join("，")}）` : "";

  if (dynamicSlotCount === 0 && fixedSlotCount > 0) {
    return {
      caseKey: "all-fixed-slots",
      caseDescription: `全部 ${fixedSlotCount} 个启用槽位均使用配置写死的固定图片${disabledSlotCount > 0 ? `（另有 ${disabledSlotCount} 个已禁用槽位跳过替换）` : ""}。`,
    };
  }

  if (imageCount === 1 && dynamicSlotCount <= 1) {
    return {
      caseKey: "single-image-single-slot",
      caseDescription: `单图 + 单动态槽位：一张素材图替换唯一动态槽位${suffix}。`,
    };
  }

  if (imageCount === 1 && dynamicSlotCount > 1) {
    return {
      caseKey: "single-image-multiple-slots",
      caseDescription: `单图 + 多动态槽位：同一张素材图复用到所有动态槽位${suffix}。`,
    };
  }

  if (imageCount > 1 && dynamicSlotCount <= 1) {
    return {
      caseKey: "multiple-images-single-slot",
      caseDescription: `多图 + 单动态槽位：第一张图替换已有动态槽位，其余图片追加为无名称槽位，交给出图服务按顺序匹配${suffix}。`,
    };
  }

  if (imageCount === dynamicSlotCount) {
    return {
      caseKey: "multiple-images-equal-slots",
      caseDescription: `多图 + 多动态槽位且数量相等：图片和动态槽位按顺序一一匹配${suffix}。`,
    };
  }

  if (imageCount < dynamicSlotCount) {
    return {
      caseKey: "multiple-images-fewer-than-slots",
      caseDescription: `多图少于动态槽位：前面的图片按顺序匹配，剩余动态槽位复用最后一张图${suffix}。`,
    };
  }

  return {
    caseKey: "multiple-images-more-than-slots",
    caseDescription: `多图多于动态槽位：已有动态槽位按顺序匹配，额外图片追加为无名称槽位${suffix}。`,
  };
}

function applyImagesToSlots(input: {
  slots: PsdSmartObjectSlot[];
  imagePaths: string[];
  defaultResizeMode: ResizeMode;
  defaultRotation?: number;
}) {
  let dynamicIndex = 0;

  return input.slots.map((slot) => {
    const fixedImagePath = resolveSlotFixedImageSource(slot);
    const {
      fixed_image_url: _omitFixedUrl,
      fixed_image_path: _omitFixedPath,
      disabled: _omitDisabled,
      ...cleanSlot
    } = slot;

    let resolvedImagePath: string;
    if (fixedImagePath) {
      resolvedImagePath = fixedImagePath;
    } else {
      const actualIndex = Math.min(dynamicIndex, input.imagePaths.length - 1);
      resolvedImagePath = input.imagePaths[actualIndex];
      dynamicIndex += 1;
    }

    const item: SmartObjectConfig = {
      ...cleanSlot,
      image_path: resolvedImagePath,
      resize_mode: slot.resize_mode || input.defaultResizeMode,
    };
    if (slot.rotation !== undefined && slot.rotation !== null && !isNaN(Number(slot.rotation))) {
      item.rotation = Number(slot.rotation);
    } else if (input.defaultRotation !== undefined && !isNaN(Number(input.defaultRotation))) {
      item.rotation = Number(input.defaultRotation);
    }
    return item;
  });
}

function appendExtraImageSlots(input: {
  smartObjects: SmartObjectConfig[];
  imagePaths: string[];
  dynamicSlotCount: number;
  defaultResizeMode: ResizeMode;
  defaultRotation?: number;
}) {
  let appendedImageSlots = 0;
  if (input.dynamicSlotCount === 0 || input.imagePaths.length <= input.dynamicSlotCount) {
    return appendedImageSlots;
  }

  for (let index = input.dynamicSlotCount; index < input.imagePaths.length; index++) {
    const extraSlot: SmartObjectConfig = {
      image_path: input.imagePaths[index],
      resize_mode: input.defaultResizeMode,
    };
    if (input.defaultRotation !== undefined && !isNaN(Number(input.defaultRotation))) {
      extraSlot.rotation = Number(input.defaultRotation);
    }
    input.smartObjects.push(extraSlot);
    appendedImageSlots += 1;
  }
  return appendedImageSlots;
}

/**
 * Build the Photoshop /processPsd smart_objects payload from input images and
 * optional PSD slot metadata.
 *
 * Mapping contract:
 * 1. Any configured slot with `disabled: true` is skipped completely (kept
 *    untouched in the PSD and excluded from both fixed and dynamic replacement).
 * 2. Configured smart_objects are authoritative when present. Their order and
 *    smart_object_name fields define the intended PSD slots.
 * 3. Any active configured slot with a non-empty fixed_image_path /
 *    fixed_image_url / image_path is pinned to that fixed image and skipped
 *    during dynamic image assignment so dynamic stickers only fill non-fixed slots.
 * 4. One generic active configured smart object (no name & no fixed image) acts
 *    as a template expanded across all non-disabled analyzed PSD slots. One named
 *    fixed slot (or disabled-only config) merges with non-disabled analyzed slots.
 * 5. Dynamic images are assigned by order to non-fixed active slots.
 */
export function buildPsdSmartObjectMappings(input: PsdSmartObjectMappingInput): PsdSmartObjectMappingResult {
  const imagePaths = normalizeImagePaths(input.imagePaths);
  const configuredSlots = Array.isArray(input.configuredSmartObjects)
    ? input.configuredSmartObjects
    : [];
  const analyzedSlots = buildSlotsFromAnalysis(input.analyzedSmartObjects);
  const defaultResizeMode = input.defaultResizeMode || DEFAULT_RESIZE_MODE;
  const defaultRotation = input.defaultRotation;
  const slotSource = resolveSlotSource({
    configuredSlots,
    analyzedSlots,
    imageCount: imagePaths.length,
  });

  if (slotSource.slots.length === 0 && slotSource.disabledSlotCount > 0) {
    throw new Error("所有智能对象槽位均已禁用（disabled: true），没有可替换的槽位");
  }

  const fixedSlotCount = slotSource.slots.filter((slot) =>
    Boolean(resolveSlotFixedImageSource(slot)),
  ).length;
  const dynamicSlotCount = slotSource.slots.length - fixedSlotCount;

  if (!imagePaths.length && dynamicSlotCount > 0) {
    throw new Error("缺少可用于替换智能对象的素材图片");
  }

  const slotCount = slotSource.slots.length;
  const caseInfo = describeMappingCase(
    imagePaths.length,
    dynamicSlotCount,
    fixedSlotCount,
    slotSource.disabledSlotCount,
  );
  const smartObjects = applyImagesToSlots({
    slots: slotSource.slots,
    imagePaths,
    defaultResizeMode,
    defaultRotation,
  });
  const appendedImageSlots = appendExtraImageSlots({
    smartObjects,
    imagePaths,
    dynamicSlotCount,
    defaultResizeMode,
    defaultRotation,
  });

  return {
    smartObjects,
    strategy: slotSource.strategy,
    caseKey: caseInfo.caseKey,
    caseDescription: caseInfo.caseDescription,
    slotCount,
    fixedSlotCount,
    dynamicSlotCount,
    disabledSlotCount: slotSource.disabledSlotCount,
    imageCount: imagePaths.length,
    reusedLastImage: dynamicSlotCount > 0 && imagePaths.length < dynamicSlotCount,
    appendedImageSlots,
  };
}
