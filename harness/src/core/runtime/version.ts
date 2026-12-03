// Product version resolution from the repository root package.json.
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 由运行 entry 反推 repository root：`harness/dist/main.js` 上溯两级。
 */
export function packageRootFromMain(metaUrl: string): string {
  const here = fileURLToPath(metaUrl);
  return path.resolve(path.dirname(here), '..', '..');
}

/**
 * 解析产品版本：读取 `<pkgRoot>/package.json` 的 version，失败时回退 `'0.0.0'`。
 * 永不抛 —— 版本查询不得让 daemon 启动硬失败。
 */
export function resolveProductVersion(pkgRoot: string): string {
  try {
    const pj = JSON.parse(
      readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'),
    ) as { version?: unknown };
    if (typeof pj.version === 'string' && pj.version.length > 0) return pj.version;
  } catch {
    /* package.json 不可读 / 畸形 */
  }
  return '0.0.0';
}
