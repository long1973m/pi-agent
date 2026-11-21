/**
 * `pida` 命令行参数解析
 */

/** 解析后的启动参数 */
export interface PidaOptions {
  /** 面板优先端口（默认交给 lifecycle：3456 起占用递增） */
  port?: number;
  /** 是否自动打开浏览器（默认 true） */
  open: boolean;
  /** 复用已有会话：会话文件路径或会话 ID */
  session?: string;
  /** 项目目录（默认 process.cwd()） */
  cwd?: string;
  /** 模型匹配串（provider/id/name 的子串） */
  model?: string;
  /** 打印用法 */
  help: boolean;
}

export const USAGE = `用法: pida [选项]

面板直启入口：不进入 TUI，直接打开本地数据面板。

选项:
  --port <n>        面板端口（默认 3456，被占用时依次尝试后续端口，最多 10 个）
  --open            启动后自动打开浏览器（默认）
  --no-open         不打开浏览器
  --session <id>    复用已有会话（会话文件路径或会话 ID）
  --cwd <path>      项目目录（默认当前目录）
  --model <pattern> 覆盖模型（按 provider/id/name 子串匹配）
  --help, -h        显示本帮助
`;

/** 解析 argv（不含 node 与脚本路径） */
export function parseArgs(argv: string[]): PidaOptions {
  const options: PidaOptions = { open: true, help: false };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);

    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new Error(`${flag} 缺少参数值`);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case "--port": {
        const text = value();
        const port = Number(text);
        // 下界收到 1024：1024 以下端口在非 root 下必然 EACCES，
        // 若放行只会把权限问题伪装成「端口被占用」，报错必须说真话。
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          throw new Error(
            `--port 需要 1024~65535 的整数（1024 以下端口需要管理员权限），收到: ${text}`
          );
        }
        options.port = port;
        break;
      }
      case "--open":
        options.open = true;
        break;
      case "--no-open":
        options.open = false;
        break;
      case "--session":
        options.session = value();
        break;
      case "--cwd":
        options.cwd = value();
        break;
      case "--model":
        options.model = value();
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`未知参数: ${raw}`);
    }
  }

  return options;
}
