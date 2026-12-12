// 校验整个市场是否自洽。CI 在每次 PR 上跑它，本地提交前也应该跑。
//
// 检查分两档：
//   错误 → 退出码 1，PR 不许合（结构错、索引与目录不一致、id 冲突、字段非法）
//   警告 → 只打印，不拦（代码里出现 child_process 这类，由 scan.mjs 更细地看）
//
// 用法：node scripts/validate.mjs
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, findPlugins, dirFingerprint, dirBytes, readJson, listFiles } from './lib.mjs';

const errors = [];
const warns = [];
const err = (m) => errors.push(m);
const warn = (m) => warns.push(m);

const INDEX_PATH = join(ROOT, 'index.json');

// 准入限制集中写在 policy.json，改门禁只改一处；文件缺失时用保守默认值
const POLICY = readJson(join(ROOT, 'policy.json')) ?? {};
const LIMITS = { maxFiles: 80, maxBytes: 1048576, maxTags: 6, ...(POLICY.limits ?? {}) };
const CHECKS = { requireReadme: true, requireMarketJson: false, ...(POLICY.checks ?? {}) };

// GitHub 用户名的实际规则：1-39 位，字母数字与连字符，不能以连字符开头
const AUTHOR_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
// 插件 id：小写字母数字与连字符，2-40 位，不能以连字符开头或结尾
const ID_RE = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

// ─── 1. 索引本身 ─────────────────────────────────────────────
if (!existsSync(INDEX_PATH)) {
  err('仓库根缺少 index.json');
} else {
  let index;
  try {
    index = JSON.parse(readFileSync(INDEX_PATH, 'utf8'));
  } catch (e) {
    err(`index.json 不是合法 JSON：${e.message}`);
  }

  if (index) {
    if (index.format !== 'qqh-market-v1') err(`index.format 必须是 "qqh-market-v1"，实际 "${index.format}"`);
    if (typeof index.store !== 'string' || !index.store.trim()) err('index.store 必须是非空字符串');
    if (!Array.isArray(index.plugins)) err('index.plugins 必须是数组');

    const list = Array.isArray(index.plugins) ? index.plugins : [];

    // ─── 2. 逐条字段 ───────────────────────────────────────
    const seenId = new Map();
    const seenPath = new Map();

    list.forEach((p, i) => {
      const at = `plugins[${i}]${p && p.id ? `（${p.id}）` : ''}`;

      for (const key of ['id', 'title', 'author', 'path', 'version', 'entry', 'summary', 'description', 'sha256']) {
        if (typeof p?.[key] !== 'string' || !p[key]) err(`${at} 缺少字符串字段 ${key}`);
      }

      if (typeof p?.id === 'string' && !ID_RE.test(p.id)) {
        err(`${at} id 不合法：只允许小写字母、数字、连字符，2-40 位，且不能以连字符开头或结尾`);
      }
      if (typeof p?.author === 'string' && !AUTHOR_RE.test(p.author)) {
        err(`${at} author 不像 GitHub 用户名（字母数字与连字符，1-39 位）`);
      }
      if (typeof p?.version === 'string' && !SEMVER_RE.test(p.version)) {
        err(`${at} version 必须是语义化版本（如 1.2.0），实际 "${p.version}"`);
      }
      if (typeof p?.minFramework === 'string' && !SEMVER_RE.test(p.minFramework)) {
        err(`${at} minFramework 必须是语义化版本，实际 "${p.minFramework}"`);
      }
      if (typeof p?.verified !== 'boolean') err(`${at} verified 必须是布尔值`);
      if (!Array.isArray(p?.tags)) err(`${at} tags 必须是数组`);
      else if (p.tags.some((t) => typeof t !== 'string' || !t.trim())) err(`${at} tags 里有空值或非字符串`);
      if (typeof p?.sha256 === 'string' && !/^[0-9a-f]{64}$/.test(p.sha256)) {
        err(`${at} sha256 必须是 64 位小写十六进制`);
      }

      // path 必须与 author/id 对上，防止「索引说在 A 名下、目录却在 B 名下」
      const expect = p?.author && p?.id ? `plugins/${p.author}/${p.id}` : null;
      if (expect && p?.path !== expect) err(`${at} path 应为 "${expect}"，实际 "${p.path}"`);

      if (p?.id) {
        if (seenId.has(p.id)) err(`${at} id 与 ${seenId.get(p.id)} 重复（id 必须全局唯一）`);
        else seenId.set(p.id, at);
      }
      if (p?.path) {
        if (seenPath.has(p.path)) err(`${at} path 与 ${seenPath.get(p.path)} 重复`);
        else seenPath.set(p.path, at);
      }
    });

    // ─── 3. 排序（HACS 同款：条目必须有序，diff 才看得清）────
    for (let i = 1; i < list.length; i += 1) {
      const a = list[i - 1]?.id ?? '';
      const b = list[i]?.id ?? '';
      if (a > b) {
        err(`index.plugins 未按 id 升序排列：第 ${i} 条 "${a}" 排在了 "${b}" 前面（执行 node scripts/gen-index.mjs 会重排）`);
        break;
      }
    }
  }
}

// ─── 4. 目录与索引互相对得上 ────────────────────────────────
const found = findPlugins();
const indexed = new Set();
if (existsSync(INDEX_PATH)) {
  try {
    for (const p of JSON.parse(readFileSync(INDEX_PATH, 'utf8')).plugins ?? []) indexed.add(p.path);
  } catch {
    /* 上面已经报过语法错 */
  }
}

for (const p of found) {
  const at = p.relPath;

  if (!p.plugin) {
    err(`${at} 缺少 plugin.json`);
    continue;
  }
  if (p.plugin.name !== p.id) {
    err(`${at} plugin.json 的 name 是 "${p.plugin.name}"，必须与目录名 "${p.id}" 一致`);
  }
  if (!p.plugin.version || !SEMVER_RE.test(p.plugin.version)) {
    err(`${at} plugin.json 的 version 必须是语义化版本`);
  }
  const entry = p.plugin.entry ?? 'index.mjs';
  if (!existsSync(join(p.dir, entry))) err(`${at} 入口文件 ${entry} 不存在`);
  if (CHECKS.requireReadme !== false && !existsSync(join(p.dir, 'README.md'))) {
    err(`${at} 缺少 README.md（装之前别人得知道它是干什么的）`);
  }
  if (CHECKS.requireMarketJson === true && !p.market) {
    err(`${at} 缺少 market.json（本市场要求提供标签与最低框架版本）`);
  }

  // 体积与条目数上限：插件是往别人机器上装的，几十兆的包不该走市场
  const files = listFiles(p.dir);
  if (files.length > LIMITS.maxFiles) {
    err(`${at} 有 ${files.length} 个文件，超过上限 ${LIMITS.maxFiles}`);
  }
  const bytes = dirBytes(p.dir);
  if (bytes > LIMITS.maxBytes) {
    err(`${at} 体积 ${Math.round(bytes / 1024)}KB，超过上限 ${Math.round(LIMITS.maxBytes / 1024)}KB`);
  }
  if (Array.isArray(p.market?.tags) && p.market.tags.length > LIMITS.maxTags) {
    err(`${at} market.json 的 tags 有 ${p.market.tags.length} 个，超过上限 ${LIMITS.maxTags}`);
  }

  // 索引里登记的指纹要跟现在的代码一致，否则说明「改了代码没重新生成索引」
  const declared = JSON.parse(readFileSync(INDEX_PATH, 'utf8')).plugins?.find((x) => x.path === at);
  if (declared && declared.sha256 !== dirFingerprint(p.dir)) {
    err(`${at} 代码已改动但索引没更新（sha256 对不上），执行 node scripts/gen-index.mjs 后一起提交`);
  }

  // 插件目录里不该出现的东西
  for (const rel of listFiles(p.dir)) {
    const base = rel.split('/').pop() ?? rel;
    if (/^\.env/.test(base) || /\.(pem|key|p12|pfx)$/i.test(base)) {
      err(`${at} 里有疑似凭据文件 ${rel}，插件包里不能带密钥`);
    }
    if (/node_modules\//.test(rel)) warn(`${at} 里有 node_modules，插件应当零依赖`);
  }
}

for (const p of found) {
  if (!indexed.has(p.relPath)) err(`${p.relPath} 没有登记进 index.json（执行 node scripts/gen-index.mjs）`);
}

// ─── 5. 输出 ───────────────────────────────────────────────
const W = (arr) => arr.forEach((m) => console.log(`  - ${m}`));

console.log(`扫描插件目录：${found.length} 个`);

if (warns.length) {
  console.log(`\n⚠ 警告 ${warns.length} 条（不拦截）：`);
  W(warns);
}

if (errors.length) {
  console.log(`\n✗ 错误 ${errors.length} 条：`);
  W(errors);
  console.log('\n校验未通过。');
  process.exit(1);
}

console.log('\n✓ 校验通过');
