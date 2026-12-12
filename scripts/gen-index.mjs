/**
 * 生成 / 校验 index.json 的**排序与格式**。
 *
 * 它不会去读任何插件代码——市场不托管代码，那些事归作者自己的仓库。
 * 它只管两件在市场这一侧能确定的事：
 *   ① 条目按 id 升序；
 *   ② 序列化格式统一（两空格缩进、结尾换行），这样 PR diff 里只出现
 *      真正改动的那几行，而不是整份文件重排。
 *
 * --check 模式不写文件，只比对当前内容是否符合上述两点，供 CI 用。
 * 注意比对时**忽略 updated 字段**：那是「最后修改日期」，作者昨天提交的
 * 清单不可能等于今天，拿它做门槛只会让 CI 天天红。
 */
import { INDEX_FILE, MARKET_FORMAT, readJson, serialize, today, writeText, die, ok } from './lib.mjs';
import { validateIndex } from './validate.mjs';

const checkOnly = process.argv.includes('--check');

const index = readJson(INDEX_FILE);
const problems = validateIndex(index);

if (problems.length > 0) {
  console.error(`✗ index.json 有 ${problems.length} 处问题：`);
  for (const p of problems) console.error(`  · ${p}`);
  die('先修好上面的问题，再生成索引');
}

const sorted = [...index.plugins].sort((a, b) => a.id.localeCompare(b.id));
const expectedShape = {
  ...index,
  plugins: sorted,
};

const actual = serialize(index);
// check 模式下不更新日期，只验证排序与格式
const expectedForCheck = serialize(expectedShape);
const expectedForWrite = serialize({ ...expectedShape, updated: today() });

if (checkOnly) {
  if (actual !== expectedForCheck) {
    console.error('✗ index.json 与生成结果不一致（最常见原因是条目没按 id 排序）');
    console.error('  跑 `npm run index` 让它自动修好，再提交');
    process.exit(1);
  }
  ok(`index.json 格式与排序正确（格式 ${MARKET_FORMAT}，共 ${index.plugins.length} 条）`);
  process.exit(0);
}

if (actual === expectedForWrite) {
  ok(`index.json 已是最新（共 ${index.plugins.length} 条）`);
  process.exit(0);
}

writeText(INDEX_FILE, expectedForWrite);
ok(`index.json 已更新（共 ${index.plugins.length} 条，日期 ${today()}）`);
