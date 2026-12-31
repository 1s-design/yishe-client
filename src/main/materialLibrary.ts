/*
 * 通用素材库上传模块（COS 上传 + 服务端 sticker/create 入库）
 *
 * 各采集平台（google-art / pinterest / wikimedia / …）共用本模块：
 * 上传链路、apiBase 解析、登录 token 均在此统一处理，
 * 平台侧只需提供本地文件路径与元数据，避免三处重复实现与 apiBase 写死导致的入库失败。
 */
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import https from "https";
import { URL } from "url";
import sharp from "sharp";
import { inspectCollectImage, resolveCollectImagePolicy } from "./alphaTrim";
import * as imghash from "imghash";
import { uploadFileToCos, generateCosKey, getBackendApiBase, getCurrentAccessToken } from "./cos";

type ServerModule = typeof import("./server");

let serverModulePromise: Promise<ServerModule> | null = null;

function getServerModule() {
  if (!serverModulePromise) {
    serverModulePromise = import("./server");
  }
  return serverModulePromise;
}

/** 入库 payload 通用字段（对齐服务端 sticker/create 契约） */
export interface MaterialLibraryPayload {
  /** COS 路径分类目录，如 google-art / pinterest / wikimedia */
  category: string;
  /** 素材分组标识，与 category 通常一致 */
  group: string;
  /** 来源描述，如 Google Arts & Culture - MoMA */
  source: string;
  /** 原始来源链接 */
  originUrl?: string;
  suffix?: string;
  name?: string;
  nameEn?: string;
  description?: string;
  descriptionEn?: string;
  keywords?: string;
  keywordsEn?: string;
  colorPalette?: string;
  isPublic?: boolean;
  isTexture?: boolean;
  isCustom?: boolean;
  /** 平台扩展元数据（写入 meta 字段） */
  meta?: Record<string, unknown>;
  /**
   * 入库目标：crawler_material（采集素材，默认）| collect_file（采集文件，媒体采集）| sticker（图库贴纸）
   */
  materialTarget?: string;
  /** 文件大小（字节），不传则从本地文件自动提取 */
  fileSize?: number;
  /** 图片宽度（像素），不传则从本地文件自动提取 */
  width?: number;
  /** 图片高度（像素），不传则从本地文件自动提取 */
  height?: number;
  /** 是否抠图素材 */
  isCutout?: boolean;
  /** 采集图片格式策略（透传给质量闸门） */
  imagePolicy?: any;
}

export interface MaterialLibraryResult {
  ok: boolean;
  msg?: string;
  /** 命中 phash 查重（相同图），图片未上传、未入库 */
  duplicate?: boolean;
  /** 命中 phash 相似图（已打标入库并提示用户） */
  similar?: boolean;
  similarTip?: string;
  /** 服务端新建贴纸记录的唯一 ID（uuid） */
  materialId?: string;
  /** 服务端贴纸记录的 URL（COS 直链） */
  materialUrl?: string;
}

/**
 * 入库前 phash 查重 + 相似图检测：命中相同图直接跳过上传，省掉 COS 流量；
 * 命中相似图返回提示与匹配记录，入库时自动打标记。
 * 网络/服务端异常时放行——服务端 createMaterial 仍有兜底查重，不阻断采集。
 */
async function checkPhashDuplicateOnServer(
  phash: string,
): Promise<{
  duplicate: boolean;
  hasSimilar?: boolean;
  matchType?: "exact" | "similar" | "none";
  distance?: number | null;
  similarity?: number;
  scope?: string;
  materialId?: string;
  url?: string;
  matches?: any[];
  message?: string;
}> {
  const safe = { duplicate: false, hasSimilar: false, matchType: "none" as const };
  try {
    const { getTokenValue } = await getServerModule();
    const token = getTokenValue() || (await getCurrentAccessToken()) || "";
    const apiBase = (await getBackendApiBase()).replace(/\/+$/, "");
    const url = new URL(`${apiBase}/crawler/material/check-phash`);
    const body = JSON.stringify({ phash, includeSticker: true });
    return await new Promise((resolve) => {
      const lib = url.protocol === "https:" ? https : http;
      const req = lib.request(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          timeout: 10000,
        },
        (res) => {
          let raw = "";
          res.on("data", (chunk) => (raw += chunk));
          res.on("end", () => {
            try {
              const json = JSON.parse(raw);
              const d = json && json.data ? json.data : json;
              resolve({
                duplicate: !!(d && (d.duplicate || d.matchType === "exact")),
                hasSimilar: !!(d && d.hasSimilar),
                matchType: d && d.matchType,
                distance: d && d.distance,
                similarity: d && d.similarity,
                scope: d && d.scope,
                materialId: d && d.materialId,
                url: d && d.url,
                matches: Array.isArray(d && d.matches) ? d.matches : [],
                message: (d && d.message) || "",
              });
            } catch {
              resolve(safe);
            }
          });
        },
      );
      req.on("timeout", () => {
        req.destroy();
        resolve(safe);
      });
      req.on("error", () => resolve(safe));
      req.write(body);
      req.end();
    });
  } catch {
    return safe;
  }
}

/**
 * 本地计算感知哈希（与服务端 imghash.hash(path, 12, "hex") 同参数，保证哈希可比）。
 * 重活在客户端：服务端不再下载图片算 phash。失败返回空串，不阻断入库。
 */
export async function computePhashLocal(localPath: string, suffix = "jpg"): Promise<string> {
  try {
    const isSvg = String(suffix).toLowerCase() === "svg";
    const tmpPath = path.join(
      os.tmpdir(),
      `mat-phash-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${isSvg ? "png" : "jpg"}`,
    );
    if (isSvg) {
      await sharp(localPath, { limitInputPixels: false, failOn: "none", density: 300 })
        .resize(512, 512, { fit: "inside", withoutEnlargement: true })
        .png()
        .toFile(tmpPath);
    } else {
      const analysisBuffer = await sharp(localPath, { limitInputPixels: false, failOn: "none" })
        .resize(512, 512, { fit: "inside", withoutEnlargement: true })
        .toBuffer();
      fs.writeFileSync(tmpPath, analysisBuffer);
    }
    const phash = await imghash.hash(tmpPath, 12, "hex");
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* 忽略清理失败 */
    }
    return phash || "";
  } catch (e: any) {
    console.warn("[MaterialLibrary] phash 本地计算失败:", e?.message || e);
    return "";
  }
}

/**
 * 上传本地文件到 COS 并写入服务端素材库（sticker 表）。
 *
 * apiBase 未显式指定时，与 COS 配置一致地按当前服务模式动态解析
 * （local → 本地开发后端，remote → api.1s.design），保证 token 与后端同源。
 */
export async function uploadToMaterialLibrary(
  localPath: string,
  fileName: string,
  payload: MaterialLibraryPayload,
): Promise<MaterialLibraryResult> {
  const materialTarget =
    payload?.materialTarget === "collect_file"
      ? "collect_file"
      : payload?.materialTarget === "video_material"
        ? "video_material"
        : payload?.materialTarget === "sticker"
          ? "sticker"
          : "crawler_material";
  const defaultCategory =
    materialTarget === "collect_file"
      ? "collect-file"
      : materialTarget === "video_material"
        ? "video-material"
        : materialTarget === "sticker"
          ? "sticker"
          : "crawler-material";
  const rawCategory = String(payload?.category || "").trim();
  const category =
    rawCategory && rawCategory !== "uncategorized" ? rawCategory : defaultCategory;
  console.log(`[MaterialLibrary] 准备入库: localPath=${localPath}, fileName=${fileName}, category=${category}, target=${materialTarget}`);

  // 1. 客户端本地校验图片有效性并提取宽高/大小（必须在上传 COS 前执行，防止无效/错误页文件浪费云存储）
  let fileSize = payload?.fileSize ?? 0;
  let imgWidth = payload?.width ?? 0;
  let imgHeight = payload?.height ?? 0;
  const isSvgFile = /\.(svg|svgz)$/i.test(fileName) || /\.(svg|svgz)$/i.test(localPath);
  // collect_file / video_material 均支持 image/video/audio/document/other 任意媒体类型；
  // 非图片资源不需要 sharp 解析出宽高，也不应被图片硬闸拦住。
  const collectFileTarget = materialTarget === "collect_file" || materialTarget === "video_material";
  const fileNameSuffix = (fileName.split(".").pop() || "").toLowerCase();
  let effectiveSuffix =
    payload?.suffix || (/^[a-z0-9]{1,8}$/.test(fileNameSuffix) ? fileNameSuffix : "jpg");
  try {
    const stat = await fs.promises.stat(localPath);
    if (!fileSize) fileSize = stat.size;
    // SVG 是矢量，72dpi 渲染出来的像素宽高偏小（如 545×254），会让下游分辨率审核误判；
    // 按 300dpi 计算等效像素尺寸，与 computePhashLocal 的 SVG 渲染密度保持一致
    const meta = await sharp(localPath, isSvgFile ? { density: 300 } : undefined).metadata();
    imgWidth = meta.width || 0;
    imgHeight = meta.height || 0;
    // 如果是 SVG 但没有声明宽高，赋予默认视口
    if (isSvgFile && (!imgWidth || !imgHeight)) {
      imgWidth = imgWidth || 800;
      imgHeight = imgHeight || 800;
    }
    // 后缀以真实内容为准（sharp format）：源站常见「URL 是 .jpg 实为 PNG」，
    // 若不纠正，COS key 与库表 suffix 都会带错后缀，下游按后缀解码会失败
    const sharpFmt = String(meta.format || "").toLowerCase();
    const realSuffix =
      sharpFmt === "jpeg" ? "jpg" :
      ["png", "gif", "webp", "bmp", "avif", "tiff", "svg"].includes(sharpFmt) ? sharpFmt : "";
    if (realSuffix) {
      const curExt = (fileName.split(".").pop() || "").toLowerCase();
      if (curExt !== realSuffix) {
        fileName = `${fileName.replace(/\.[a-z0-9]{1,8}$/i, "")}.${realSuffix}`;
      }
      payload = { ...payload, suffix: realSuffix };
      effectiveSuffix = realSuffix;
    }
  } catch (e: any) {
    // sharp 解析失败说明文件不是有效图片（如 HTML 404/429 错误页或空文件）。
    // crawler_material 一律阻断；collect_file 允许视频/音频/文档，放行到 COS 上传。
    if (!collectFileTarget) {
      throw new Error(`图片解析失败，拒绝上传及入库: ${e?.message || e}`);
    }
  }
  if ((!imgWidth || !imgHeight) && !collectFileTarget) {
    throw new Error("图片解析失败（宽高为 0），拒绝上传及入库");
  }

  // 采集链路「上传前质量闸门·统一出口」
  // collectEngine 在下载后已校验一次，但部分源 hook 会绕过它直接调本函数入库，
  // 故在「上传 COS」之前对所有采集类入库再兜一道：垃圾图零上传。
  // 仅对采集来源启用；用户主动上传的 JPG 设计稿 / 网页截图不受影响。
  const harvestMeta = payload?.meta || {};
  const sourceLower = String(payload?.source || "").toLowerCase();
  const categoryLower = String(payload?.category || payload?.group || "").toLowerCase();
  // 旧版只认 harvestBatchId / collectMethod / source 白名单，但部分源 hook 不传
  // 这些字段就能绕过，导致 JPG / WEBP / 白底图被传到 COS。现改为「默认拦截 +
  // 白名单豁免」：只有用户 / Agent 主动上传、名画导入、本地文件导入等明确非
  // 采集场景才跳过；需要临时放行时可显式传 meta.skipImagePolicy = true。
  const POLICY_EXEMPT =
    harvestMeta.skipImagePolicy === true ||
    ["agent", "agent-upload", "manual", "local", "webcollect-upload"].includes(sourceLower) ||
    sourceLower.includes("upload") ||
    sourceLower.includes("agent") ||
    sourceLower.includes("artsandculture") ||
    sourceLower.includes("google arts") ||
    ["google-art", "agent-upload", "design", "user-upload"].includes(categoryLower);
  // sticker（图库贴纸，如裁剪审核产物）不是采集素材，不走采集质量闸门
  const isCollectImage = materialTarget === "crawler_material" && !POLICY_EXEMPT;
  if (isCollectImage) {
    try {
      const gateBuf = await fs.promises.readFile(localPath);
      const verdict = await inspectCollectImage(
        gateBuf,
        resolveCollectImagePolicy(harvestMeta.imagePolicy, payload?.imagePolicy),
      );
      if (!verdict.ok) {
        throw new Error(
          `[图片质量闸门·统一出口] 拒绝上传: ${verdict.reason}` +
            ` (格式=${verdict.format} 尺寸=${verdict.width}x${verdict.height} alpha=${verdict.hasAlpha})`,
        );
      }
    } catch (e: any) {
      if (String(e?.message || "").includes("[图片质量闸门")) throw e;
      throw new Error(`图片质量闸门校验失败，拒绝上传: ${e?.message || e}`);
    }
  }

  const aspectRatio = imgWidth && imgHeight ? Number((imgWidth / imgHeight).toFixed(6)) : null;

  // 1.5 感知哈希提前算：服务端不下载图片算 phash，且必须在上传 COS 前完成查重。
  // 非图片媒体资源没有宽高，跳过（返回空串，后续照常入库）。
  let phash = "";
  if (imgWidth && imgHeight) {
    phash = await computePhashLocal(localPath, effectiveSuffix);
  }

  // 1.6 采集入库前 phash 查重 + 相似图检测：
  // - 相同图（exact）：直接丢弃，不产生 COS 流量、不进采集库，并提示用户；
  // - 相似图（similar）：允许入库但在 meta 中自动打标并提示用户。
  let similarMetaPatch: Record<string, unknown> = {};
  if (materialTarget === "crawler_material" && phash) {
    const dup = await checkPhashDuplicateOnServer(phash);
    if (dup.duplicate) {
      const tip = dup.message || `图库中已存在相同图片（${dup.scope || "素材库"}），已跳过采集`;
      console.log(
        `[MaterialLibrary] 跳过重复图: phash=${phash}, 命中=${dup.scope}:${dup.materialId}, dist=${dup.distance}, file=${fileName}`,
      );
      return {
        ok: false,
        duplicate: true,
        msg: tip,
      };
    }
    if (dup.matchType === "similar" || dup.hasSimilar) {
      const tip = dup.message || `图库中存在相似图片（相似度 ${dup.similarity ?? ""}%），已自动标记`;
      console.log(
        `[MaterialLibrary] 发现相似图并自动打标: phash=${phash}, 命中=${dup.scope}:${dup.materialId}, sim=${dup.similarity}%, file=${fileName}`,
      );
      similarMetaPatch = {
        similarFlag: true,
        similarDistance: dup.distance ?? null,
        similarSimilarity: dup.similarity ?? null,
        similarTip: tip,
        similarMatches: (dup.matches || []).slice(0, 3),
      };
    }
  }

  // 2. 校验通过后，上传 COS
  const cosKey = await generateCosKey({ category, filename: fileName });
  console.log(`[MaterialLibrary] 开始上传 COS: cosKey=${cosKey}`);
  const cosResult = await uploadFileToCos(localPath, cosKey);
  if (!cosResult.ok || !cosResult.url) {
    console.error(`[MaterialLibrary] ❌ COS 上传失败:`, cosResult);
    return {
      ok: false,
      msg: "msg" in cosResult ? (cosResult.msg as string) : "COS 上传失败",
    };
  }
  console.log(`[MaterialLibrary] ✅ COS 上传成功: url=${cosResult.url}, key=${cosResult.key}`);

  // 3. 入库
  try {
    const { getTokenValue } = await getServerModule();
    const serverToken = getTokenValue();
    const windowToken = await getCurrentAccessToken();
    const token = serverToken || windowToken || "";
    const apiBase = (await getBackendApiBase()).replace(/\/+$/, "");

    const clean4ByteEmoji = (s: any) =>
      typeof s === "string" ? s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "").trim() : s;

    // phash 已在上传前算好（见步骤 1.5），这里直接复用。

    const name = (
      clean4ByteEmoji(payload?.name) ||
      clean4ByteEmoji(payload?.nameEn) ||
      clean4ByteEmoji(fileName.replace(/\.(jpg|png|jpeg|webp|svg)$/i, "")) ||
      `material_${Date.now()}`
    ).slice(0, 500);
    const nameEn = (clean4ByteEmoji(payload?.nameEn) || name).slice(0, 500);
    const description = clean4ByteEmoji(payload?.description || "").slice(0, 990);
    const descriptionEn = clean4ByteEmoji(payload?.descriptionEn || payload?.description || "").slice(0, 990);
    const keywords = clean4ByteEmoji(payload?.keywords || "").slice(0, 990);
    const keywordsEn = clean4ByteEmoji(payload?.keywordsEn || payload?.keywords || "").slice(0, 990);
    const group = clean4ByteEmoji(payload?.group || category).slice(0, 500);

    const commonMeta = {
      collectedAt: new Date().toISOString(),
      cosKey: cosResult.key,
      ...(payload?.meta || {}),
      ...similarMetaPatch,
    };

    // 入库目标：sticker（图库贴纸）| collect_file（采集文件）| crawler_material（采集素材，默认）
    const isSticker = materialTarget === "sticker";
    let postData: string;
    let apiPath: string;
    if (isSticker) {
      // 图库贴纸：走 /sticker/create，body 是单个贴纸对象（不是 items 数组）。
      // isPublic 默认 true，确保裁剪产物在图库列表可见；meta 保留裁剪来源快照。
      postData = JSON.stringify({
        url: cosResult.url,
        originUrl: (payload?.originUrl || "").slice(0, 1000),
        name,
        description,
        keywords,
        suffix: effectiveSuffix,
        source: clean4ByteEmoji(payload?.source || "").slice(0, 500),
        group,
        width: imgWidth || null,
        height: imgHeight || null,
        aspectRatio,
        phash: phash || "",
        isPublic: payload?.isPublic ?? true,
        isCustom: payload?.isCustom ?? false,
        isTexture: payload?.isTexture ?? false,
        isCutout: payload?.isCutout ?? false,
        meta: commonMeta,
      });
      apiPath = `${apiBase}/sticker/create`;
    } else {
      const importItem = {
        url: cosResult.url,
        originUrl: (payload?.originUrl || "").slice(0, 1000),
        name,
        description,
        keywords,
        keywordsEn,
        suffix: effectiveSuffix,
        source: clean4ByteEmoji(payload?.source || "").slice(0, 500),
        fileSize: fileSize || null,
        width: imgWidth || null,
        height: imgHeight || null,
        aspectRatio,
        phash: phash || "",
        isCutout: payload?.isCutout ?? false,
        meta: commonMeta,
      };
      postData = JSON.stringify({
        items: [
          materialTarget === "collect_file" || materialTarget === "video_material"
            ? { ...importItem, keywords: clean4ByteEmoji(payload?.keywords || "").slice(0, 1000) }
            : importItem,
        ],
      });
      apiPath =
        materialTarget === "collect_file"
          ? `${apiBase}/collect-file/import-from-cos`
          : materialTarget === "video_material"
            ? `${apiBase}/video-material/import-from-cos`
            : `${apiBase}/crawler/material/import-from-cos`;
    }

    const apiUrl = new URL(apiPath);
    console.log(`[MaterialLibrary] 发起入库请求(${materialTarget}): ${apiUrl.toString()}, tokenPresent=${Boolean(token)}`);
    const options = {
      hostname: apiUrl.hostname,
      port: apiUrl.port || (apiUrl.protocol === "https:" ? 443 : 80),
      path: apiUrl.pathname + apiUrl.search,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(postData),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      rejectUnauthorized: false,
    };

    return new Promise((resolve) => {
      // 本地开发后端可能是 http://；不能无条件使用 https.request。
      const transport = apiUrl.protocol === "http:" ? http : https;
      const req = transport.request(options, (res: any) => {
        let data = "";
        res.on("data", (chunk: Buffer) => {
          data += chunk.toString();
        });
        res.on("end", () => {
          try {
            console.log(`[MaterialLibrary] 入库响应(${materialTarget}) 状态码: ${res.statusCode}, 响应体: ${data.slice(0, 300)}`);
            if (res.statusCode && res.statusCode >= 400) {
              console.error(`[MaterialLibrary] ❌ 入库响应(${materialTarget}) HTTP ${res.statusCode}: ${data}`);
              // COS 已传成功：带上 materialUrl 让调用方免于二次上传
              resolve({ ok: false, msg: `HTTP ${res.statusCode}: 请求失败 (${data || '无详情'})`, materialUrl: cosResult.url });
              return;
            }
            const result = JSON.parse(data);
            // 后端 TransformInterceptor：{ code: 0, data: {...}, status: true }
            const innerData = result.data || result;
            if (isSticker) {
              // /sticker/create 直接返回新建贴纸实体（含 id）
              const created = innerData?.id ? innerData : innerData?.sticker || innerData?.data;
              if (created?.id) {
                console.log(`[MaterialLibrary] ✅ 图库贴纸创建成功: id=${created.id}, url=${created.url}`);
                resolve({
                  ok: true,
                  materialId: String(created.id),
                  materialUrl: created.url || cosResult.url,
                });
              } else {
                console.error(`[MaterialLibrary] ❌ 图库贴纸创建失败:`, result);
                resolve({
                  ok: false,
                  msg: innerData?.message || "图库贴纸创建失败",
                  materialUrl: cosResult.url,
                });
              }
              return;
            }
            if (innerData.success > 0 && innerData.items?.length > 0) {
              const created = innerData.items[0];
              console.log(`[MaterialLibrary] ✅ ${materialTarget} 创建成功: id=${created?.id}, url=${created?.url}`);
              resolve({
                ok: true,
                materialId: created?.id || undefined,
                // 服务端未回传 url 时回落到已上传的 COS 地址，避免调用方再传一次
                materialUrl: created?.url || cosResult.url,
              });
            } else {
              console.error(`[MaterialLibrary] ❌ ${materialTarget} 创建失败:`, result);
              resolve({
                ok: false,
                msg: (innerData.errors?.[0]?.error) || innerData.message || "素材库保存失败",
                materialUrl: cosResult.url,
              });
            }
          } catch (e: any) {
            console.error(`[MaterialLibrary] ❌ 入库响应解析异常(${materialTarget}): ${e?.message}`);
            resolve({ ok: false, msg: "素材库 API 响应解析失败", materialUrl: cosResult.url });
          }
        });
      });

      req.on("error", (err: Error) => {
        console.error(`[MaterialLibrary] ❌ 入库 API 请求网络异常(${materialTarget}): ${err.message}`);
        resolve({ ok: false, msg: `素材库 API 请求失败: ${err.message}`, materialUrl: cosResult.url });
      });

      req.write(postData);
      req.end();
    });
  } catch (error: any) {
    console.error(`[MaterialLibrary] ❌ 上传到素材库外层捕获异常: ${error?.message}`);
    return {
      ok: false,
      msg: `上传到素材库失败: ${error?.message || String(error)}`,
      // COS 可能已上传成功（异常发生在入库阶段），回传地址供调用方兜底复用
      materialUrl: cosResult.url,
    };
  }
}

/** 将本地文件上传到素材库的完整辅助函数（供能力工具组装元数据用） */
export async function syncLocalFileToMaterialLibrary(options: {
  filePath: string;
  fileName?: string;
  category: string;
  group?: string;
  source: string;
  originUrl?: string;
  title?: string;
  description?: string;
  keywords?: string[];
  keywordsEn?: string[];
  meta?: Record<string, unknown>;
}): Promise<
  MaterialLibraryResult & {
    filePath?: string;
    fileName?: string;
    fileSize?: number;
    materialLibraryOk?: boolean;
  }> {
  const { filePath, category, source } = options;
  if (!fs.existsSync(filePath)) {
    return { ok: false, msg: "文件不存在，无法上传" };
  }
  const fileName = options.fileName || path.basename(filePath);
  const title =
    options.title || fileName.replace(/\.(jpg|png|jpeg|webp)$/i, "");
  const size = await fs.promises
    .stat(filePath)
    .then((s) => s.size)
    .catch(() => 0);

  const result = await uploadToMaterialLibrary(filePath, fileName, {
    category,
    group: options.group || category,
    source,
    originUrl: options.originUrl,
    name: title,
    nameEn: title,
    description: options.description || "",
    descriptionEn: options.description || "",
    keywords: (options.keywords || []).join(","),
    keywordsEn: (options.keywordsEn || options.keywords || []).join(","),
    meta: options.meta,
  });

  return {
    ok: result.ok,
    msg: result.msg,
    materialId: result.materialId,
    materialUrl: result.materialUrl,
    filePath,
    fileName,
    fileSize: size,
    materialLibraryOk: result.ok,
  };
}
