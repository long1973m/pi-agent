#!/usr/bin/env node
/**
 * pida 启动外壳（v0.29.1）
 *
 * 为什么要有这一层：
 * v0.29 起 `@earendil-works/pi-coding-agent` 改成 optional peer，npm 不再自动
 * 安装它——目的是让 `npm i -g pi-data-agent-extension` 不再拖出第二个 `pi`
 * 覆盖用户已有的那份。
 *
 * 代价是：如果有人仍然用 npm 安装本包，SDK 就不在，pida.js 会在模块解析阶段
 * 抛裸的 ERR_MODULE_NOT_FOUND（因为 pida.js 及其依赖全是静态 import）。
 * 这里先用动态 import 探一次，把错误翻译成人话再退出。
 *
 * 注意：本文件**不能**静态 import 任何本项目模块，否则又会把 SDK 拉进
 * 模块图，护栏就失效了。
 */

const RUNTIME_PACKAGE = "@earendil-works/pi-coding-agent";

try {
  await import(RUNTIME_PACKAGE);
} catch {
  process.stderr.write(
    [
      "",
      "pida 需要 Pi 运行时，但当前环境里找不到它。",
      "",
      `  缺失：${RUNTIME_PACKAGE}`,
      "",
      "pida 不能用 npm 全局安装来获取——那样会装出第二个 pi，覆盖你已有的。",
      "正确做法是把本扩展装进 Pi：",
      "",
      "  pi install npm:pi-data-agent-extension",
      "  # 或本地目录：pi install /path/to/pi-data-agent-extension",
      "",
      "装完再给 ~/.local/bin/pida 加一个包装脚本，具体见 README「面板直启」。",
      "",
    ].join("\n"),
  );
  process.exit(1);
}

await import("./pida.js");
