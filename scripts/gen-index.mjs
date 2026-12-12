// 从 plugins/ 目录生成 index.json。
//
// 为什么用生成而不是手写：一条索引里 8 个字段有 5 个能从 plugin.json 推出来，
// 手写就容易漏、容易和代码对不上。作者只提交插件目录（和可选的 market.json），
// 索引交给这个脚本 + CI 校验。
//
// 用法：
//   node scripts/gen-index.mjs          写入 index.json
//   node scripts/gen-index.mjs --check  只比对，不一致就退出码 1（CI 用这个）
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, findPlugins, dirFingerprint, dirBytes, firstSentence, listFiles, die } from './lib.mjs';

const INDEX_PATH = join(ROOT, 'index.json');

const HEADER = {
  format: 'qqh-market-v1',
  store: 'qq-hybrid 插件市场',
  notice:
    '本市场的插件均由社区投稿、经维护者审阅代码后收录。插件是能在你机器上执行的代码，' +
    '装之前请自己看一眼源码；第三方插件的安全与合规由使用者自行判断。',
};

/** 组装一条索引。字段顺序固定，保证同一份代码生成出同样的文件。 */
function entryOf(p) {
  const meta = p.plugin ?? {};
  const extra = p.market ?? {};
  return {
    id: meta.name ?? p.id,
    title: meta.displayName ?? meta.plugin ?? meta.name ?? p.id,
    author: p.author,
    path: p.relPath,
    version: meta.version ?? '0.0.0',
    entry: meta.entry ?? 'index.mjs',
    summary: extra.summary ?? firstSentence(meta.description),
    description: meta.description ?? '',
    tags: Array.isArray(extra.tags) ? extra.tags : [],
    minFramework: extra.minFramework ?? '0.1.0',
    verified: extra.verified === true,
    files: listFiles(p.dir).length,
    bytes: dirBytes(p.dir),
    sha256: dirFingerprint(p.dir),
  };
}

function build() {
  const plugins = findPlugins().map(entryOf);
  // 按 id 升序：HACS 那套「条目必须有序」的规矩，有序才好比对 diff，
  // 也能让「只在末尾追加」这种偷懒写法在 CI 里暴露出来。
  plugins.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.author < b.author ? -1 : 1));

  const dup = new Map();
  for (const p of plugins) {
    const seen = dup.get(p.id) ?? [];
    seen.push(p.path);
    dup.set(p.id, seen);
  }
  const conflicts = [...dup.entries()].filter(([, paths]) => paths.length > 1);
  if (conflicts.length > 0) {
    for (const [id, paths] of conflicts) die(`插件 id 重复：「${id}」出现在 ${paths.join('、')}`);
    process.exit(1);
  }

  return { ...HEADER, plugins };
}

const next = `${JSON.stringify(build(), null, 2)}\n`;
const check = process.argv.includes('--check');

if (check) {
  const cur = existsSync(INDEX_PATH) ? readFileSync(INDEX_PATH, 'utf8') : '';
  if (cur === next) {
    console.log('✓ index.json 与 plugins/ 目录一致');
  } else {
    // 只说差异在哪，不打印整份文件（几百行没人看）
    const a = cur ? JSON.parse(cur).plugins ?? [] : [];
    const b = JSON.parse(next).plugins;
    const byPath = (list) => new Map(list.map((p) => [p.path, p]));
    const oldMap = byPath(a);
    const newMap = byPath(b);
    const added = [...newMap.keys()].filter((k) => !oldMap.has(k));
    const removed = [...oldMap.keys()].filter((k) => !newMap.has(k));
    const changed = [...newMap.keys()].filter(
      (k) => oldMap.has(k) && JSON.stringify(oldMap.get(k)) !== JSON.stringify(newMap.get(k))
    );
    die('index.json 与 plugins/ 目录不一致，请在本地执行 `node scripts/gen-index.mjs` 后提交');
    if (added.length) console.error(`  新增未登记：${added.join('、')}`);
    if (removed.length) console.error(`  已登记但目录不存在：${removed.join('、')}`);
    if (changed.length) console.error(`  内容已变（版本号或代码改了？）：${changed.join('、')}`);
    process.exit(1);
  }
} else {
  writeFileSync(INDEX_PATH, next, 'utf8');
  const n = JSON.parse(next).plugins.length;
  console.log(`✓ 已写入 index.json：${n} 个插件`);
}
