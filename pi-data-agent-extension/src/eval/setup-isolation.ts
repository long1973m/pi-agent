/**
 * v0.21 P0-7 — 测试隔离 setup
 *
 * 每个测试文件运行前切到一个独立临时 cwd，并把 HOME 指向临时目录：
 * - `loadConfig()` 默认路径（.pi-data-agent、~/.config/pi-data-agent）不再写进仓库
 * - 会话报告 / 字典 / 调度任务 / provenance 等落盘全部进沙箱
 * - 测试文件顶层 `process.cwd()` 取到的是沙箱（setupFiles 在测试模块求值前执行）
 *
 * 显式传 `cwd`/路径的测试不受影响。
 */

import { afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const originalCwd = process.cwd();
const originalHome = process.env.HOME;
const originalExtensionDir = process.env.PI_DATA_AGENT_EXTENSION_DIR;
const sandbox = mkdtempSync(join(tmpdir(), "pda-vitest-"));
const sandboxHome = join(sandbox, "home");
const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

mkdirSync(sandboxHome, { recursive: true });
// DuckDB 扩展缓存放在 ~/.duckdb；换 HOME 会让 INSTALL mysql 重新走网络。
// 把真实 HOME 下的缓存目录 symlink 进沙箱，保持测试离线且不写用户目录。
if (originalHome) {
  for (const cacheDir of [".duckdb", ".cache"]) {
    const source = join(originalHome, cacheDir);
    if (!existsSync(source)) continue;
    try {
      symlinkSync(source, join(sandboxHome, cacheDir));
    } catch {
      // 缓存链接失败只影响速度，不影响隔离
    }
  }
}
mkdirSync(join(sandbox, ".pi-data-agent"), { recursive: true });
// 引擎会把 home_directory 指到 projectConfigDir；DuckDB 在该目录下找 .duckdb/extensions。
// 链接真实缓存，避免每个测试文件重新 INSTALL sqlite/mysql（离线测试不应依赖网络）。
if (originalHome && existsSync(join(originalHome, ".duckdb"))) {
  try {
    symlinkSync(join(originalHome, ".duckdb"), join(sandbox, ".pi-data-agent", ".duckdb"));
  } catch {
    // 链接失败只影响速度
  }
}
// v0.28 任务 3：引擎现在优先用 PI_DATA_AGENT_EXTENSION_DIR 作为扩展缓存目录。
// 测试里显式指到沙箱 HOME 下那份真实缓存（上面已把 ~/.duckdb 链进沙箱），
// 否则每个测试文件都会在沙箱 ~/.pi-data-agent/extensions 里重新下载。
// 没有真实缓存时也显式设置：宁可让测试走一次网络，也不要写进用户真实 HOME。
{
  const cachedExtensions = join(sandboxHome, ".duckdb", "extensions");
  const targetDir = existsSync(cachedExtensions)
    ? cachedExtensions
    : join(sandbox, ".pi-data-agent", "extensions");
  mkdirSync(targetDir, { recursive: true });
  process.env.PI_DATA_AGENT_EXTENSION_DIR = targetDir;
}
// 大多数脚本式测试从 src/eval/fixtures 读样例数据；把该目录显式加入白名单，
// 既不放开整个仓库，也不再依赖「测试恰好从仓库根目录启动」。
writeFileSync(
  join(sandbox, ".pi-data-agent", "config.json"),
  JSON.stringify({ allowedPaths: [sandbox, fixturesDir] }, null, 2),
  "utf-8",
);
process.chdir(sandbox);
process.env.HOME = sandboxHome;

afterAll(() => {
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalExtensionDir === undefined) delete process.env.PI_DATA_AGENT_EXTENSION_DIR;
  else process.env.PI_DATA_AGENT_EXTENSION_DIR = originalExtensionDir;
  rmSync(sandbox, { recursive: true, force: true });
});
