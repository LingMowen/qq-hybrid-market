// 危险代码扫描。市场里的插件是「别人写的、要在你机器上跑的代码」，
// 光看功能描述看不出它在后台干了什么，所以入库前把高危写法扫一遍。
//
// 它扫的是**模式**，不是理解代码，所以：
//   · 错误 = 几乎不可能有正当理由，直接不许入库
//   · 警告 = 有正当用途（比如插件本来就要访问网络），但要在 PR 里解释，
//            由维护者人工看过才能合
//
// 同一个文件命中同一类规则只报一次（附总数与首处位置），否则像 version-monitor
// 那种到处拼 github 链接的插件会一次刷出十几条重复警告，人就不看了。
//
// 用法：node scripts/scan.mjs [--json]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findPlugins, listFiles } from './lib.mjs';

const CODE_EXT = /\.(mjs|cjs|js|ts|json)$/i;

/** 规则表：hard=true 表示错误（拦），hard=false 表示警告（需人工确认）。 */
const RULES = [
  {
    id: 'dynamic-code',
    hard: true,
    re: /\beval\s*\(|\bnew\s+Function\s*\(/,
    why: '动态执行字符串代码，审查时看不到真正跑的是什么',
  },
  {
    id: 'decoded-payload',
    hard: true,
    re: /Buffer\.from\s*\([^)]*['"]base64['"]/,
    why: '代码里带 base64 载荷，常用来藏注入脚本',
  },
  {
    id: 'credential-file',
    hard: true,
    // 只认「凭据文件本身」；仅仅出现 cookie/token 这个词不算，那通常是检查状态而不是偷凭据
    re: /(\.ssh\b|\.aws\b|\.git-credentials|id_rsa|id_ed25519|\.npmrc)/i,
    why: '碰到用户的凭据文件',
  },
  {
    id: 'dynamic-import-remote',
    hard: true,
    re: /(?:import|require)\s*\(\s*(?:`[^`]*https?:|['"]https?:)/i,
    why: '从网络加载并执行代码',
  },
  {
    id: 'child-process',
    hard: false,
    // 前面那个后行断言是必要的：`/re/.exec(x)` 也叫 exec，不排除的话每个用正则的
    // 插件都会被误报（实测一次性报出 10 处假阳性，人被噪音带走就真看不见问题了）
    re: /child_process|execSync|spawnSync|(?<![\w.])exec\s*\(|(?<![\w.])spawn\s*\(/,
    why: '执行系统命令——确实有插件需要（比如读 git），但要在 PR 里说明用途',
  },
  {
    id: 'env-secret',
    hard: false,
    re: /process\.env\.[A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASS|COOKIE)/,
    why: '读取环境变量里的密钥',
  },
  {
    id: 'credential-field',
    hard: false,
    re: /\bcookies?\b|\bcsrf|access_token|refresh_token/i,
    why: '出现凭据字段，确认只是检查「有没有」而不是把它发出去',
  },
  {
    id: 'recursive-delete',
    hard: false,
    re: /\br[mu]m(?:Sync)?\s*\(/,
    why: '删除文件或目录',
  },
  {
    id: 'network',
    hard: false,
    re: /\bfetch\s*\(|https?:\/\/|\bnet\.(?:connect|Socket)\b|new\s+WebSocket\s*\(/,
    why: '访问网络（多数插件需要，确认目标域名合理即可）',
  },
  {
    id: 'process-exit',
    hard: false,
    re: /process\.exit\s*\(/,
    why: '插件里调 process.exit 会把宿主一起关掉',
  },
  {
    id: 'parent-path-write',
    hard: false,
    // `../../data/` 是框架约定：插件装在 plugins/<id>/，数据目录在 data/，属于正常用法，
    // 只有越出 data 的上层路径才值得看一眼
    re: /\.\.\/\.\.\/(?!data\/)/,
    why: '用到上层目录路径，确认没越出数据目录',
  },
];

/** 混淆特征：单行过长或转义密集。 */
function obfuscation(line) {
  if (line.length > 600) return `单行 ${line.length} 字符，疑似压缩/混淆`;
  const escapes = (line.match(/\\x[0-9a-fA-F]{2}/g) ?? []).length;
  if (escapes >= 12) return `一行里 ${escapes} 个 \\x 转义，疑似混淆`;
  return null;
}

/** where|rule → 聚合结果；同文件同类只留一条。 */
const hits = new Map();

function add(hard, where, line, rule, snippet, why) {
  const key = `${where}|${rule}`;
  const cur = hits.get(key);
  if (cur) {
    cur.count += 1;
    cur.lines.push(line);
    return;
  }
  hits.set(key, { hard, where, rule, why, count: 1, line, lines: [line], snippet });
}

for (const p of findPlugins()) {
  for (const rel of listFiles(p.dir)) {
    if (!CODE_EXT.test(rel)) continue;
    const where = `${p.relPath}/${rel}`;
    const isJson = /\.json$/i.test(rel);
    // 自测脚本（dry-run / test / spec）本来就用 process.exit 收尾，它不在宿主里跑
    const isTest = /(^|\/)(dry-run|test|spec)[^/]*\.(mjs|cjs|js|ts)$/i.test(rel);
    const text = readFileSync(join(p.dir, rel), 'utf8');
    const lines = text.split('\n');

    for (const rule of RULES) {
      // JSON 只查 base64 载荷这一类，不必逐条规则扫
      if (isJson && rule.id !== 'decoded-payload') continue;
      if (isTest && rule.id === 'process-exit') continue;
      lines.forEach((line, i) => {
        if (!rule.re.test(line)) return;
        add(rule.hard || isJson, where, i + 1, rule.id, line.trim().slice(0, 110), rule.why);
      });
    }

    if (!isJson) {
      lines.forEach((line, i) => {
        const note = obfuscation(line);
        if (note) add(false, where, i + 1, 'obfuscation', note, '可读性差到无法审查');
      });
    }
  }
}

const all = [...hits.values()];
const errors = all.filter((h) => h.hard);
const warns = all.filter((h) => !h.hard);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ errors, warns }, null, 2));
  process.exit(errors.length > 0 ? 1 : 0);
}

const print = (list) => {
  for (const h of list) {
    const more = h.count > 1 ? `（同类共 ${h.count} 处，起始 :${h.lines[0]}）` : '';
    console.log(`  ${h.where}:${h.line}  [${h.rule}]${more}\n      ${h.snippet}\n      → ${h.why}`);
  }
};

console.log(`扫描完成：${findPlugins().length} 个插件`);

if (warns.length) {
  console.log(`\n⚠ 需人工确认 ${warns.length} 类：`);
  print(warns);
}

if (errors.length) {
  console.log(`\n✗ 高危 ${errors.length} 类（不许入库）：`);
  print(errors);
  process.exit(1);
}

console.log('\n✓ 没有发现高危写法');
