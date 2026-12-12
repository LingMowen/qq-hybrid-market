// 生成索引、校验、扫描、打包共用的小工具。
//
// 这里刻意不引入任何第三方依赖：市场仓库会被别人 fork 后在自己的 CI 里跑，
// 多一个依赖就多一处装不上的可能。
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根（scripts/ 的上一级）。 */
export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 插件根目录。 */
export const PLUGINS_DIR = join(ROOT, 'plugins');

/** 递归列文件，返回相对插件目录的 POSIX 路径数组（已排序）。 */
export function listFiles(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    // .git 里全是对象库，node_modules 是依赖，都不算插件内容
    if (name === '.git' || name === 'node_modules' || name === '.DS_Store') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...listFiles(full, base));
    else if (st.isFile()) out.push(relative(base, full).split(sep).join('/'));
  }
  return out.sort();
}

/**
 * 目录内容指纹。
 *
 * 为什么不用 zip 的 hash 当指纹：zip 会带时间戳，同一份代码打两次得到的 hash 不同，
 * 无法用来判断「代码有没有被改」。这里改成「按路径排序后逐文件喂进 sha256」，
 * 同样的内容永远得到同样的值，改一个字节就变。
 */
export function dirFingerprint(dir) {
  const h = createHash('sha256');
  for (const rel of listFiles(dir)) {
    const buf = readFileSync(join(dir, rel));
    h.update(rel);
    h.update('\0');
    h.update(String(buf.length));
    h.update('\0');
    h.update(buf);
  }
  return h.digest('hex');
}

/** 目录总字节数。 */
export function dirBytes(dir) {
  let n = 0;
  for (const rel of listFiles(dir)) n += statSync(join(dir, rel)).size;
  return n;
}

/** 读 JSON；文件不存在返回 undefined，语法错直接抛（带路径，好定位）。 */
export function readJson(path) {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf8');
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${relative(ROOT, path)} 不是合法 JSON：${e.message}`);
  }
}

/**
 * 扫出 plugins/<author>/<id>/ 形态的所有插件目录。
 *
 * 两级目录是刻意的：别人投稿时用他自己的 GitHub 用户名当第一级，
 * 两个人各写一个叫 weather 的插件也不会撞在一起。
 */
export function findPlugins() {
  if (!existsSync(PLUGINS_DIR)) return [];
  const out = [];
  for (const author of readdirSync(PLUGINS_DIR).sort()) {
    const authorDir = join(PLUGINS_DIR, author);
    if (!statSync(authorDir).isDirectory()) continue;
    for (const id of readdirSync(authorDir).sort()) {
      const dir = join(authorDir, id);
      if (!statSync(dir).isDirectory()) continue;
      out.push({
        author,
        id,
        dir,
        relPath: `plugins/${author}/${id}`,
        plugin: readJson(join(dir, 'plugin.json')),
        market: readJson(join(dir, 'market.json')),
      });
    }
  }
  return out;
}

/** 取 description 的第一句，给列表卡片用。 */
export function firstSentence(text, max = 60) {
  if (!text) return '';
  const s = String(text).replace(/\s+/g, ' ').trim();
  const cut = s.split(/(?<=[。！？；!?;])/)[0] ?? s;
  const v = cut.length > max ? `${cut.slice(0, max)}…` : cut;
  return v;
}

export function die(message) {
  console.error(`✗ ${message}`);
  process.exitCode = 1;
}
