/**
 * 校验 index.json 本身——它个清单，不是插件代码。
 *
 * 这里能查的只有「索引这一侧」的事实：字段齐不齐、格式对不对、
 * id 有没有重复、repo 是不是指向了市场自己。
 * 插件真正的代码质量、危险调用、能不能跑，市场这一侧**查不了也不该假装查**，
 * 那是审阅的人要自己看的事（见 docs/review-guide.md）。
 */
import { existsSync } from 'node:fs';
import { INDEX_FILE, MARKET_FORMAT, SELF_REPO_HINTS, readJson, die, ok } from './lib.mjs';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const MIN_FRAMEWORK_RE = /^\d+\.\d+\.\d+$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,80}$/;
const PATH_RE = /^[A-Za-z0-9._/-]+$/;
const ENTRY_RE = /^[A-Za-z0-9._-]+$/;
const TAG_RE = /^.{1,12}$/;

/** 允许出现在条目里的键。多出来的键一律报错，防止悄悄塞进没人看的字段。 */
const ALLOWED_KEYS = new Set([
  'id', 'title', 'author', 'version', 'summary', 'description', 'tags',
  'minFramework', 'repo', 'ref', 'path', 'entry', 'license', 'homepage', 'verified',
]);

export function validateIndex(index) {
  const problems = [];

  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    return ['index.json 顶层必须是一个对象'];
  }
  if (index.format !== MARKET_FORMAT) {
    problems.push(`format 必须是 "${MARKET_FORMAT}"（现在是 ${JSON.stringify(index.format)}）；v1 的「代码托管在市场仓库」格式已废弃`);
  }
  if (typeof index.store !== 'string' || !index.store.trim()) {
    problems.push('store 必须是非空字符串');
  } else if (index.store.length > 60) {
    problems.push(`store 太长（${index.store.length} > 60）`);
  }
  if (index.notice !== undefined) {
    if (typeof index.notice !== 'string') problems.push('notice 必须是字符串');
    else if (index.notice.length > 600) problems.push(`notice 太长（${index.notice.length} > 600）`);
  }
  if (index.updated !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(index.updated))) {
    problems.push('updated 必须是 YYYY-MM-DD');
  }
  if (!Array.isArray(index.plugins)) {
    problems.push('plugins 必须是数组');
    return problems;
  }

  const seen = new Map();
  index.plugins.forEach((p, i) => {
    const at = `plugins[${i}]${p && p.id ? ` (${p.id})` : ''}`;

    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      problems.push(`${at} 必须是对象`);
      return;
    }

    for (const key of Object.keys(p)) {
      if (!ALLOWED_KEYS.has(key)) problems.push(`${at} 有未知字段 ${key}`);
    }

    for (const key of ['id', 'title', 'author', 'version', 'summary', 'repo']) {
      if (typeof p[key] !== 'string' || !p[key].trim()) problems.push(`${at} 缺必填字段 ${key}`);
    }

    if (typeof p.id === 'string') {
      if (!ID_RE.test(p.id)) {
        problems.push(`${at} id 不合法（小写字母数字与连字符，2-40 位，首尾不能是连字符）`);
      } else if (seen.has(p.id)) {
        problems.push(`${at} id 与 plugins[${seen.get(p.id)}] 重复`);
      } else {
        seen.set(p.id, i);
      }
    }

    if (typeof p.version === 'string' && !SEMVER_RE.test(p.version)) {
      problems.push(`${at} version 不是语义化版本：${p.version}`);
    }
    if (typeof p.title === 'string' && p.title.length > 40) {
      problems.push(`${at} title 太长（${p.title.length} > 40）`);
    }
    if (typeof p.author === 'string' && p.author.length > 60) {
      problems.push(`${at} author 太长（${p.author.length} > 60）`);
    }
    if (typeof p.summary === 'string' && p.summary.length > 120) {
      problems.push(`${at} summary 太长（${p.summary.length} > 120）`);
    }
    if (p.description !== undefined) {
      if (typeof p.description !== 'string') problems.push(`${at} description 必须是字符串`);
      else if (p.description.length > 500) problems.push(`${at} description 太长（${p.description.length} > 500）`);
    }

    if (p.tags !== undefined) {
      if (!Array.isArray(p.tags)) problems.push(`${at} tags 必须是数组`);
      else {
        if (p.tags.length > 6) problems.push(`${at} tags 超过 6 个`);
        for (const t of p.tags) {
          if (typeof t !== 'string' || !TAG_RE.test(t)) problems.push(`${at} tag 不合法：${JSON.stringify(t)}`);
        }
      }
    }

    if (p.minFramework !== undefined && !MIN_FRAMEWORK_RE.test(String(p.minFramework))) {
      problems.push(`${at} minFramework 必须是 x.y.z`);
    }

    if (typeof p.repo === 'string') {
      if (!/^(https:\/\/|git@)/.test(p.repo)) {
        problems.push(`${at} repo 必须是 https:// 或 git@ 开头的仓库地址`);
      }
      for (const hint of SELF_REPO_HINTS) {
        if (p.repo.toLowerCase().includes(hint)) {
          problems.push(`${at} repo 指向了市场仓库自身（含 "${hint}"）——市场不托管插件代码，这里应该填作者自己的仓库`);
          break;
        }
      }
    }

    if (p.ref !== undefined && !REF_RE.test(String(p.ref))) {
      problems.push(`${at} ref 只能是分支/tag/SHA（字母数字与 . _ / -）`);
    }

    if (p.path !== undefined) {
      const path = String(p.path);
      if (!PATH_RE.test(path)) {
        problems.push(`${at} path 只能含字母数字与 . _ / -`);
      } else if (path.startsWith('/')) {
        problems.push(`${at} path 必须是相对路径（不能以 / 开头）`);
      } else if (path.split('/').includes('..')) {
        problems.push(`${at} path 不能含 ..`);
      }
    }

    if (p.entry !== undefined && !ENTRY_RE.test(String(p.entry))) {
      problems.push(`${at} entry 只能是单段文件名`);
    }

    if (p.license !== undefined) {
      if (typeof p.license !== 'string') problems.push(`${at} license 必须是字符串`);
      else if (p.license.length > 30) problems.push(`${at} license 太长`);
    }

    if (p.homepage !== undefined && !/^https:\/\//.test(String(p.homepage))) {
      problems.push(`${at} homepage 必须以 https:// 开头`);
    }

    if (p.verified !== undefined && typeof p.verified !== 'boolean') {
      problems.push(`${at} verified 必须是布尔值`);
    }
  });

  return problems;
}

// ── CLI ──────────────────────────────────────────────────
//
// 用文件名判断是不是被直接执行，而不是比较 import.meta.url：
// Windows 上路径会被百分号编码（E:/%E7%BC%96...），字符串永远对不上，
// 结果 CLI 段静默跳过、CI 里什么都不校（踩过）。
const invokedDirectly = process.argv[1] && /validate\.mjs$/.test(process.argv[1]);
if (invokedDirectly || process.argv.includes('--cli')) {
  if (!existsSync(INDEX_FILE)) die(`找不到 ${INDEX_FILE}`);
  const index = readJson(INDEX_FILE);
  const problems = validateIndex(index);
  if (problems.length > 0) {
    console.error(`✗ index.json 有 ${problems.length} 处问题：`);
    for (const p of problems) console.error(`  · ${p}`);
    process.exit(1);
  }
  ok(`index.json 校验通过（${index.plugins.length} 条，格式 ${index.format}）`);
}
