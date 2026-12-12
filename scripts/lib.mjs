/**
 * 市场脚本的公共工具。
 *
 * 市场只放索引，所以这里**没有**任何「读插件目录」「算目录指纹」的能力——
 * 那些函数和 plugins/ 一起删掉了。留着它们只会让人以为市场还托管代码。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const INDEX_FILE = join(ROOT, 'index.json');

/** 清单格式。v1 是「代码托管在市场仓库」的旧格式，已废弃。 */
export const MARKET_FORMAT = 'qqh-market-v2';

/**
 * 市场仓库自己的名字特征。
 * 索引条目里出现它们，说明这条 repo 指向了市场本身——那是自指，
 * 客户端装下来只会拿到一份清单，永远找不到插件代码。
 */
export const SELF_REPO_HINTS = ['qq-hybrid-market'];

export function readJson(file, fallback) {
  if (!existsSync(file)) {
    if (fallback !== undefined) return fallback;
    throw new Error(`文件不存在：${file}`);
  }
  const text = readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`JSON 解析失败：${file} —— ${e && e.message ? e.message : String(e)}`);
  }
}

/** 统一序列化格式：两空格缩进、键序保持传入顺序、结尾一个换行。 */
export function serialize(data) {
  return `${JSON.stringify(data, null, 2)}\n`;
}

export function writeText(file, text) {
  writeFileSync(file, text, 'utf8');
}

/** 本地日期（YYYY-MM-DD）。用本地时区，因为「今天」对维护者来说是本地概念。 */
export function today() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function die(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

export function ok(message) {
  console.log(`✓ ${message}`);
}
