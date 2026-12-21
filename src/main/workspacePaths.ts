import fs from "fs";
import os from "os";
import path from "path";

type WorkspaceDirProvider = () => string;

let workspaceDirProvider: WorkspaceDirProvider | null = null;

/**
 * 由主进程初始化时注入（读取 electron-store 中的 workspaceDirectory）
 */
export function setWorkspaceDirectoryProvider(provider: WorkspaceDirProvider): void {
  workspaceDirProvider = provider;
}

/**
 * 获取默认工作目录路径
 * Windows: C:\yisheworkspace
 * macOS/Linux: ~/yisheworkspace
 */
export function getDefaultWorkspaceDirectory(): string {
  if (process.platform === "win32") {
    return "C:\\yisheworkspace";
  }
  return path.join(os.homedir(), "yisheworkspace");
}

/**
 * 获取当前有效工作目录（优先 electron-store，其次环境变量，最后平台默认）
 */
export function getWorkspaceDirectory(): string {
  try {
    const provided = workspaceDirProvider ? String(workspaceDirProvider() || "").trim() : "";
    if (provided) {
      return path.resolve(provided);
    }
  } catch {
    // ignore provider error
  }
  const envDir = String(process.env.YISHE_WORKSPACE_DIR || "").trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.resolve(getDefaultWorkspaceDirectory());
}

/**
 * 统一解析工作目录下的临时子目录：<workspaceDir>/tmp/<moduleName>
 * 若工作目录不可写则自动降级到系统 os.tmpdir()/<fallbackSubdir>
 */
export function resolveWorkspaceTmpDir(
  moduleName: string,
  fallbackSubdir?: string,
): string {
  const safeModule = String(moduleName || "misc")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "misc";

  try {
    const workspaceDir = getWorkspaceDirectory();
    if (workspaceDir) {
      const targetDir = path.join(workspaceDir, "tmp", safeModule);
      fs.mkdirSync(targetDir, { recursive: true });
      return targetDir;
    }
  } catch {
    // fallback to os.tmpdir()
  }

  const fallbackDir = path.join(
    os.tmpdir(),
    fallbackSubdir || `yishe_${safeModule}`,
  );
  try {
    fs.mkdirSync(fallbackDir, { recursive: true });
  } catch {
    // ignore
  }
  return fallbackDir;
}
