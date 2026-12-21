/*
 * @Author: chan-max jackieontheway666@gmail.com
 * @Date: 2025-06-08 23:07:32
 * @LastEditors: chan-max jackieontheway666@gmail.com
 * @LastEditTime: 2025-06-11 19:54:06
 * @FilePath: /yishe-electron/src/preload/index.ts
 * @Description: 这是默认设置,请设置`customMade`, 打开koroFileHeader查看配置 进行设置: https://github.com/OBKoro1/koro1FileHeader/wiki/%E9%85%8D%E7%BD%AE
 */
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { electronAPI } from "@electron-toolkit/preload";

// Custom APIs for renderer
const api = {
  showTrayNotification: (options: { title: string; body: string }) =>
    ipcRenderer.invoke("show-tray-notification", options),
  updateTrayTooltip: (tooltip: string) =>
    ipcRenderer.invoke("update-tray-tooltip", tooltip),
  hideMainWindow: () => ipcRenderer.invoke("hide-main-window"),
  showMainWindow: () => ipcRenderer.invoke("show-main-window"),
  confirmExit: () => ipcRenderer.invoke("confirm-exit"),
  getAppVersion: () => ipcRenderer.invoke("get-app-version"),
  openExternal: (url: string) => ipcRenderer.invoke("open-external", url),
  toggleDevTools: () => ipcRenderer.invoke("toggle-devtools"),
  setTitleBarTheme: (theme: "light" | "dark") =>
    ipcRenderer.invoke("title-bar:set-theme", theme),
  writeClientLog: (payload: {
    level?: string;
    module?: string;
    message?: string;
    context?: Record<string, any>;
  }) => ipcRenderer.invoke("client-log:write", payload),
  queryClientLog: (action: string, payload?: Record<string, any>) =>
    ipcRenderer.invoke("client-log:query", action, payload || {}),
  // 新增 token 相关方法
  saveToken: (token: string) => ipcRenderer.invoke("save-token", token),
  getToken: () => ipcRenderer.invoke("get-token"),
  isTokenExist: () => ipcRenderer.invoke("is-token-exist"),
  clearToken: () => ipcRenderer.invoke("clear-token"),
  getDeviceKey: () => ipcRenderer.invoke("get-device-key"),
  getLocalDatabaseInfo: () => ipcRenderer.invoke("local-database:get-info"),
  // 图片裁剪审核执行引擎
  getCropTaskStatus: () => ipcRenderer.invoke("crop-task:status"),
  triggerCropTaskPoll: () => ipcRenderer.invoke("crop-task:poll"),
  updateCronSchedules: (schedules: any[]) => ipcRenderer.invoke("cron-collect:update-schedules", schedules),
  onAppRuntimeEvent: (callback: (event: any) => void) => {
    ipcRenderer.on("app-runtime-event", (_event, payload) => callback(payload));
  },
  onExtensionConnectionStatus: (callback: (status: any) => void) => {
    ipcRenderer.on("extension-connection-status", (_event, status) =>
      callback(status),
    );
  },
  // OAuth 一键授权登录
  onOAuthToken: (callback: (token: string) => void) => {
    ipcRenderer.on("oauth:token", (_event, token) => callback(token));
  },
  offOAuthToken: (callback: (token: string) => void) => {
    ipcRenderer.removeListener("oauth:token", (_event, token) => callback(token));
  },
  onOAuthError: (callback: (error: string) => void) => {
    ipcRenderer.on("oauth:error", (_event, error) => callback(error));
  },
  offOAuthError: (callback: (error: string) => void) => {
    ipcRenderer.removeListener("oauth:error", (_event, error) => callback(error));
  },
  // 工作目录相关方法
  selectWorkspaceDirectory: () =>
    ipcRenderer.invoke("select-workspace-directory"),
  getWorkspaceDirectory: () => ipcRenderer.invoke("get-workspace-directory"),
  setWorkspaceDirectory: (path: string) =>
    ipcRenderer.invoke("set-workspace-directory", path),
  inspectWorkspaceStorage: () =>
    ipcRenderer.invoke("workspace-storage:inspect"),
  cleanupWorkspaceStorage: (payload: {
    categoryIds: string[];
    olderThanDays?: number;
  }) => ipcRenderer.invoke("workspace-storage:cleanup", payload),
  openWorkspaceStoragePath: (relativePath?: string) =>
    ipcRenderer.invoke("workspace-storage:open", { relativePath }),
  getImageToolStatus: () => ipcRenderer.invoke("image-tool:get-status"),
  startImageToolService: () => ipcRenderer.invoke("image-tool:start"),
  stopImageToolService: () => ipcRenderer.invoke("image-tool:stop"),
  getImageToolDirectories: () =>
    ipcRenderer.invoke("image-tool:get-directories"),
  getImageToolCatalog: () => ipcRenderer.invoke("image-tool:get-catalog"),
  getImageToolOperations: () => ipcRenderer.invoke("image-tool:get-operations"),
  getImageToolOperationSchemas: () =>
    ipcRenderer.invoke("image-tool:get-operation-schemas"),
  getImageToolOperationDetail: (type: string) =>
    ipcRenderer.invoke("image-tool:get-operation-detail", type),
  getImageToolExamples: () => ipcRenderer.invoke("image-tool:get-examples"),
  getImageToolExampleDetail: (id: string) =>
    ipcRenderer.invoke("image-tool:get-example-detail", id),
  getImageToolVariationsConfig: () =>
    ipcRenderer.invoke("image-tool:get-variations-config"),
  saveImageToolInput: (payload: { sourcePath: string; fileName?: string }) =>
    ipcRenderer.invoke("image-tool:save-input", payload),
  getImageToolInfo: (payload: {
    sourcePath?: string;
    imageUrl?: string;
    image?: string;
    filename?: string;
    engine?: string;
  }) => ipcRenderer.invoke("image-tool:get-info", payload),
  processImageTool: (payload: {
    sourcePath?: string;
    imageUrl?: string;
    image?: string;
    filename?: string;
    operations: Array<any>;
    outputPrefix?: string;
    engine?: string;
  }) => ipcRenderer.invoke("image-tool:process", payload),
  processImageToolWithPrompt: (payload: {
    prompt: string;
    sourcePath?: string;
    imageUrl?: string;
    image?: string;
    filename?: string;
    outputPrefix?: string;
    engine?: string;
  }) => ipcRenderer.invoke("image-tool:process-with-prompt", payload),
  generateImageToolVariations: (payload: {
    sourcePath?: string;
    imageUrl?: string;
    image?: string;
    filename?: string;
    engine?: string;
  }) => ipcRenderer.invoke("image-tool:variations", payload),
  listImageToolFiles: (payload: {
    directory?: "uploads" | "output" | "template" | "temp";
  }) => ipcRenderer.invoke("image-tool:list-files", payload),
  deleteImageToolFile: (payload: {
    directory?: "uploads" | "output" | "template" | "temp";
    fileName: string;
  }) => ipcRenderer.invoke("image-tool:delete-file", payload),
  clearImageToolFiles: (payload: {
    directory?: "uploads" | "output" | "template" | "temp";
  }) => ipcRenderer.invoke("image-tool:clear-files", payload),
  // AI 图片超分能力由主进程在图片处理链路中提供，渲染进程不直接调用
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  getVideoTemplateStatus: () => ipcRenderer.invoke("video-template:get-status"),
  startVideoTemplateService: () => ipcRenderer.invoke("video-template:start"),
  stopVideoTemplateService: () => ipcRenderer.invoke("video-template:stop"),
  getVideoTemplateCatalog: () =>
    ipcRenderer.invoke("video-template:get-catalog"),
  listVideoTemplateRenders: () =>
    ipcRenderer.invoke("video-template:list-renders"),
  getVideoTemplateRender: (jobId: string) =>
    ipcRenderer.invoke("video-template:get-render", jobId),
  enqueueVideoTemplateRender: (payload: {
    templateId: string;
    inputProps?: Record<string, any>;
  }) => ipcRenderer.invoke("video-template:enqueue-render", payload),
  cancelVideoTemplateRender: (jobId: string) =>
    ipcRenderer.invoke("video-template:cancel-render", jobId),
  getAiTtsStatus: () => ipcRenderer.invoke("ai-tts:get-status"),
  processAiTtsAudio: (payload: Record<string, any>) =>
    ipcRenderer.invoke("ai-tts:process-audio", payload),
  openPath: (path: string) => ipcRenderer.invoke("open-path", path),
  // 文件下载相关方法
  downloadFile: (url: string) => ipcRenderer.invoke("download-file", url),
  // 文件查询相关方法
  checkFileDownloaded: (url: string) =>
    ipcRenderer.invoke("check-file-downloaded", url),
  checkLocalFileExists: (filePath: string) =>
    ipcRenderer.invoke("check-local-file-exists", filePath),
  // 外部进程 / 插件管理
  listExternalProcesses: () => ipcRenderer.invoke("list-external-processes"),
  startExternalProcess: (id: string) =>
    ipcRenderer.invoke("start-external-process", id),
  stopExternalProcess: (id: string, force?: boolean) =>
    ipcRenderer.invoke("stop-external-process", id, force),
  restartExternalProcess: (id: string) =>
    ipcRenderer.invoke("restart-external-process", id),
  invokeAutoBrowser: (request: {
    method?: string;
    path: string;
    query?: Record<string, any>;
    body?: any;
  }) => ipcRenderer.invoke("auto-browser:invoke", request),
  // Google Arts 高清图片
  getGoogleArtStatus: () => ipcRenderer.invoke("google-art:status"),
  getGoogleArtZooms: (url: string) =>
    ipcRenderer.invoke("google-art:get-zooms", url),
  searchGoogleArts: (payload: {
    keyword: string;
    page?: number;
    hl?: string;
    maxCount?: number;
    cursor?: string | null;
  }) => ipcRenderer.invoke("google-art:search", payload),
  syncGoogleArtToMaterialLibrary: (payload: {
    url: string;
    zoomLevel: number;
  }) => ipcRenderer.invoke("google-art:sync", payload),
  // Pinterest 图搜与下载
  searchPinterest: (payload: {
    keyword: string;
    scope?: string;
    limit?: number;
    imageOnly?: boolean;
    bookmark?: string | null;
  }) => ipcRenderer.invoke("pinterest:search", payload),
  getPinterestStatus: () => ipcRenderer.invoke("pinterest:status"),
  downloadPinterestImage: (payload: { imageUrl: string; filename?: string }) =>
    ipcRenderer.invoke("pinterest:download", payload),
  syncPinterestToMaterialLibrary: (payload: {
    imageUrl: string;
    metadata?: Record<string, any>;
  }) => ipcRenderer.invoke("pinterest:sync", payload),
  // Wikimedia Commons 图搜与下载
  searchWikimedia: (payload: {
    keyword: string;
    limit?: number;
    imageOnly?: boolean;
    offset?: number | null;
  }) => ipcRenderer.invoke("wikimedia:search", payload),
  getWikimediaStatus: () => ipcRenderer.invoke("wikimedia:status"),
  downloadWikimediaImage: (payload: { imageUrl: string; filename?: string }) =>
    ipcRenderer.invoke("wikimedia:download", payload),
  syncWikimediaToMaterialLibrary: (payload: {
    imageUrl: string;
    metadata?: Record<string, any>;
  }) => ipcRenderer.invoke("wikimedia:sync", payload),
  // Pexels 高清摄影图搜与下载
  searchPexels: (payload: { keyword: string; limit?: number; page?: number }) =>
    ipcRenderer.invoke("pexels:search", payload),
  getPexelsStatus: () => ipcRenderer.invoke("pexels:status"),
  downloadPexelsImage: (payload: { imageUrl: string; filename?: string }) =>
    ipcRenderer.invoke("pexels:download", payload),
  syncPexelsToMaterialLibrary: (payload: {
    imageUrl: string;
    metadata?: Record<string, any>;
  }) => ipcRenderer.invoke("pexels:sync", payload),
  // Pixabay 免费图库图搜与下载
  searchPixabay: (payload: {
    keyword: string;
    limit?: number;
    page?: number;
  }) => ipcRenderer.invoke("pixabay:search", payload),
  getPixabayStatus: () => ipcRenderer.invoke("pixabay:status"),
  downloadPixabayImage: (payload: { imageUrl: string; filename?: string }) =>
    ipcRenderer.invoke("pixabay:download", payload),
  syncPixabayToMaterialLibrary: (payload: {
    imageUrl: string;
    metadata?: Record<string, any>;
  }) => ipcRenderer.invoke("pixabay:sync", payload),
  uploadFileToCos: (payload: { filePath: string; key?: string }) =>
    ipcRenderer.invoke("cos:upload-file", payload),
  // 媒体采集（客户端执行）
  mediaCollectSearch: (payload: {
    source: string
    query: string
    mediaType?: string
    page?: number
    pageSize?: number
    /** Magnific 专用：资源类型（video/photo/vector/icon） */
    resourceType?: 'video' | 'photo' | 'vector' | 'icon'
    /** Magnific 图标专用：standard / animated / all */
    iconType?: 'standard' | 'animated' | 'all'
    /** Magnific 排序：relevance / recent */
    order?: 'relevance' | 'recent'
  }) => ipcRenderer.invoke("media-collect:search", payload),
  mediaCollectImport: (payload: { items: any[] }) =>
    ipcRenderer.invoke("media-collect:import", payload),
  mediaCollectGetProviders: () =>
    ipcRenderer.invoke("media-collect:providers"),
  generateCosKey: (payload: {
    category: string;
    filename: string;
    account?: string;
    userId?: string | number;
    entityId?: string | number;
    subDirectory?: string;
    isThumbnail?: boolean;
    timestamp?: number;
  }) => ipcRenderer.invoke("cos:generate-key", payload),
  // 本地服务管理
  startLocalService: () => ipcRenderer.invoke("start-local-service"),
  stopLocalService: () => ipcRenderer.invoke("stop-local-service"),
  checkLocalServiceStatus: () =>
    ipcRenderer.invoke("check-local-service-status"),
  // MCP Server 管理
  startMcpServer: () => ipcRenderer.invoke("mcp-server:start"),
  stopMcpServer: () => ipcRenderer.invoke("mcp-server:stop"),
  checkMcpServerStatus: () => ipcRenderer.invoke("mcp-server:status"),
  // MCP 工具执行
  callMcpTool: (
    toolName: string,
    toolArgs: Record<string, any>,
    context?: { sessionId?: string; runId?: string },
  ) => ipcRenderer.invoke("mcp:call-tool", toolName, toolArgs, context),
  listMcpTools: () => ipcRenderer.invoke("mcp:list-tools"),
  // Agent Run Worker 执行与能力列表
  executeWorkerTask: (task: any) =>
    ipcRenderer.invoke("worker:execute-task", task),
  listWorkerCapabilities: () =>
    ipcRenderer.invoke("worker:list-capabilities"),
  // Agent 配置同步
  setAgentConfig: (config: {
    keyId: number | null;
    model: string;
    baseUrl: string;
    apiKey: string;
    enabled: boolean;
  }) => ipcRenderer.invoke("agent-config:set", config),
  getAgentConfig: () => ipcRenderer.invoke("agent-config:get"),
  // 通用图片上传（在 renderer 端执行）
  downloadImageAndUploadMaterial: (params: {
    url: string;
    name?: string;
    description?: string;
    keywords?: string;
    target?: "sticker" | "crawler-material";
  }) => ipcRenderer.invoke("material:download-and-upload", params),
  // 兼容旧命名
  downloadImageAndUploadToCrawler: (params: {
    url: string;
    name?: string;
    description?: string;
    keywords?: string;
    target?: "sticker" | "crawler-material";
  }) => ipcRenderer.invoke("material:download-and-upload", params),
  // 图片转PNG转换（支持SVG、WebP等）
  convertToPng: (payload: {
    inputPath: string;
    pngPath: string;
    width?: number;
    height?: number;
  }) => ipcRenderer.invoke("convert-to-png", payload),
  // Rawpixel API 导出
  searchRawpixel: (payload: {
    keyword: string;
    limit?: number;
    page?: number;
    sort?: string;
  }) => ipcRenderer.invoke("rawpixel:search", payload),
  getRawpixelStatus: () => ipcRenderer.invoke("rawpixel:status"),
  downloadRawpixelImage: (payload: { imageUrl: string; filename?: string }) =>
    ipcRenderer.invoke("rawpixel:download", payload),
  syncRawpixelToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("rawpixel:sync", { imageUrl, metadata }),
  // StockSnap API 导出
  searchStockSnap: (payload: {
    keyword: string;
    limit?: number;
    page?: number;
    sort?: string;
  }) => ipcRenderer.invoke("stocksnap:search", payload),
  getStockSnapStatus: () => ipcRenderer.invoke("stocksnap:status"),
  downloadStockSnapImage: (payload: { imageUrl: string; filename?: string }) =>
    ipcRenderer.invoke("stocksnap:download", payload),
  syncStockSnapToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("stocksnap:sync", { imageUrl, metadata }),
  // Openverse API 导出
  searchOpenverse: (payload: {
    query: string;
    limit?: number;
    page?: number;
  }) => ipcRenderer.invoke("openverse:search", payload),
  getOpenverseStatus: () => ipcRenderer.invoke("openverse:status"),
  downloadOpenverseImage: (payload: { imageUrl: string; filename?: string }) =>
    ipcRenderer.invoke("openverse:download", payload),
  syncOpenverseToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("openverse:sync", { imageUrl, metadata }),
  // Kaboompics API 导出
  searchKaboompics: (payload: {
    query: string;
    limit?: number;
    page?: number;
  }) => ipcRenderer.invoke("kaboompics:search", payload),
  getKaboompicsStatus: () => ipcRenderer.invoke("kaboompics:status"),
  downloadKaboompicsImage: (payload: { imageUrl: string; filename?: string }) =>
    ipcRenderer.invoke("kaboompics:download", payload),
  syncKaboompicsToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("kaboompics:sync", { imageUrl, metadata }),
  // Magnific API 导出
  searchMagnific: (payload: {
    query: string;
    limit?: number;
    page?: number;
    resourceType?: "video" | "icon" | "photo" | "vector";
    license?: "free" | "premium" | "all";
    order?: "relevance" | "recent";
    iconType?: "standard" | "animated" | "all";
  }) => ipcRenderer.invoke("magnific:search", payload),
  getMagnificStatus: () => ipcRenderer.invoke("magnific:status"),
  downloadMagnificVideo: (payload: {
    videoUrl?: string;
    fileUrl?: string;
    filename?: string;
    suffix?: string;
  }) => ipcRenderer.invoke("magnific:download", payload),
  syncMagnificToMaterialLibrary: (
    fileUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("magnific:sync", { fileUrl, metadata }),
  // Openclipart API 导出
  searchOpenclipart: (payload: {
    query: string;
    limit?: number;
    page?: number;
    formatPreference?: "svg" | "png";
  }) => ipcRenderer.invoke("openclipart:search", payload),
  getOpenclipartStatus: () => ipcRenderer.invoke("openclipart:status"),
  downloadOpenclipartImage: (payload: {
    imageUrl: string;
    filename?: string;
    format?: "svg" | "png";
  }) => ipcRenderer.invoke("openclipart:download", payload),
  syncOpenclipartToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("openclipart:sync", { imageUrl, metadata }),
  // undraw API 导出
  searchUndraw: (payload: {
    query: string;
    limit?: number;
    page?: number;
    color?: string;
  }) => ipcRenderer.invoke("undraw:search", payload),
  getUndrawStatus: () => ipcRenderer.invoke("undraw:status"),
  downloadUndrawImage: (payload: {
    imageUrl: string;
    filename?: string;
    color?: string;
  }) => ipcRenderer.invoke("undraw:download", payload),
  syncUndrawToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("undraw:sync", { imageUrl, metadata }),
  // Vecteezy API 导出
  searchVecteezy: (payload: {
    query: string;
    limit?: number;
    page?: number;
    mediaType?: "photos" | "png" | "vector";
  }) => ipcRenderer.invoke("vecteezy:search", payload),
  getVecteezyStatus: () => ipcRenderer.invoke("vecteezy:status"),
  downloadVecteezyAsset: (payload: {
    imageUrl: string;
    filename?: string;
    format?: "svg" | "png" | "jpg";
  }) => ipcRenderer.invoke("vecteezy:download", payload),
  syncVecteezyToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("vecteezy:sync", { imageUrl, metadata }),
  // OpenMoji API 导出
  searchOpenMoji: (payload: {
    query: string;
    limit?: number;
    page?: number;
    style?: "color" | "black";
    group?: string;
  }) => ipcRenderer.invoke("openmoji:search", payload),
  getOpenMojiStatus: () => ipcRenderer.invoke("openmoji:status"),
  downloadOpenMojiEmoji: (payload: {
    imageUrl: string;
    filename?: string;
    style?: "color" | "black";
  }) => ipcRenderer.invoke("openmoji:download", payload),
  syncOpenMojiToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("openmoji:sync", { imageUrl, metadata }),
  // Google Icons API 导出
  searchGoogleIcons: (payload: {
    query: string;
    limit?: number;
    page?: number;
    style?: "outlined" | "rounded" | "sharp" | "two-tone";
    size?: number;
  }) => ipcRenderer.invoke("googleicons:search", payload),
  getGoogleIconsStatus: () => ipcRenderer.invoke("googleicons:status"),
  downloadGoogleIcon: (payload: {
    imageUrl: string;
    filename?: string;
    style?: string;
  }) => ipcRenderer.invoke("googleicons:download", payload),
  syncGoogleIconsToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("googleicons:sync", { imageUrl, metadata }),
  // Emojipedia API 导出
  searchEmojipedia: (payload: {
    query: string;
    limit?: number;
    page?: number;
    category?: string;
    platform?: string;
  }) => ipcRenderer.invoke("emojipedia:search", payload),
  getEmojipediaStatus: () => ipcRenderer.invoke("emojipedia:status"),
  downloadEmojipediaItem: (payload: {
    imageUrl: string;
    filename?: string;
    platform?: string;
  }) => ipcRenderer.invoke("emojipedia:download", payload),
  syncEmojipediaToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("emojipedia:sync", { imageUrl, metadata }),
  // 新闻数据平台 API 导出
  searchHN: (payload: { type?: string; options?: any }) =>
    ipcRenderer.invoke("hackernews:search", payload),
  getHNStatus: () => ipcRenderer.invoke("hackernews:status"),
  searchArxiv: (payload: { query: string; options?: any }) =>
    ipcRenderer.invoke("arxiv:search", payload),
  getArxivStatus: () => ipcRenderer.invoke("arxiv:status"),
  searchGithub: (payload: { query: string; options?: any }) =>
    ipcRenderer.invoke("github:search", payload),
  getGithubStatus: () => ipcRenderer.invoke("github:status"),
  searchGdelt: (payload: { query: string; options?: any }) =>
    ipcRenderer.invoke("gdelt:search", payload),
  getGdeltStatus: () => ipcRenderer.invoke("gdelt:status"),
  searchGoogleNews: (payload: { query: string; options?: any }) =>
    ipcRenderer.invoke("googlenews:search", payload),
  getGoogleNewsStatus: () => ipcRenderer.invoke("googlenews:status"),
  searchReddit: (payload: { query: string; options?: any }) =>
    ipcRenderer.invoke("reddit:search", payload),
  getRedditStatus: () => ipcRenderer.invoke("reddit:status"),
  searchPH: (payload: { accessToken: string; options?: any }) =>
    ipcRenderer.invoke("producthunt:search", payload),
  getPHStatus: () => ipcRenderer.invoke("producthunt:status"),
  searchGuardian: (payload: { apiKey: string; options?: any }) =>
    ipcRenderer.invoke("theguardian:search", payload),
  getGuardianStatus: () => ipcRenderer.invoke("theguardian:status"),
  fetchBBC: (payload: { category?: string }) =>
    ipcRenderer.invoke("bbcnews:search", payload),
  getBBCStatus: () => ipcRenderer.invoke("bbcnews:status"),
  fetchNPR: (payload: { category?: string }) =>
    ipcRenderer.invoke("npr:search", payload),
  getNPRStatus: () => ipcRenderer.invoke("npr:status"),
  fetchTC: (payload: { category?: string }) =>
    ipcRenderer.invoke("techcrunch:search", payload),
  getTCStatus: () => ipcRenderer.invoke("techcrunch:status"),
  fetchVerge: (payload: { category?: string }) =>
    ipcRenderer.invoke("theverge:search", payload),
  getVergeStatus: () => ipcRenderer.invoke("theverge:status"),
  fetchArs: (payload: { category?: string }) =>
    ipcRenderer.invoke("arstechnica:search", payload),
  getArsStatus: () => ipcRenderer.invoke("arstechnica:status"),
  fetchMIT: (payload: { category?: string }) =>
    ipcRenderer.invoke("mittechreview:search", payload),
  getMITStatus: () => ipcRenderer.invoke("mittechreview:status"),
  fetchReuters: (payload: { category?: string }) =>
    ipcRenderer.invoke("reuters:search", payload),
  getReutersStatus: () => ipcRenderer.invoke("reuters:status"),
  fetchChinaDaily: (payload: { category?: string }) =>
    ipcRenderer.invoke("chinadaily:search", payload),
  getChinaDailyStatus: () => ipcRenderer.invoke("chinadaily:status"),
  fetchGovCN: (payload: { category?: string }) =>
    ipcRenderer.invoke("govcn:search", payload),
  getGovCNStatus: () => ipcRenderer.invoke("govcn:status"),
  fetchXH: (payload: { category?: string }) =>
    ipcRenderer.invoke("xinhuanet:search", payload),
  getXHStatus: () => ipcRenderer.invoke("xinhuanet:status"),
  fetchThePaper: (payload: { category?: string; query?: string }) =>
    ipcRenderer.invoke("thepaper:search", payload),
  getThePaperStatus: () => ipcRenderer.invoke("thepaper:status"),
  search36Kr: (payload: { category?: string; query?: string; options?: any }) =>
    ipcRenderer.invoke("36kr:search", payload),
  get36KrStatus: () => ipcRenderer.invoke("36kr:status"),
  searchHuxiu: (payload: {
    category?: string;
    query?: string;
    options?: any;
  }) => ipcRenderer.invoke("huxiu:search", payload),
  getHuxiuStatus: () => ipcRenderer.invoke("huxiu:status"),
  fetchIGN: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("ign:search", payload),
  getIGNStatus: () => ipcRenderer.invoke("ign:status"),
  fetchPolygon: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("polygon:search", payload),
  getPolygonStatus: () => ipcRenderer.invoke("polygon:status"),
  fetchDoubanMovie: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("douban_movie:search", payload),
  getDoubanMovieStatus: () => ipcRenderer.invoke("douban_movie:status"),
  fetchDoubanBook: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("douban_book:search", payload),
  getDoubanBookStatus: () => ipcRenderer.invoke("douban_book:status"),
  fetchDoubanGallery: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("douban_gallery:search", payload),
  getDoubanGalleryStatus: () => ipcRenderer.invoke("douban_gallery:status"),
  fetchZhibo8: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("zhibo8:search", payload),
  getZhibo8Status: () => ipcRenderer.invoke("zhibo8:status"),
  fetchHuPu: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("hupu:search", payload),
  getHuPuStatus: () => ipcRenderer.invoke("hupu:status"),
  fetchBBCSport: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("bbc_sport:search", payload),
  getBBCSportStatus: () => ipcRenderer.invoke("bbc_sport:status"),
  fetchFlashScore: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("flashscore:search", payload),
  getFlashScoreStatus: () => ipcRenderer.invoke("flashscore:status"),
  fetchLagou: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("lagou:search", payload),
  getLagouStatus: () => ipcRenderer.invoke("lagou:status"),
  fetchZhipin: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("zhipin:search", payload),
  getZhipinStatus: () => ipcRenderer.invoke("zhipin:status"),
  fetch51Job: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("51job:search", payload),
  get51JobStatus: () => ipcRenderer.invoke("51job:status"),
  fetchLinkedInJobs: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("linkedin_jobs:search", payload),
  getLinkedInJobsStatus: () => ipcRenderer.invoke("linkedin_jobs:status"),
  fetchStatsGov: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("stats_gov:search", payload),
  getStatsGovStatus: () => ipcRenderer.invoke("stats_gov:status"),
  fetchSSE: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("sse:search", payload),
  getSSEStatus: () => ipcRenderer.invoke("sse:status"),
  fetchChinaMoney: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("chinamoney:search", payload),
  getChinaMoneyStatus: () => ipcRenderer.invoke("chinamoney:status"),
  fetchWorldometers: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("worldometers:search", payload),
  getWorldometersStatus: () => ipcRenderer.invoke("worldometers:status"),
  fetchOurWorldInData: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("ourworldindata:search", payload),
  getOurWorldInDataStatus: () => ipcRenderer.invoke("ourworldindata:status"),
  fetchMedRxiv: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("medrxiv:search", payload),
  getMedRxivStatus: () => ipcRenderer.invoke("medrxiv:status"),
  // 第二批新闻服务 API 导出
  fetchScienceDaily: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("sciencedaily:search", payload),
  getScienceDailyStatus: () => ipcRenderer.invoke("sciencedaily:status"),
  fetchPhysorg: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("physorg:search", payload),
  getPhysorgStatus: () => ipcRenderer.invoke("physorg:status"),
  fetchQuanta: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("quantamagazine:search", payload),
  getQuantaStatus: () => ipcRenderer.invoke("quantamagazine:status"),
  fetchSpacecom: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("spacecom:search", payload),
  getSpacecomStatus: () => ipcRenderer.invoke("spacecom:status"),
  fetchNature: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("nature:search", payload),
  getNatureStatus: () => ipcRenderer.invoke("nature:status"),
  fetchScienceAaas: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("scienceaaas:search", payload),
  getScienceAaasStatus: () => ipcRenderer.invoke("scienceaaas:status"),
  fetchJiqizhixin: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("jiqizhixin:search", payload),
  getJiqizhixinStatus: () => ipcRenderer.invoke("jiqizhixin:status"),
  fetchSspai: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("sspai:search", payload),
  getSspaiStatus: () => ipcRenderer.invoke("sspai:status"),
  fetchVariety: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("variety:search", payload),
  getVarietyStatus: () => ipcRenderer.invoke("variety:status"),
  fetchHollywoodReporter: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("hollywood_reporter:search", payload),
  getHollywoodReporterStatus: () => ipcRenderer.invoke("hollywood_reporter:status"),
  fetchDeadline: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("deadline:search", payload),
  getDeadlineStatus: () => ipcRenderer.invoke("deadline:status"),
  fetchBillboard: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("billboard:search", payload),
  getBillboardStatus: () => ipcRenderer.invoke("billboard:status"),
  fetchTmz: (payload: { category?: string; options?: any }) =>
    ipcRenderer.invoke("tmz:search", payload),
  getTmzStatus: () => ipcRenderer.invoke("tmz:status"),
  // 数据工具 API 导出
  searchOpenmeteo: (payload: { latitude?: number; longitude?: number }) =>
    ipcRenderer.invoke("openmeteo:search", payload),
  getOpenmeteoStatus: () => ipcRenderer.invoke("openmeteo:status"),
  searchWttr: (payload: { city?: string }) =>
    ipcRenderer.invoke("wttr:search", payload),
  getWttrStatus: () => ipcRenderer.invoke("wttr:status"),
  searchCoingecko: (payload: { ids?: string; vs_currencies?: string }) =>
    ipcRenderer.invoke("coingecko:search", payload),
  getCoingeckoStatus: () => ipcRenderer.invoke("coingecko:status"),
  searchFrankfurter: (payload: { from?: string; to?: string }) =>
    ipcRenderer.invoke("frankfurter:search", payload),
  getFrankfurterStatus: () => ipcRenderer.invoke("frankfurter:status"),
  searchDictionary: (payload: { word?: string }) =>
    ipcRenderer.invoke("dictionary:search", payload),
  getDictionaryStatus: () => ipcRenderer.invoke("dictionary:status"),
  searchJoke: () => ipcRenderer.invoke("joke:search"),
  getJokeStatus: () => ipcRenderer.invoke("joke:status"),
  searchIpify: () => ipcRenderer.invoke("ipify:search"),
  getIpifyStatus: () => ipcRenderer.invoke("ipify:status"),
  searchSunrisesunset: (payload: { lat?: number; lng?: number }) =>
    ipcRenderer.invoke("sunrisesunset:search", payload),
  getSunrisesunsetStatus: () => ipcRenderer.invoke("sunrisesunset:status"),
  searchTimeapi: (payload: { timezone?: string }) =>
    ipcRenderer.invoke("timeapi:search", payload),
  getTimeapiStatus: () => ipcRenderer.invoke("timeapi:status"),
  searchZippopotam: (payload: { countryCode?: string; zipCode?: string }) =>
    ipcRenderer.invoke("zippopotam:search", payload),
  getZippopotamStatus: () => ipcRenderer.invoke("zippopotam:status"),
  searchCountryis: (payload: { ip?: string }) =>
    ipcRenderer.invoke("countryis:search", payload),
  getCountryisStatus: () => ipcRenderer.invoke("countryis:status"),
  searchErapi: (payload: { base?: string }) =>
    ipcRenderer.invoke("erapi:search", payload),
  getErapiStatus: () => ipcRenderer.invoke("erapi:status"),
  searchFawazahmed: (payload: { base?: string }) =>
    ipcRenderer.invoke("fawazahmed:search", payload),
  getFawazahmedStatus: () => ipcRenderer.invoke("fawazahmed:status"),
  searchColorapi: (payload: { hex?: string }) =>
    ipcRenderer.invoke("colorapi:search", payload),
  getColorapiStatus: () => ipcRenderer.invoke("colorapi:status"),
  // 数据工具 API 导出 (新增 7 个)
  searchWeatherCn: (payload: { cityCode?: string }) =>
    ipcRenderer.invoke("weather_cn:search", payload),
  getWeatherCnStatus: () => ipcRenderer.invoke("weather_cn:status"),
  searchWeatherCom: (payload: { loc?: string }) =>
    ipcRenderer.invoke("weather_com:search", payload),
  getWeatherComStatus: () => ipcRenderer.invoke("weather_com:status"),
  searchYahooFinance: (payload: { symbol?: string; range?: string; interval?: string }) =>
    ipcRenderer.invoke("yahoo_finance:search", payload),
  getYahooFinanceStatus: () => ipcRenderer.invoke("yahoo_finance:status"),
  searchSinaFinance: (payload: { codes?: string }) =>
    ipcRenderer.invoke("sina_finance:search", payload),
  getSinaFinanceStatus: () => ipcRenderer.invoke("sina_finance:status"),
  searchEastmoney: (payload: { secid?: string }) =>
    ipcRenderer.invoke("eastmoney:search", payload),
  getEastmoneyStatus: () => ipcRenderer.invoke("eastmoney:status"),
  searchClsTelegraph: () => ipcRenderer.invoke("cls_telegraph:search"),
  getClsTelegraphStatus: () => ipcRenderer.invoke("cls_telegraph:status"),
  searchCoinmarketcap: (payload: { limit?: number }) =>
    ipcRenderer.invoke("coinmarketcap:search", payload),
  getCoinmarketcapStatus: () => ipcRenderer.invoke("coinmarketcap:status"),
  // 热搜采集 API 导出
  hotsearchStatus: () => ipcRenderer.invoke("hotsearch:status"),
  hotsearchSearch: (payload: { key?: string; platform?: string; executionMode?: string; maxCount?: number }) =>
    ipcRenderer.invoke("hotsearch:search", payload),
  // nounproject API 导出
  searchNounProject: (payload: {
    query: string;
    limit?: number;
    page?: number;
    mediaType?: "photos" | "icons";
    color?: string;
  }) => ipcRenderer.invoke("nounproject:search", payload),
  getNounProjectStatus: () => ipcRenderer.invoke("nounproject:status"),
  downloadNounProjectAsset: (payload: {
    imageUrl: string;
    filename?: string;
    format?: "svg" | "png" | "jpg";
  }) => ipcRenderer.invoke("nounproject:download", payload),
  syncNounProjectToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("nounproject:sync", { imageUrl, metadata }),
  // Iconify API 导出
  searchIconify: (payload: {
    query: string;
    limit?: number;
    page?: number;
    prefix?: string;
    color?: string;
  }) => ipcRenderer.invoke("iconify:search", payload),
  getIconifyStatus: () => ipcRenderer.invoke("iconify:status"),
  downloadIconifyIcon: (payload: {
    imageUrl: string;
    filename?: string;
    color?: string;
  }) => ipcRenderer.invoke("iconify:download", payload),
  syncIconifyToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("iconify:sync", { imageUrl, metadata }),
  // SVGRepo API 导出
  searchSvgrepo: (payload: {
    query: string;
    limit?: number;
    page?: number;
    style?: string;
  }) => ipcRenderer.invoke("svgrepo:search", payload),
  getSvgrepoStatus: () => ipcRenderer.invoke("svgrepo:status"),
  downloadSvgrepoImage: (payload: { imageUrl: string; filename?: string }) =>
    ipcRenderer.invoke("svgrepo:download", payload),
  syncSvgrepoToMaterialLibrary: (
    imageUrl: string,
    metadata?: Record<string, any>,
  ) => ipcRenderer.invoke("svgrepo:sync", { imageUrl, metadata }),
  processImageWithLimits: (payload: {
    sourcePath: string;
    outputPath?: string;
    workspaceDir?: string;
    maxWidth?: number;
    maxHeight?: number;
    maxBytes?: number;
    format?: "jpeg" | "png" | "webp";
    quality?: number;
    minQuality?: number;
    fit?: "inside" | "cover" | "contain" | "fill";
    position?: string;
    background?: string;
    cacheKey?: string;
    cacheFolder?: string;
  }) => ipcRenderer.invoke("process-image-with-limits", payload),
  processImageForPreview: (payload: {
    sourcePath: string;
    outputPath?: string;
    workspaceDir?: string;
    maxWidth?: number;
    maxHeight?: number;
    maxBytes?: number;
    format?: "jpeg" | "png" | "webp";
    quality?: number;
    minQuality?: number;
    fit?: "inside" | "cover" | "contain" | "fill";
    position?: string;
    background?: string;
    cacheKey?: string;
    cacheFolder?: string;
  }) => ipcRenderer.invoke("process-image-for-preview", payload),
  processImagesWithLimits: (payload: {
    files: Array<{
      sourcePath: string;
      outputPath?: string;
      workspaceDir?: string;
      maxWidth?: number;
      maxHeight?: number;
      maxBytes?: number;
      format?: "jpeg" | "png" | "webp";
      quality?: number;
      minQuality?: number;
      fit?: "inside" | "cover" | "contain" | "fill";
      position?: string;
      background?: string;
      cacheKey?: string;
      cacheFolder?: string;
    }>;
  }) => ipcRenderer.invoke("process-images-with-limits", payload),
  // 客户端 Agent 相关方法
  agent: {
    sendMessage: (payload: {
      runId: string;
      sessionId: string;
      messages: any[];
      config?: any;
    }) => ipcRenderer.send("agent:send-message", payload),
    stop: (payload?: { runId?: string }) =>
      ipcRenderer.invoke("agent:stop", payload),
    getRuntimeStatus: () => ipcRenderer.invoke("agent:runtime-status"),
    onSessionsUpdated: (callback: (data: { sessionId?: string }) => void) => {
      const listener = (_event: any, data: any) => callback(data || {});
      ipcRenderer.on("agent:sessions-updated", listener);
      return () =>
        ipcRenderer.removeListener("agent:sessions-updated", listener);
    },
    resolveToolApproval: (payload: { callId: string; approved: boolean }) =>
      ipcRenderer.invoke("agent:resolve-tool-approval", payload),
    getConfig: () => ipcRenderer.invoke("agent:get-config"),
    saveConfig: (config: any) =>
      ipcRenderer.invoke("agent:save-config", config),
    syncCloudConfig: (payload: { serverBase: string; token: string }) =>
      ipcRenderer.invoke("agent:sync-cloud-config", payload),
    clearEndpoint: () => ipcRenderer.invoke("agent:clear-endpoint"),
    onReasoning: (callback: (data: { delta: string }) => void) => {
      const listener = (_event: any, data: any) => callback(data);
      ipcRenderer.on("agent:stream:reasoning", listener);
      return () =>
        ipcRenderer.removeListener("agent:stream:reasoning", listener);
    },
    onContent: (callback: (data: { delta: string }) => void) => {
      const listener = (_event: any, data: any) => callback(data);
      ipcRenderer.on("agent:stream:content", listener);
      return () => ipcRenderer.removeListener("agent:stream:content", listener);
    },
    onToolApproval: (callback: (data: any) => void) => {
      const listener = (_event: any, data: any) => callback(data);
      ipcRenderer.on("agent:stream:tool_approval", listener);
      return () =>
        ipcRenderer.removeListener("agent:stream:tool_approval", listener);
    },
    onToolStart: (callback: (data: any) => void) => {
      const listener = (_event: any, data: any) => callback(data);
      ipcRenderer.on("agent:stream:tool_start", listener);
      return () =>
        ipcRenderer.removeListener("agent:stream:tool_start", listener);
    },
    onToolEnd: (callback: (data: any) => void) => {
      const listener = (_event: any, data: any) => callback(data);
      ipcRenderer.on("agent:stream:tool_end", listener);
      return () =>
        ipcRenderer.removeListener("agent:stream:tool_end", listener);
    },
    onComplete: (
      callback: (data: { fullText: string; fullReasoning: string }) => void,
    ) => {
      const listener = (_event: any, data: any) => callback(data);
      ipcRenderer.on("agent:stream:complete", listener);
      return () =>
        ipcRenderer.removeListener("agent:stream:complete", listener);
    },
    onError: (callback: (data: { error: string }) => void) => {
      const listener = (_event: any, data: any) => callback(data);
      ipcRenderer.on("agent:stream:error", listener);
      return () => ipcRenderer.removeListener("agent:stream:error", listener);
    },
    removeAllListeners: () => {
      ipcRenderer.removeAllListeners("agent:stream:reasoning");
      ipcRenderer.removeAllListeners("agent:stream:content");
      ipcRenderer.removeAllListeners("agent:stream:tool_approval");
      ipcRenderer.removeAllListeners("agent:stream:tool_start");
      ipcRenderer.removeAllListeners("agent:stream:tool_end");
      ipcRenderer.removeAllListeners("agent:stream:complete");
      ipcRenderer.removeAllListeners("agent:stream:error");
    },
  },
  executeCapability: (namespace: string, name: string, args?: any) =>
    ipcRenderer.invoke("capability:execute", { namespace, name, args }),
  // 自动更新
  onUpdateStatus: (callback: (status: any) => void) => {
    const listener = (_event: any, status: any) => callback(status);
    ipcRenderer.on("app:update-status", listener);
    return () => ipcRenderer.removeListener("app:update-status", listener);
  },
  updateDownload: () => ipcRenderer.invoke("app:update-download"),
  updateInstall: () => ipcRenderer.invoke("app:update-install"),
  checkForUpdates: () => ipcRenderer.invoke("app:check-for-updates"),
  getUpdateStatus: () => ipcRenderer.invoke("app:update-status"),
};

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld("electron", electronAPI);
    contextBridge.exposeInMainWorld("api", api);
  } catch (error) {
    console.error(error);
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI;
  // @ts-ignore (define in dts)
  window.api = api;
}
