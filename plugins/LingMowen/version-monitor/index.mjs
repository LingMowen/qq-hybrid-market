/**
 * DSH Go 版本监控插件。
 *
 * 监控 GitHub 仓库的发布，发现新版本就推到群里。
 *
 * ── 为什么不用 GitHub API ──────────────────────────────────────────
 * `/repos/{owner}/{repo}/releases` 走匿名配额（60 次/小时），实测几分钟就 403。
 * 改用两个无认证、无限流压力的数据源：
 *
 *   1. `releases/latest/download/update.json`
 *      客户端更新检查用的官方清单。**只反映最新正式版**（不含 pre-release），
 *      自带 version / tag / title / publishedAt / notes —— 正好是通知要的全部字段，
 *      不用二次拼接，也不怕作者改 release 正文的排版。
 *
 *   2. `releases.atom`
 *      Atom feed 固定返回最近 10 条。它**不标 prerelease**，只能靠标题前缀判断
 *      （`DSH Go ` = 正式版，`DSH Run ` = 预发布）。用它补 update.json 看不到的预发布。
 *
 * ── 为什么必须有单例守卫 ──────────────────────────────────────────
 * loader.ts 用 `import(url?t=Date.now())` 加载插件，每次重载都是**全新模块实例**。
 * plugin_init 里的 setInterval 不随旧模块消失 —— 重载 3 次就有 3 个轮询同时在跑，
 * 同一版本推 3 遍。所以定时器句柄挂在 globalThis 上，启动前先清掉旧的。
 *
 * ── 为什么状态要落盘 ────────────────────────────────────────────
 * 不落盘的话，框架每次重启都会把「当前最新版」当成「刚发布的版本」再推一遍。
 * 首次运行也特殊处理：只记录基线、不推送，避免一装插件就把历史版本全播报一遍。
 */

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 本插件目录的真实路径。
 *
 * 必须走 fileURLToPath：本项目路径含中文（E:\编程\...），
 * `new URL(import.meta.url).pathname` 会把中文百分号编码成假路径。
 */
const SELF_DIR = dirname(fileURLToPath(import.meta.url));

// ───────────────────────────── 常量 ─────────────────────────────

/** globalThis 上的定时器句柄键，用于跨模块实例清理。 */
const TIMER_KEY = Symbol.for('qq-hybrid.version-monitor.timer');

/** globalThis 上的「正在检查」互斥键，防止一轮没跑完又起一轮。 */
const RUNNING_KEY = Symbol.for('qq-hybrid.version-monitor.running');

/** 默认配置。plugin.json 的 defaults 会覆盖同名项，config.json 再覆盖一层。 */
const DEFAULTS = {
  owner: 'ccch1mneyyy',
  repo: 'dsh-go',
  /** 通知发到哪个群。**必须填真实群号**，留空则只在日志里报、不发群。 */
  groupId: '',
  /** 轮询间隔（分钟）。默认 30，最短 5。 */
  intervalMinutes: 30,
  /** 是否监控预发布（DSH Run x.y.z-run.N）。 */
  includePrerelease: true,
  /** 首次运行发现基线时是否也发一条通知。默认 false。 */
  notifyOnFirstRun: false,
  /**
   * 更新日志最多保留多少字。
   *
   * 这里发的是 release notes **原文**（Markdown），不是摘要，所以默认要给得足：
   * v1.8.2 的中文段实测 2036 字。留 3000 有余量，同时仍是一道截断保护——
   * 平台超长会直接报 40054007「消息长度超限」，整条消息都发不出去。
   */
  maxNotesChars: 3000,
  /** 状态文件路径，相对于插件目录。 */
  stateFile: '../../data/version-monitor-state.json',
  /** 群里触发手动查询的指令词。 */
  commands: ['版本', '版本检查', '最新版本'],
};

/**
 * 官网下载页。
 *
 * 出处：仓库 README 两处独立确认——徽章区的「go.chimneys.ai 官网下载」，
 * 以及「下载」章节的「从官网下载页下载」。不是拼出来的地址。
 */
const OFFICIAL_DOWNLOAD_URL = 'https://go.chimneys.ai/download';

/** 请求超时。GitHub 偶尔慢，但 15 秒足够。 */
const FETCH_TIMEOUT_MS = 15_000;

/** 轮询间隔下限，防止有人配成 0 把 GitHub 打爆。 */
const MIN_INTERVAL_MINUTES = 5;

// ───────────────────────────── 小工具 ─────────────────────────────

/** 带超时的 fetch。Node 24 自带 AbortSignal.timeout。 */
async function get(url, asJson = false, extraHeaders = null) {
  const res = await fetch(url, {
    headers: {
      // GitHub 对没有 UA 的请求会返回 403，这条不能省
      'User-Agent': 'qq-hybrid-version-monitor',
      Accept: asJson ? 'application/json' : 'application/atom+xml,application/xml,text/xml',
      ...(extraHeaders ?? {}),
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  return asJson ? res.json() : res.text();
}

// ───────────────────────────── 镜像解析 ─────────────────────────────

/**
 * GitHub 加速镜像。按顺序试，第一个给出重定向的就算成功。
 *
 * 这些是社区公益代理，会失效、会限流，所以必须多个备选 + 容错，
 * 不能只配一个然后指望它一直活着。
 */
const MIRRORS = ['https://gh-proxy.com/', 'https://ghfast.top/', 'https://ghproxy.net/'];

/**
 * 已经拉到的版本日志，按 `owner/repo@tag` 缓存。
 *
 * 镜像一次要 1–9 秒，群里反复点同一版本不该每次都等网络。
 * 只存内存：进程重启就重拉，避免磁盘上的旧日志盖掉真实更新。
 */
const notesCache = new Map();

/**
 * 版本列表缓存。
 *
 * 列表 5 秒才能拉一次，而用户会「正式版 → 返回 → 测试版 → 返回」反复点。
 * 每次点击都重新联网，屏幕上就是「点了没反应」。缓 60 秒：版本发布是低频事件，
 * 一分钟的陈旧完全可接受。
 */
let releasesCache = { at: 0, key: '', data: null };
const RELEASES_TTL_MS = 60_000;

/** 资产列表缓存，按 tag。拿不到也缓存，避免反复为同一个版本等 6 秒。 */
const assetsCache = new Map();

/** XML 里取一个标签的内容（非贪婪，只处理本文件用到的简单结构）。 */
function xmlTag(xml, tag) {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? m[1] : '';
}

/** XML 文本反转义。atom 的标题里会有 &#39; 这类实体。 */
function xmlUnescape(s) {
  return s
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      // 越界码点会让 String.fromCodePoint 抛 RangeError，进而打死整个解析
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 码点安全转换。越界会让 String.fromCodePoint 抛 RangeError，整段解析全废。 */
function safeCodePoint(n) {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

/** 解 HTML/XML 实体。 */
function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, c) => safeCodePoint(Number(c)))
    .replace(/&#x([0-9a-f]+);/gi, (_, c) => safeCodePoint(parseInt(c, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 去掉标签只留文字。 */
const stripTags = (s) => String(s).replace(/<[^>]*>/g, '').trim();

/**
 * 把 release notes 的 HTML 转成 QQ Markdown。
 *
 * 为什么必须转：atom 的 `<content>` 是 HTML，而官方 markdown 消息（`msg_type=2`）
 * 不解析 HTML 标签——原样发出去，群里看到的是一堆 `<p>`、`<strong>` 字面量。
 *
 * 只覆盖 GitHub 生成 release notes 时实际会出现的标签。顺序有讲究：
 * 先把 `<pre>` 整段挖走占位，否则里面的 `<` 会被后面的去标签规则吃掉。
 */
function htmlToMarkdown(html) {
  if (!html) return '';
  // atom 的 <content> 是 **HTML 转义过的**：实际存的是 `&lt;p&gt;&lt;strong&gt;…`。
  // 必须先把实体还原成真标签，否则下面所有标签正则一个都匹配不到，
  // 最后只剩一堆 `<p>`、`<strong>` 字面量糊在正文里。
  let s = decodeEntities(String(html));

  // 代码块先摘出去（占位符用不可能出现在正文里的字符）
  const codeBlocks = [];
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, body) => {
    // body 此时已是解码后的真 HTML，只需去标签，不要再解实体
    codeBlocks.push(stripTags(body));
    return `\u0000CODE${codeBlocks.length - 1}\u0000`;
  });

  // 图片：两种属性顺序都要认。QQ 语法是 ![文字](url)，尺寸可省。
  s = s.replace(/<img[^>]*?src="([^"]*)"[^>]*?alt="([^"]*)"[^>]*>/gi, (_, src, alt) => `![${alt}](${src})`);
  s = s.replace(/<img[^>]*?alt="([^"]*)"[^>]*?src="([^"]*)"[^>]*>/gi, (_, alt, src) => `![${alt}](${src})`);
  s = s.replace(/<img[^>]*?src="([^"]*)"[^>]*>/gi, (_, src) => `![](${src})`);

  // 链接：文字为空就只留 URL，否则 markdown 会渲染成空链接
  s = s.replace(/<a[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
    const t = stripTags(inner);
    return t ? `[${t}](${href})` : href;
  });

  // 文字样式
  s = s.replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, (_, _t, inner) => `**${inner}**`);
  s = s.replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, (_, _t, inner) => `_${inner}_`);
  s = s.replace(/<(del|s|strike)>([\s\S]*?)<\/\1>/gi, (_, _t, inner) => `~~${inner}~~`);
  s = s.replace(/<code>([\s\S]*?)<\/code>/gi, (_, inner) => '`' + inner + '`');

  // 标题：官方只确认支持 # 与 ##，h3 及更深一律降到 ##
  s = s.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, (_, t) => `\n\n# ${stripTags(t)}\n\n`);
  s = s.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, (_, t) => `\n\n## ${stripTags(t)}\n\n`);
  s = s.replace(/<h[3-6][^>]*>([\s\S]*?)<\/h[3-6]>/gi, (_, t) => `\n\n## ${stripTags(t)}\n\n`);

  // 列表：嵌套层级这里不还原，压平成一级——群消息里嵌套列表本来就不好读
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, t) => `\n- ${stripTags(t)}`);
  s = s.replace(/<\/?[uo]l[^>]*>/gi, '\n');

  // 引用、分割线、换行、段落
  s = s.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, t) => `\n\n> ${stripTags(t)}\n\n`);
  s = s.replace(/<hr[^>]*\/?>/gi, '\n\n***\n\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/p>/gi, '\n\n');

  // 剩下的标签一律去掉（div/span/table 等 QQ 不认的）。
  // 这里不再 decodeEntities：函数开头已经解过一遍，再解就是二次解码
  // （`&amp;lt;` 会被多解一层，输出错字符）。
  s = s.replace(/<[^>]*>/g, '');

  // 还原代码块
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => '`' + (codeBlocks[Number(i)] ?? '') + '`');

  return s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 把双语的 release notes 收敛成只剩中文。
 *
 * 上游两种版式都要认：
 *   ① 正式版：`### 中文` … `### English`（还有顶部几段中英混排的安装说明）
 *   ② 预发布版：中文一大段 → `---` → `## Synced with …` 英文一大段
 *
 * 判定原则是「拿不准就不动」：过滤后若中文太少（纯英文发布、版式又变了），
 * 宁可原样返回，也不要把整篇日志抹平——宁可多给英文，不能给空。
 */
function chineseOnly(markdown) {
  const raw = String(markdown ?? '').trim();
  if (!raw) return '';

  let s = raw;

  // ① 有中文小标题就以它为起点
  const zhHead = /^#{2,4}[ \t]*中文[ \t]*$/m.exec(s);
  if (zhHead) s = s.slice(zhHead.index + zhHead[0].length);

  // ② 截到英文标题或分隔线之前
  const enHead = /^(?:#{2,4}[ \t]*(?:English|English Version|Synced with)\b|-[ \t]*-[ \t]*-[ \t]*$)/im.exec(s);
  if (enHead) s = s.slice(0, enHead.index);

  // ③ 逐段丢掉纯英文段（顶部「Install on your phone…」这类模板）
  s = s
    .split(/\n{2,}/)
    .filter((para) => {
      const plain = para
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接只留文字
        .replace(/`[^`]*`/g, ' ')
        .replace(/https?:\/\/\S+/g, ' ');
      const zhCount = (plain.match(/[\u4e00-\u9fff]/g) ?? []).length;
      const enCount = (plain.match(/[A-Za-z]/g) ?? []).length;
      // 一个汉字都没有、英文又成句 → 判为英文段
      return !(zhCount === 0 && enCount >= 20);
    })
    .join('\n\n');

  // ④ 行内「中文 · Like DSH Go? …」这种尾巴砍掉
  s = s
    .split('\n')
    .map((line) => {
      const idx = line.lastIndexOf(' · ');
      if (idx < 0) return line;
      const tail = line.slice(idx + 3);
      const tailZh = (tail.match(/[\u4e00-\u9fff]/g) ?? []).length;
      return tailZh === 0 && /[A-Za-z]{8,}/.test(tail) ? line.slice(0, idx) : line;
    })
    .join('\n');

  s = s.replace(/\n{3,}/g, '\n\n').trim();

  // 兜底：过滤后中文太少，说明版式没认出来，退回原文
  const keptZh = (s.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const rawZh = (raw.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (keptZh < 30 || keptZh < rawZh * 0.2) return raw;

  return s;
}

/** 解析 atom feed，返回 [{title, tag, updated, link, contentHtml}]。 */
function parseAtom(xml) {
  const out = [];
  const re = /<entry>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const body = m[1];
    const linkMatch = /<link[^>]*href="([^"]+)"/.exec(body);
    const link = linkMatch ? linkMatch[1] : '';
    // tag 从 URL 末尾取：.../releases/tag/v1.8.2 → v1.8.2
    const tag = link.includes('/releases/tag/') ? link.split('/releases/tag/').pop() : '';
    out.push({
      title: xmlUnescape(xmlTag(body, 'title')).trim(),
      updated: xmlTag(body, 'updated').trim(),
      link,
      tag,
      /**
       * 更新日志正文（HTML）。
       *
       * atom 里字段名是 `content`（不是 summary），带 `type="html"`。
       * 这是拿到历史版本更新日志的唯一免费途径——REST API 能拿但会被限流。
       */
      contentHtml: xmlTag(body, 'content'),
    });
  }
  return out;
}

/** 预发布判据：atom 不标 prerelease，只能看标题前缀。 */
const isPrereleaseEntry = (e) => /^DSH Run\s/.test(String(e?.title ?? ''));

/**
 * 从 tag 判预发布。
 *
 * 菜单点进来时只带 tag（不拉列表，见 `show:` 分支），没有 title 可看，
 * 这时退到 tag 里的 `-run.` 后缀判断。
 */
const isPrereleaseTag = (tag) => /-run\./i.test(String(tag ?? ''));

/**
 * 把 ISO 时间变成北京时间字符串。
 *
 * 不用 toLocaleString：它依赖进程的 ICU 数据与 locale 设置，
 * 换台机器可能输出不同的格式。手动 +8 更可控。
 */
function fmtTime(iso) {
  const t = Date.parse(iso ?? '');
  if (!Number.isFinite(t)) return iso || '未知时间';
  const d = new Date(t + 8 * 3600_000);
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
  );
}

/**
 * 把 markdown 格式的 release notes 压成一段纯文本。
 *
 * 目的只是「让人一眼知道这版改了什么」，不是还原排版。
 * 所以标题、粗体、链接这些标记全部去掉，只留文字。
 */
function plainNotes(md, maxChars) {
  if (!md) return '';
  let s = String(md);
  // 去掉「### 中文」这种语言分节标题，只保留正文
  s = s.replace(/^\s*#{1,6}\s*(中文|English|English translation|英文)\s*$/gim, '');
  s = s.replace(/^\s*#{1,6}\s*/gm, '');           // 其余标题符号
  s = s.replace(/\*\*([^*]*)\*\*/g, '$1');         // 粗体
  s = s.replace(/__([^_]*)__/g, '$1');             // 下划线粗体
  s = s.replace(/~~([^~]*)~~/g, '$1');             // 删除线
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');  // 图片 → alt
  s = s.replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1'); // 链接 → 文字
  s = s.replace(/^\s*[-*+]\s+/gm, '· ');           // 列表符号统一
  s = s.replace(/^\s*>\s?/gm, '');                 // 引用
  s = s.replace(/`([^`]*)`/g, '$1');               // 行内代码
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  if (s.length <= maxChars) return s;
  // 按字符截断，别把 emoji 的代理对切成两半
  return Array.from(s).slice(0, maxChars).join('') + '…';
}

/** 读状态文件。读不到 / 解析失败都当成「还没有状态」。 */
function readState(file) {
  try {
    const raw = readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

/**
 * 写状态文件。先写 .tmp 再 rename，避免断电留下半截 JSON。
 *
 * 写失败不能让整个检查流程崩掉 —— 状态丢了最多多发一条通知，
 * 而抛错会打断定时器回调。
 */
function writeState(file, data) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

// ───────────────────────────── 数据抓取 ─────────────────────────────

/**
 * 拉最新正式版。返回 `{ok, data}` 或 `{ok:false, error}`。
 *
 * 走 `releases/latest/download/update.json` —— 这是 GitHub 的
 * 「最新正式版资产直链」特性，不经过 API、不计配额。
 */
async function fetchLatestStable(owner, repo) {
  // ⓪ GitHub API 首选：/releases/latest 只返回最新**正式版**（自动排除 prerelease/draft），
  //    一次就拿到 tag 与 markdown 正文，实测 1.3 秒。
  try {
    const raw = await get(
      `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
      true,
      GITHUB_API_HEADERS
    );
    const entry = apiReleaseToEntry(raw, owner, repo);
    if (entry) {
      return {
        ok: true,
        data: { tag: entry.tag, title: entry.title, publishedAt: entry.updated, notes: entry.body },
        via: 'api latest',
      };
    }
  } catch {
    // API 配额用尽或不可达，退到镜像链路
  }

  // ① 再试 latest 这个便捷路径。有些镜像不认它（要走 302 再解析），
  //    认的话一次就够。
  const latestPath = `https://github.com/${owner}/${repo}/releases/latest/download/update.json`;
  const errors = [];
  for (const mirror of MIRRORS) {
    try {
      const data = await get(mirror + latestPath, true);
      if (data && data.tag) return { ok: true, data, via: `${mirror} latest` };
      errors.push(`${mirror} 返回里没有 tag`);
    } catch (e) {
      errors.push(`${mirror} ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ② latest 这条路不通，就自己找最新的正式版 tag 再按 tag 拉。
  //    实测这条路稳定得多（镜像对 releases/download/<tag>/ 支持完整）。
  const list = await fetchReleases(owner, repo);
  if (Array.isArray(list)) {
    const newest = list.find((e) => !/^DSH Run\s/.test(String(e.title ?? '')));
    if (newest?.tag) {
      const data = await fetchReleaseByTag(owner, repo, newest.tag);
      if (data?.notes || data?.publishedAt) {
        return {
          ok: true,
          data: { tag: newest.tag, title: data.title || newest.title, publishedAt: data.publishedAt, notes: data.notes },
          via: `${newest.tag} 按 tag 拉取`,
        };
      }
      errors.push(`${newest.tag} 按 tag 也没拉到`);
    } else {
      errors.push('版本列表里没有正式版');
    }
  } else {
    errors.push('版本列表拿不到');
  }

  return { ok: false, error: `拿不到最新正式版：${errors.join('；')}` };
}

/**
 * 拉最近若干条发布（正式版与预发布混在一起，各带 HTML 正文）。
 *
 * 用 atom 而不是 REST API：未认证的 API 只给 60 次/小时，而这里每 30 分钟
 * 自动查一次、用户还能随时手动点菜单，实测很容易被打到 403。atom 不计配额。
 * 代价是只给最近 10 条——更早的历史在菜单里看不到，这一点要如实告诉用户。
 *
 * 失败返回 null（与「成功但为空」区分开）。
 */
/** GitHub REST API 的固定请求头。`X-GitHub-Api-Version` 锁版本，避免上游改语义。 */
const GITHUB_API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};

/**
 * 把一条 API release 对象转成与 parseAtom 同构的条目。
 *
 * 顺带把 `assets` 写进 `assetsCache`——API 的列表响应里本来就带完整资产，
 * 详情页因此可以零网络拿到下载按钮，不用再单独请求一次 expanded_assets。
 */
function apiReleaseToEntry(r, owner, repo) {
  const tag = String(r?.tag_name ?? '');
  if (!tag) return null;
  const version = tag.replace(/^v/, '');
  // prerelease 字段比标题匹配可靠；标题仍按 atom 那两种形态拼，isPrereleaseEntry 才认得出
  const isPre = Boolean(r?.prerelease) || /-run\./.test(version);

  const assets = Array.isArray(r?.assets)
    ? r.assets
        .map((a) => ({
          name: String(a?.name ?? ''),
          url: String(a?.browser_download_url ?? ''),
          size: Number(a?.size ?? 0),
        }))
        .filter((a) => a.name && a.url)
    : [];
  if (assets.length > 0) {
    assetsCache.set(`${owner}/${repo}@${tag}`, { at: Date.now(), list: assets });
  }

  return {
    title: isPre ? `DSH Run ${version}` : `DSH Go ${version}`,
    updated: String(r?.published_at ?? ''),
    link: String(r?.html_url ?? `https://github.com/${owner}/${repo}/releases/tag/${tag}`),
    tag,
    // API 的 body 本身就是 markdown，不需要 htmlToMarkdown；contentHtml 留空表示「无 HTML 可转」
    contentHtml: '',
    body: typeof r?.body === 'string' ? r.body : '',
    via: 'api',
  };
}

/**
 * 用 GitHub REST API 拉发布列表（首选数据源）。
 *
 * 2026-12-11 实测：镜像 gh-proxy.com / ghfast.top 全部 12 秒无响应、ghproxy.net 返回 404，
 * 而 api.github.com 直连 1.1–1.3 秒稳定 200。API 一次就给出列表、markdown 正文和
 * 完整 assets，比「镜像 update.json + atom + jsDelivr」三条路都干净，也不会有
 * atom 只给 10 条 entry、正文还是 HTML 转义这些麻烦。
 *
 * 代价是未认证配额 60 次/小时。30 分钟轮询 = 2 次/小时，用户点菜单有 60 秒缓存兜着。
 * 真被打到 403 时上层会退到 jsDelivr 骨架，不至于全瞎。
 */
async function fetchReleasesViaApi(owner, repo) {
  try {
    const data = await get(
      `https://api.github.com/repos/${owner}/${repo}/releases?per_page=30`,
      true,
      GITHUB_API_HEADERS
    );
    if (!Array.isArray(data) || data.length === 0) return null;
    const list = data.map((r) => apiReleaseToEntry(r, owner, repo)).filter(Boolean);
    return list.length > 0 ? list : null;
  } catch {
    return null;
  }
}

/**
 * 用 jsDelivr 的公开 API 拿版本列表（atom 完全不通时的兜底）。
 *
 * `data.jsdelivr.com` 国内直连稳定（实测 0.3 秒返回 36 个版本），是本机唯一
 * 稳定可用的 GitHub 元数据来源。代价：**没有发布时间、没有更新日志正文**，
 * 只能给出「有哪些版本」。
 *
 * 返回结构与 parseAtom 对齐，这样上层的列表菜单、详情菜单不用改。
 */
async function fetchReleasesViaJsdelivr(owner, repo) {
  try {
    const data = await get(`https://data.jsdelivr.com/v1/packages/gh/${owner}/${repo}`, true);
    const versions = Array.isArray(data?.versions)
      ? data.versions.map((v) => String(v?.version ?? '')).filter(Boolean)
      : [];
    if (versions.length === 0) return null;
    return versions.map((v) => {
      const isPre = /-run\./.test(v);
      return {
        // 标题必须拼成 atom 那两种形态，否则 isPrereleaseEntry 判不出预发布
        title: isPre ? `DSH Run ${v}` : `DSH Go ${v}`,
        updated: '',
        link: `https://github.com/${owner}/${repo}/releases/tag/v${v}`,
        tag: `v${v}`,
        // jsDelivr 不提供 release 正文，详情页会显示「拿不到更新日志」
        contentHtml: '',
        via: 'jsdelivr',
      };
    });
  } catch {
    return null;
  }
}

/**
 * 按 tag 拉某个版本的 update.json（走镜像）。
 *
 * 每个 release 都带一份 update.json 附件，所以历史版本的更新日志不必依赖
 * atom（镜像的 atom 只给 1 条 entry）。代价是每次都走网络，镜像不稳时要轮询。
 *
 * 返回 `{notes, publishedAt, title, version}` 或 null。
 */
async function fetchReleaseByTag(owner, repo, tag) {
  if (!tag) return null;
  const cacheKey = `${owner}/${repo}@${tag}`;
  const cached = notesCache.get(cacheKey);
  if (cached) return cached;

  // ⓪ GitHub API 首选：按 tag 取单个 release，body 就是 markdown（实测 1 秒内）。
  //    这里就过 chineseOnly，缓存里存干净的中文，其它调用点可直接用。
  try {
    const raw = await get(
      `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`,
      true,
      GITHUB_API_HEADERS
    );
    const entry = apiReleaseToEntry(raw, owner, repo);
    if (entry) {
      const result = {
        tag,
        notes: chineseOnly(entry.body),
        publishedAt: entry.updated,
        title: entry.title,
        version: tag,
      };
      notesCache.set(cacheKey, result);
      return result;
    }
  } catch {
    // 配额用尽或不可达，退到镜像链路
  }

  // 总预算：三个镜像各自超时叠起来能到 45 秒，群聊里等这么久不行。
  // 18 秒还没拿到就当失败，界面上显示「拿不到更新日志」。
  const BUDGET_MS = 18_000;
  const startedAt = Date.now();
  const ghPath = `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/update.json`;

  for (const mirror of MIRRORS) {
    if (Date.now() - startedAt > BUDGET_MS) break;
    try {
      const data = await get(mirror + ghPath, true);
      if (data && (data.notes || data.publishedAt)) {
        const result = {
          tag,
          notes: typeof data.notes === 'string' ? data.notes : '',
          publishedAt: typeof data.publishedAt === 'string' ? data.publishedAt : '',
          title: typeof data.title === 'string' ? data.title : '',
          version: typeof data.version === 'string' ? data.version : '',
        };
        notesCache.set(cacheKey, result);
        return result;
      }
    } catch {
      // 这个镜像没拿到，换下一个
    }
  }
  return null;
}

async function fetchReleasesUncached(owner, repo) {
  // ① GitHub API 首选：一次拿到列表 + markdown 正文 + assets（实测 1.1–1.3 秒）
  const fromApi = await fetchReleasesViaApi(owner, repo);
  if (fromApi && fromApi.length > 0) return fromApi;

  const atomPath = `https://github.com/${owner}/${repo}/releases.atom`;

  // ① jsDelivr 给完整版本号列表（实测 36 条 / 481ms），这是骨架
  const fromJd = await fetchReleasesViaJsdelivr(owner, repo);
  if (fromJd && fromJd.length > 0) {
    // 镜像 atom 能拿到就给前几条补上正文和时间，拿不到也无所谓
    for (const mirror of MIRRORS) {
      try {
        const parsed = parseAtom(await get(mirror + atomPath, false));
        if (parsed.length > 0) {
          const byTag = new Map(parsed.map((e) => [e.tag, e]));
          for (const e of fromJd) {
            const hit = byTag.get(e.tag);
            if (hit) {
              if (hit.contentHtml) e.contentHtml = hit.contentHtml;
              if (hit.updated) e.updated = hit.updated;
            }
          }
          break;
        }
      } catch {
        // 换下一个镜像
      }
    }
    return fromJd;
  }

  // ② jsDelivr 也挂了，退回镜像 atom（通常只有 1 条，聊胜于无）
  for (const mirror of MIRRORS) {
    try {
      const parsed = parseAtom(await get(mirror + atomPath, false));
      if (parsed.length > 0) return parsed;
    } catch {
      // 换下一个镜像
    }
  }
  return null;
}

/**
 * 拉发布列表，带 60 秒缓存。
 *
 * 用户会「正式版 → 返回 → 测试版 → 返回」反复点，每次点击都走到这里。
 * 不缓存的话每次都要 5 秒联网，屏幕上就是「点了没反应」。
 * 失败结果不缓存——那说明是网络问题，下一次点击还有机会成功。
 */
async function fetchReleases(owner, repo) {
  const key = `${owner}/${repo}`;
  if (
    releasesCache.data !== null &&
    releasesCache.key === key &&
    Date.now() - releasesCache.at < RELEASES_TTL_MS
  ) {
    return releasesCache.data;
  }
  const fresh = await fetchReleasesUncached(owner, repo);
  if (fresh !== null) releasesCache = { at: Date.now(), key, data: fresh };
  return fresh;
}

/**
 * 拉最近的预发布。返回数组，失败返回 null。
 *
 * 复用 fetchReleases，避免同一份 atom 请求两遍。
 */
async function fetchPrereleases(owner, repo) {
  const entries = await fetchReleases(owner, repo);
  if (entries === null) return null;
  return entries.filter(isPrereleaseEntry);
}

/**
 * 拉某个 tag 的真实资产列表，返回 `[{name, url}]`。
 *
 * 走 `releases/expanded_assets/<tag>` 这个片段接口——release 页的资产区
 * 就是它渲染的，所以不消耗 API 配额（API 未认证只有 60 次/小时，实测会被打到 403）。
 *
 * 失败返回空数组：意味着「这次没列出资产」，菜单就不挂下载按钮，
 * 但版本详情照常显示——不该因为拿不到附件就让整条消息发不出去。
 */
async function fetchAssetsUncached(owner, repo, tag) {
  const ghPath = `https://github.com/${owner}/${repo}/releases/expanded_assets/${encodeURIComponent(tag)}`;

  // 走镜像；这个片段页镜像支持得不错。多个镜像都失败就当「没列出资产」。
  let html = '';
  for (const mirror of MIRRORS) {
    try {
      const body = await get(mirror + ghPath, false);
      if (body && body.length > 200) {
        html = body;
        break;
      }
    } catch {
      // 换下一个镜像
    }
  }
  if (!html) return [];

  try {
    const out = [];
    const seen = new Set();
    const re = /href="([^"]*\/releases\/download\/[^"]*)"/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      const href = m[1];
      const raw = href.slice(href.lastIndexOf('/') + 1);
      let name = raw;
      try {
        name = decodeURIComponent(raw);
      } catch {
        /* 名字解不出来就留着原样的百分号串，不影响匹配扩展名 */
      }
      if (seen.has(name)) continue;
      seen.add(name);
      // 片段里给的是站内相对路径，补成绝对
      out.push({ name, url: new URL(href, 'https://github.com').toString() });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 资产列表缓 10 分钟；单次最多等 15 秒。
 *
 * 预算是 15 秒不是 6 秒：2026-12-12 实测三个镜像抓 `expanded_assets` 页面，
 * `gh-proxy.com` 直接 404、`ghfast.top` 无响应、只剩 `ghproxy.net` 能用且要
 * **10.9 秒**。原来的 6 秒预算导致每次都在超时前放弃、返回空数组，表现为
 * 「详情页没有资产下载按钮」，而且不报错、看不出是超时。
 *
 * 提到 15 秒不会拖慢详情：资产和更新日志是并行拉的，日志那条要几十秒，
 * 资产 11 秒早就回来了。
 */
const ASSETS_TTL_MS = 600_000;
const ASSETS_BUDGET_MS = 15_000;

/**
 * 拉资产列表，带预算和缓存。
 *
 * 资产列表只决定「要不要挂下载按钮」，拿不到就是少几个按钮，
 * 不该让用户盯着屏幕等三遍镜像轮询（最坏 3×15 秒）。
 * 超时后原请求继续在后台跑完并写入缓存，下一次点击直接命中。
 */
async function fetchAssets(owner, repo, tag) {
  const key = `${owner}/${repo}@${tag}`;
  const hit = assetsCache.get(key);
  if (hit && Date.now() - hit.at < ASSETS_TTL_MS) return hit.list;

  const timer = new Promise((resolve) => {
    const t = setTimeout(() => resolve([]), ASSETS_BUDGET_MS);
    if (typeof t.unref === 'function') t.unref();
  });
  // 自带 catch：超时后这个 promise 仍在跑，不能让它的失败变成 unhandledRejection
  const work = fetchAssetsUncached(owner, repo, tag)
    .then((list) => {
      assetsCache.set(key, { at: Date.now(), list });
      return list;
    })
    .catch(() => []);

  return Promise.race([work, timer]);
}

// ───────────────────────────── 多级菜单 ─────────────────────────────

/**
 * 按钮回调数据的命名空间前缀。
 *
 * 菜单的层级状态全编在按钮 data 里，不落盘、不建 session：
 * 点完平台会把 data 原样放进 `INTERACTION_CREATE` 的 `resolved.buttonData`，
 * 进程重启也不会有悬空状态。前缀用来避开别的插件的 data。
 */
const BTN_NS = 'vm:';

/** 跳转按钮（type=0）。点了直接开链接，不回调。 */
function linkBtn(id, label, url, style = 1) {
  return {
    id,
    render_data: { label, visited_label: label, style },
    action: {
      type: 0,
      data: url,
      permission: { type: 2 },
      unsupport_tips: '当前客户端不支持按钮，请手动打开链接',
    },
  };
}

/** 回调按钮（type=1）。点了把 data 传回 plugin_oninteraction。 */
function cbBtn(id, label, data, style = 1) {
  return {
    id,
    render_data: { label, visited_label: label, style },
    action: {
      type: 1,
      data,
      permission: { type: 2 },
      unsupport_tips: '当前客户端不支持按钮，请直接发送「版本」',
    },
  };
}

/** tag 压到 10 字符以内（平台对 label 的硬限制是 10 字符）。 */
function shortTag(tag) {
  const s = String(tag ?? '');
  if (!s) return '未知';
  if (s.length <= 10) return s;
  // 超长时保留头部和尾部：头是主版本号，尾是 run.N，中间省略最不痛
  return `${s.slice(0, 7)}…${s.slice(-2)}`;
}

/** 第一级正文。 */
function homeMarkdown() {
  return [
    '# DSH Go 版本查询',
    '',
    '想看哪一种？',
    '',
    '- **正式版**：稳定发布，日常用这个',
    '- **测试版**（DSH Run）：抢先预览，可能有问题',
  ].join('\n');
}

/**
 * 第一级按钮：选版本类型。
 *
 * 顺手加上仓库与官网两个跳转——点进来的人多半想下载，不该逼他先进第三级。
 */
function buildHomeKeyboard(owner, repo) {
  return {
    content: {
      rows: [
        {
          buttons: [
            cbBtn('h-stable', '正式版', `${BTN_NS}list:s`),
            cbBtn('h-pre', '测试版', `${BTN_NS}list:p`),
          ],
        },
        {
          buttons: [
            linkBtn('h-repo', '前往仓库', `https://github.com/${owner}/${repo}`),
            linkBtn('h-site', '官网下载', OFFICIAL_DOWNLOAD_URL),
          ],
        },
      ],
    },
  };
}

/** 第二级正文。 */
function listMarkdown(kind, entries) {
  const label = kind === 's' ? '正式版' : '测试版';
  if (!entries.length) {
    return [`# ${label}`, '', '最近没有发布记录。'].join('\n');
  }
  return [
    `# ${label} · 最近 ${entries.length} 个`,
    '',
    '点版本号看这一版改了什么。',
    '',
    '_只列 GitHub 最近 10 条发布，更早的请看发布页。_',
  ].join('\n');
}

/**
 * 第二级按钮：版本号列表。
 *
 * 每行最多 5 个，最多 2 行——atom 一次就给 10 条，正好装满，
 * 也避开平台对行数的未知上限。
 */
function buildListKeyboard(kind, entries) {
  const rows = [];
  const picked = entries.slice(0, 10);
  for (let i = 0; i < picked.length; i += 5) {
    rows.push({
      buttons: picked.slice(i, i + 5).map((e, j) =>
        cbBtn(`v${i + j}`, shortTag(e.tag), `${BTN_NS}show:${e.tag}`)
      ),
    });
  }
  // 每一级底部都留同一个出口：不管翻到多深，一键回到「查版本」入口。
  // 这里原本叫「返回」，但用户分不清是「返回上一级」还是「回首页」，
  // 统一叫「查版本」——点它永远回到第一级。
  rows.push({ buttons: [cbBtn('l-home', '查版本', `${BTN_NS}home`, 2)] });
  return { content: { rows } };
}

/**
 * 组装版本卡片正文。
 *
 * 更新日志有两种来源，**不能混用同一条转换路径**：
 *   - `update.json` 的 `notes` 已经是 Markdown，直接用；
 *   - atom 的 `<content>` 是 HTML，必须先过 `htmlToMarkdown`。
 * 所以这里只负责「拼卡片」，正文由调用方转好再传进来。
 *
 * @param meta   {tag, title, updated, isPrerelease}
 * @param bodyMd 已转成 Markdown 的更新日志正文
 */
function versionCardMarkdown(owner, repo, meta, bodyMd, maxChars) {
  const kind = meta.isPrerelease ? '预发布' : '正式版';
  const parts = [`# DSH ${kind} ${meta.tag}`];
  if (meta.title) parts.push(`**${meta.title}**`);
  if (meta.updated) parts.push(`发布于 ${fmtTime(meta.updated)}`);
  parts.push('');

  // 只留中文段：正式版是「### 中文 / ### English」两段，预发布是「中文 --- 英文」，
  // 两种都由 chineseOnly 收敛。放在这里是因为它是唯一出口——详情页和自动通知
  // 都走这个函数，改一处就不会漏。函数幂等，已过滤过的再传一次不会更短。
  let body = chineseOnly(bodyMd);
  if (body.length > maxChars) {
    body =
      Array.from(body).slice(0, maxChars).join('') +
      '\n\n…（篇幅过长已截断，完整内容请看发布页）';
  }
  if (body) parts.push(body);
  parts.push('', `[在 GitHub 查看原文](https://github.com/${owner}/${repo}/releases/tag/${meta.tag})`);
  return parts.join('\n').trim();
}

/**
 * 第三级正文：atom 里某个版本的更新日志。
 *
 * 走 HTML → Markdown 转换；卡片拼装交给 `versionCardMarkdown`。
 */
function detailMarkdown(owner, repo, e, maxChars, notesOverride) {
  // notesOverride 来自按 tag 拉的 update.json（本身就是 Markdown）；
  // 其次用 API 带回的 body（也是 Markdown）；最后才退回 atom 的 HTML 正文。
  // 统一在这里过一遍 chineseOnly：只留中文段，英文段与顶部的双语安装说明都去掉。
  const source = notesOverride !== undefined ? notesOverride : e.body || htmlToMarkdown(e.contentHtml);
  const notes = chineseOnly(source);
  return versionCardMarkdown(
    owner,
    repo,
    {
      tag: e.tag ?? '',
      title: e.title,
      updated: e.updated,
      isPrerelease: isPrereleaseEntry(e),
    },
    notes,
    maxChars
  );
}

/**
 * 第三级按钮：下载 + 仓库 + 官网 + 查版本。
 *
 * 下载按钮只挂**真实存在**的资产，不拼 URL。踩过的坑：Android 包名
 * `dsh-go-1.8.2-arm64.apk` 恰好能拼对，但 iOS/鸿蒙是
 * `ios-unsigned.ipa` / `ohos-unsigned.hap`，拼不出来；而且某些版本
 * 压根没出某平台的包，拼出来的按钮点开就是 404。
 *
 * 最后一行是「查版本」——回到第一级，不用重新打字。
 */
// ─────────────────── 要点按钮：一条要点一个按钮 ───────────────────

const hasCJK = (s) => /[\u4e00-\u9fff]/.test(String(s ?? ''));

/** 发布说明里的验证/推广段落不是版本变更，抽要点时丢掉。 */
const POINT_NOISE = /验证情况|尚未在真机|真机验证|真机上验证|没有在真机|自动测试|点一颗 Star|下载地址/;

/** 去掉 markdown 装饰，得到能直接发群里的纯文本。 */
function plainify(s) {
  return String(s ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * 从更新日志里抽「要点」：每条 `- **标题。** 正文…` 抽成一条。
 *
 * 返回的 detail 是**整条原文**（标题 + 正文，已转纯文本），
 * 用户点按钮要的就是这个——不是摘要那一行。
 */
function extractPoints(md) {
  const out = [];
  let sec = '';
  for (const rawLine of String(md ?? '').split('\n')) {
    const line = rawLine.trim();

    const h = /^#{2,6}\s*(.+)$/.exec(line);
    if (h) {
      const name = h[1].replace(/[#*`]/g, '').trim();
      // 「中文 / English」只是双语分隔，不是小节
      sec = /^(中文|英文|English|更新日志|Changelog)$/i.test(name) ? '' : name;
      continue;
    }

    const li = /^[-*+]\s+(.*)$/.exec(line);
    if (!li) continue;
    const body = li[1];
    if (!hasCJK(body)) continue; // 英文段整段跳过

    const bold = /\*\*(.+?)\*\*/.exec(body);
    const title = (bold ? bold[1] : body.split(/(?<=[。！？])/)[0]).replace(/[*`]/g, '').trim();
    if (!title || !hasCJK(title) || POINT_NOISE.test(title)) continue;

    out.push({
      sec,
      short: title.replace(/[。！？；，、：:]+$/g, ''),
      detail: plainify(body),
    });
  }
  return out;
}

/** 按钮文字硬限 10 字：序号 + 标题头部。 */
function pointLabel(no, short) {
  const head = String(short ?? '').replace(/\s+/g, '');
  const room = Math.max(2, 5 - String(no).length);
  // 掐掉截断留下的连接词，否则按钮上是「1伙伴门廊真实对聊与」这种半句话
  const cut = head.slice(0, room).replace(/[与和及的对向为在地把将被让使]$/, '');
  return `${no}${cut}`;
}

const POINTS_PER_ROW = 4;
// 7 而不是 8：还有下一页时，第二行最后一格要让给「更多要点…」。
// 按 8 算会把第 8 条挤掉，而下一页又从第 9 条开始 —— 那一条永远点不到（踩过）。
const POINTS_PER_PAGE = POINTS_PER_ROW * 2 - 1;

/**
 * 一页要点按钮（最多两行）。
 *
 * 超过 10 条时，最后一格换成「更多要点…」而不是把按钮挤成第三行——
 * 平台对键盘行数有上限，超出会把整条消息的按钮丢掉。
 */
function buildPointRows(tag, points, page = 0) {
  const start = page * POINTS_PER_PAGE;
  const slice = points.slice(start, start + POINTS_PER_PAGE);
  const rows = [];

  for (let i = 0; i < slice.length; i += POINTS_PER_ROW) {
    rows.push({
      buttons: slice.slice(i, i + POINTS_PER_ROW).map((p, j) => {
        const no = start + i + j + 1;
        return cbBtn(`p${no}`, pointLabel(no, p.short), `${BTN_NS}pt:${tag}:${no - 1}`);
      }),
    });
  }

  if (points.length > start + POINTS_PER_PAGE && rows.length > 0) {
    const last = rows[rows.length - 1];
    last.buttons = last.buttons.slice(0, POINTS_PER_ROW - 1);
    last.buttons.push(
      cbBtn('p-more', '更多要点…', `${BTN_NS}ptp:${tag}:${page + 1}`, 2)
    );
  }
  return rows;
}

/**
 * 按 tag 现拉一份更新日志。拿不到就当空串，交给上层走「找不到」分支——
 * 这里再抛一次错，用户看到的就只是「菜单加载失败」四个字。
 */
/**
 * 测试用的取正文钩子。
 *
 * 「点要点」「翻页」这两条分支以前只能靠真点一次才发现问题（`NL is not defined`
 * 就是这么漏出去的）。给一个可替换的入口，dry-run 就能把整条回调跑通。
 */
let loadNotesHook = null;

async function loadNotesByTag(cfg, tag) {
  if (loadNotesHook) return loadNotesHook(tag);
  try {
    const fresh = await fetchReleaseByTag(cfg.owner, cfg.repo, tag);
    return fresh?.notes ?? '';
  } catch {
    return '';
  }
}

/** 仅测试使用：替换取正文的实现，传 null 复原。 */
export function __setLoadNotesHook(fn) {
  loadNotesHook = fn;
}
/**
 * 单条原文消息下面的导航键盘。
 *
 * 点开一条就是一大段原文，没有按钮就困在那里：想翻下一条只能重新摸回原消息。
 * 所以给「上一条 / 下一条 / 要点 / 详情」四格，边界处直接不放那一格，
 * 而不是放一个点了报错的灰按钮。
 */
function buildPointNavKeyboard(tag, idx, total) {
  const rows = [];

  const nav = [];
  if (idx > 0) nav.push(cbBtn('pv-prev', '上一条', `${BTN_NS}pt:${tag}:${idx - 1}`, 2));
  if (idx + 1 < total) nav.push(cbBtn('pv-next', '下一条', `${BTN_NS}pt:${tag}:${idx + 1}`, 2));
  if (nav.length) rows.push({ buttons: nav });

  rows.push({
    buttons: [
      cbBtn('pv-list', '要点', `${BTN_NS}ptp:${tag}:${Math.floor(idx / POINTS_PER_PAGE)}`, 2),
      cbBtn('pv-show', '详情', `${BTN_NS}show:${tag}`, 2),
    ],
  });

  return { content: { rows } };
}

/** 单条要点的原文。截在 1500 字：一条通常几百字，超长多半是有人贴了整段代码。 */
function pointDetailText(tag, idx, p) {
  const head = `【${tag}】第 ${idx + 1} 条${p.sec ? ` · ${p.sec}` : ''}`;
  const body = p.detail.length > 1500 ? `${p.detail.slice(0, 1500)}…` : p.detail;
  return head + '\n' + body;
}

/** 单条要点的原文。截在 1500 字：一条通常几百字，超长多半是有人贴了整段代码。 */
/**
 * 摘要卡片：正文只放要点，一行一条，不搬原文。
 *
 * 为什么不再发原文：v1.8.2 的中文段 2000 多字，群里一大坨没人读，
 * 想细看的人还得自己翻。现在正文是清单，想看哪条点按钮拿原文。
 */
function briefMarkdown(meta, notes) {
  const points = extractPoints(notes);
  if (points.length === 0) return '';

  const lines = [
    `**DSH Go ${meta.tag}**${meta.isPrerelease ? ' · 测试版' : ' · 正式版'}`,
  ];
  if (meta.updated) lines.push(`发布 ${fmtTime(meta.updated)}`);

  let cur = null;
  for (const p of points) {
    if (p.sec && p.sec !== cur) {
      cur = p.sec;
      lines.push('', `**${cur}**`);
    }
    lines.push(`· ${p.short}`);
  }
  lines.push('', `共 ${points.length} 条，想看哪条点下面的按钮。`);
  return lines.join('\n');
}

/** 摘要的纯文本版：卡片发不出去时的最后退路。 */
function briefPlain(meta, notes) {
  const points = extractPoints(notes);
  const head = `DSH Go ${meta.tag}${meta.isPrerelease ? '（测试版）' : ''}`;
  if (points.length === 0) return head;
  return head + '\n' + points.map((p) => `· ${p.short}`).join('\n');
}

/** 把要点按钮拼到详情键盘前面。 */
function withPointButtons(keyboard, tag, points) {
  const rows = buildPointRows(tag, points, 0);
  if (rows.length === 0) return keyboard;
  const tail = keyboard?.content?.rows ?? [];
  return { content: { rows: [...rows, ...tail] } };
}

// ─────────────────── 每群渲染形态（图片 / 文字） ───────────────────

/**
 * 每个群各自一份「发送形态」，存独立文件而不是塞进 state。
 *
 * 理由：state 记的是「上次检查到哪个版本」，删了最多重发一次通知；
 * 群设置是人的决定，属性完全不同，混在一起会让「清状态」顺手把设置也清了。
 */
const SETTINGS_REL = '../../data/version-monitor-settings.json';

function settingsPath() {
  // 测试要能把它指到临时文件上去，否则跑一次 dry-run 就把真实的群设置删了
  const override = process.env.VM_SETTINGS_FILE;
  if (override) return override;
  return resolve(pluginDir || SELF_DIR, SETTINGS_REL);
}

function readSettings() {
  const s = readState(settingsPath());
  return s && typeof s.groups === 'object' && s.groups ? s : { groups: {} };
}

/** 这个群要发图还是发文字。没设置过 = 发图（插件原本的行为）。 */
function renderModeOf(groupId) {
  // 默认发文字：图要显式开。渲染要起无头浏览器，默认就不该有这个开销，
  // 而且图片消息在群里不好翻、不好复制。
  const g = readSettings().groups[String(groupId)];
  return g?.renderMode === 'image' ? 'image' : 'text';
}

function setRenderMode(groupId, mode) {
  const s = readSettings();
  const key = String(groupId);
  s.groups[key] = {
    ...(s.groups[key] ?? {}),
    renderMode: mode === 'text' ? 'text' : 'image',
    updatedAt: new Date().toISOString(),
  };
  return writeState(settingsPath(), s);
}

/**
 * 这个人能不能改本群设置。
 *
 * 官方侧的消息自带 `role`（owner/admin/member），不依赖 OneBot 就能判；
 * OneBot 侧不带，得现查成员信息——而 OneBot 掉线时那一步会失败，
 * 这时候**拒绝**而不是放行：宁可管理员改不了，也不能让任何人改。
 */
async function resolveAdmin(ctx, msg) {
  if (msg.role === 'owner' || msg.role === 'admin') {
    return { ok: true, role: msg.role, from: 'event' };
  }
  if (msg.role === 'member') {
    return { ok: false, role: 'member', from: 'event' };
  }
  if (!msg.groupId || !msg.userId) {
    return { ok: false, role: undefined, from: 'none' };
  }
  try {
    const info = await ctx.getGroupMemberInfo(String(msg.groupId), String(msg.userId));
    const role = info?.role;
    return { ok: role === 'owner' || role === 'admin', role, from: 'member-info' };
  } catch {
    return { ok: false, role: undefined, from: 'error' };
  }
}

const MODE_WORDS = {
  image: ['图片', '图', 'image', 'img', 'picture'],
  text: ['文字', '文', 'text', 'txt'],
};
/** 「艾特全体」的几种说法，含用户可能打的中英混写。 */
const MENTION_WORDS = ['艾特全体', '艾特所有人', '全体', '@全体', 'atall', 'at', 'everyone'];

/**
 * 这个群的新版本通知要不要 @全体成员。
 *
 * 默认**关**：@全体是打扰别人的动作，插件没有资格替群主决定默认打开。
 */
function mentionAllOf(groupId) {
  const g = readSettings().groups[String(groupId)];
  return g?.mentionAll === true;
}

function setMentionAll(groupId, on) {
  const s = readSettings();
  const key = String(groupId);
  s.groups[key] = {
    ...(s.groups[key] ?? {}),
    mentionAll: Boolean(on),
    updatedAt: new Date().toISOString(),
  };
  return writeState(settingsPath(), s);
}

/** 带超时的 await：OneBot 掉线时 call() 可能一直挂着，会把整轮通知拖死。 */
function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label ?? '操作'}超时 ${ms}ms`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/**
 * 发一条 @全体 提醒。
 *
 * 优先走 QQ 号通道：那条腿的 `at` 段能真 @全体，官方机器人通道平台一般不放行
 * @全体（要后台单独申请），所以只在 QQ 号不在线时退回官方写法。
 * 两条都不行也只是少一次提醒，**绝不影响版本通知本身**。
 */
async function notifyMentionAll(ctx, groupId, tag) {
  if (!mentionAllOf(groupId)) return false;
  const text = `新版本 ${tag} 已发布`;

  try {
    await withTimeout(
      ctx.sendGroupMsg(String(groupId), [
        { type: 'at', data: { qq: 'all' } },
        { type: 'text', data: { text: ` ${text}` } },
      ]),
      5000,
      '@全体（QQ 号通道）'
    );
    ctx.logger.info(`已在群 ${groupId} @全体（QQ 号通道）`);
    return true;
  } catch (e) {
    ctx.logger.warn(`@全体 走 QQ 号通道没成功：${e?.message ?? e}`);
  }

  try {
    const ack = await ctx.sendToGroup(String(groupId), `<@everyone> ${text}`);
    if (ack?.ok) {
      ctx.logger.info(`已在群 ${groupId} 尝试 @全体（官方通道）`);
      return true;
    }
    ctx.logger.warn(`官方通道 @全体 被拒：${ack?.error ?? '未知原因'}（通知本身已发，不影响）`);
  } catch (e) {
    ctx.logger.warn(`官方通道 @全体 异常：${e?.message ?? e}`);
  }
  return false;
}

/** 「版本设置」指令：不带参数看当前值，带参数改。 */
/**
 * 「版本设置」指令。
 *
 * 不带参数看全部；带参数改一项。**查看不需要权限，改动必须群主或管理员**——
 * 让普通人看得见当前状态，反而少掉一半「为什么没图」的追问。
 */
async function handleSettingsCommand(ctx, msg, arg1, arg2) {
  const gid = msg.groupId;
  const mode = renderModeOf(gid);
  const mention = mentionAllOf(gid);

  if (!arg1) {
    await ctx.reply(
      msg,
      `本群的版本消息设置\n形态：${mode === 'image' ? '图片' : '文字'}\n@全体：${mention ? '开' : '关'}` +
        '\n\n群主或管理员可以改：\n版本设置 图片\n版本设置 文字\n版本设置 艾特全体 开\n版本设置 艾特全体 关'
    );
    return;
  }

  const word = String(arg1).toLowerCase();
  const isMode = MODE_WORDS.image.includes(word) || MODE_WORDS.text.includes(word);
  const isMention = MENTION_WORDS.includes(word);

  if (!isMode && !isMention) {
    await ctx.reply(
      msg,
      `不认识「${arg1}」。能设的只有这几项：图片、文字、艾特全体。`
    );
    return;
  }

  // 只查不改：不用权限
  if (isMention && !arg2) {
    await ctx.reply(
      msg,
      `本群新版本通知${mention ? '会' : '不会'} @全体成员。\n\n改法：\n版本设置 艾特全体 开\n版本设置 艾特全体 关`
    );
    return;
  }

  const who = await resolveAdmin(ctx, msg);
  if (!who.ok) {
    const why =
      who.role === 'member'
        ? '你是普通群成员'
        : who.role === undefined
        ? '拿不到你的群内身份，协议端可能没连上'
        : `你是 ${who.role}`;
    await ctx.reply(msg, `这个设置只有群主或管理员能改（${why}）。`);
    return;
  }

  if (isMode) {
    const want = MODE_WORDS.image.includes(word) ? 'image' : 'text';
    if (!setRenderMode(gid, want)) {
      await ctx.reply(msg, '设置没写进磁盘，稍后再试一次。');
      return;
    }
    if (want === mode) {
      await ctx.reply(msg, `已经是${want === 'image' ? '图片' : '文字'}模式了，没改动。`);
      return;
    }
    await ctx.reply(
      msg,
      want === 'image'
        ? '已切到图片模式：这个群以后收到的版本消息是渲染图 + 按钮。'
        : '已切到文字模式：这个群以后收到的版本消息是文字卡片 + 按钮，不再渲染图片。'
    );
    return;
  }

  // 艾特全体
  const on = ['开', '开启', '打开', 'on', 'true', '1', '是'].includes(String(arg2).toLowerCase());
  const off = ['关', '关闭', 'off', 'false', '0', '否'].includes(String(arg2).toLowerCase());
  if (!on && !off) {
    await ctx.reply(msg, `「${arg2}」不认识，只能用「开」或「关」。`);
    return;
  }
  if (!setMentionAll(gid, on)) {
    await ctx.reply(msg, '设置没写进磁盘，稍后再试一次。');
    return;
  }
  if (on === mention) {
    await ctx.reply(msg, `@全体已经是${on ? '开' : '关'}着的了，没改动。`);
    return;
  }
  await ctx.reply(
    msg,
    on
      ? '已开启：以后这个群有新版本时，会额外 @全体成员。'
      : '已关闭：以后新版本发布不再 @全体成员。'
  );
}
function buildDetailKeyboard(owner, repo, tag, assets) {
  const rows = [];
  const pick = (ext) => assets.find((a) => a.name.toLowerCase().endsWith(ext));

  const dl = [];
  const apk = pick('.apk');
  const ipa = pick('.ipa');
  const hap = pick('.hap');
  if (apk) dl.push(linkBtn('d-apk', '安卓安装包', apk.url, 4));
  if (ipa) dl.push(linkBtn('d-ios', 'iOS 安装包', ipa.url, 4));
  if (hap) dl.push(linkBtn('d-ohos', '鸿蒙安装包', hap.url, 4));
  if (dl.length) rows.push({ buttons: dl });

  // 导航只占一行：详情页上面还要接两个要点行，多一行就可能顶到平台键盘行数上限，
  // 顶上去的表现不是少一行，而是整条消息的按钮全不显示（用户看到的就是「没有按钮」）。
  rows.push({
    buttons: [
      cbBtn('d-home', '查版本', `${BTN_NS}home`, 2),
      linkBtn('d-repo', '前往仓库', `https://github.com/${owner}/${repo}`),
      linkBtn('d-site', '官网下载', OFFICIAL_DOWNLOAD_URL),
      linkBtn('d-rel', '发布页', `https://github.com/${owner}/${repo}/releases/tag/${tag}`),
    ],
  });

  return { content: { rows } };
}

// ───────────────────────────── 检查主流程 ─────────────────────────────

/**
 * 跑一轮检查。
 *
 * @param ctx      插件上下文
 * @param cfg      已合并的配置
 * @param stateFile 状态文件绝对路径
 * @param manual   是否由群里指令触发（触发时不看「首次运行」静默，且会回报结果）
 * @returns {{notified: number, reason?: string}}
 */
async function runCheck(ctx, cfg, stateFile, manual = false) {
  const G = globalThis;

  // 互斥：上一轮还没跑完就跳过。手动查询不跳（用户点了就该给结果）。
  //
  // 这个分支**必须打日志**：静默跳过的话，看起来和「检查了但没发现新版本」
  // 完全一样，出事时无从判断监控到底有没有在工作。
  if (!manual && G[RUNNING_KEY]) {
    ctx.logger.warn('上一轮检查还没结束，本轮跳过');
    return { notified: 0, reason: '上一轮检查还没结束' };
  }
  G[RUNNING_KEY] = true;

  try {
    const { owner, repo, groupId, includePrerelease, notifyOnFirstRun, maxNotesChars } = cfg;
    const state = readState(stateFile);
    const isFirstRun = !state.lastStableTag && !state.lastPrereleaseTag;
    let notified = 0;
    let changed = false;
    // 本轮所有抓取失败原因，末尾统一上报（连续失败会自动降级，见 reportNetFail）
    const failMsgs = [];

    // ── 正式版 ──
    const stable = await fetchLatestStable(owner, repo);
    if (stable.ok) {
      const tag = String(stable.data.tag);
      if (state.lastStableTag !== tag) {
        const shouldNotify = !isFirstRun || notifyOnFirstRun || manual;
        if (shouldNotify) {
          // update.json 的 notes 本身就是 Markdown，不再压成摘要——
          // 推送出去的就是发布页上那段更新日志原文
          const md = versionCardMarkdown(
            owner,
            repo,
            {
              tag,
              title: stable.data.title,
              updated: stable.data.publishedAt,
              isPrerelease: false,
            },
            stable.data.notes,
            maxNotesChars
          );
          if (groupId) {
            // 资产拿不到（网络抖动）就只挂仓库/官网，不该让整条通知发不出去
            const assets = await fetchAssets(owner, repo, tag);
            const keyboard = buildDetailKeyboard(owner, repo, tag, assets);
            // 先发图；渲染或发图失败才退文字（内部还有 markdown → 纯文本两级降级）
            const ack = await sendVersionCard(
              ctx,
              groupId,
              { tag, title: stable.data.title, updated: stable.data.publishedAt, isPrerelease: false },
              stable.data.notes,
              keyboard,
              md,
              `DSH Go ${tag} 发布了\nhttps://github.com/${owner}/${repo}/releases/tag/${tag}`
            );
            if (ack?.ok) {
              notified++;
              ctx.logger.info(`已通知正式版 ${tag} → 群 ${groupId}`);
              await notifyMentionAll(ctx, groupId, tag);
            } else {
              ctx.logger.error(`正式版 ${tag} 通知发送失败：${ack?.error ?? '未知原因'}`);
              // 发送失败**不更新状态**，下一轮重试
              return { notified, reason: '发送失败，状态未更新' };
            }
          } else {
            ctx.logger.info(`发现正式版 ${tag}，但没配 groupId，只在日志里报`);
            ctx.logger.info(plainNotes(stable.data.notes, maxNotesChars));
          }
        } else {
          ctx.logger.info(`首次运行，记录基线正式版 ${tag}（不推送）`);
        }
        state.lastStableTag = tag;
        state.lastStableAt = stable.data.publishedAt ?? new Date().toISOString();
        changed = true;
      }
    } else {
      // 抓取失败不动状态：网络抖动不该让下一轮漏报
      failMsgs.push(`拉取最新正式版失败：${stable.error}`);
    }

    // ── 预发布 ──
    if (includePrerelease) {
      const pre = await fetchPrereleases(owner, repo);
      if (pre === null) {
        failMsgs.push('拉取 releases.atom 失败，跳过预发布检查');
      } else if (pre.length > 0) {
        const latest = pre[0];
        const tag = latest.tag;
        if (tag && state.lastPrereleaseTag !== tag) {
          const shouldNotify = !isFirstRun || notifyOnFirstRun || manual;
          if (shouldNotify && groupId) {
            // 预发布也发完整卡片：atom 里本就带 HTML 正文，转一下就有更新日志，
            // 以前只发一行标题 + 链接，等于没说这版改了什么
            const assets = await fetchAssets(owner, repo, tag);
            const notesMd = htmlToMarkdown(latest.contentHtml);
            const md = versionCardMarkdown(
              owner,
              repo,
              {
                tag,
                title: latest.title,
                updated: latest.updated,
                isPrerelease: true,
              },
              notesMd,
              maxNotesChars
            );
            const ack = await sendVersionCard(
              ctx,
              groupId,
              { tag, title: latest.title, updated: latest.updated, isPrerelease: true },
              notesMd,
              buildDetailKeyboard(owner, repo, tag, assets),
              md,
              `DSH Run ${tag} 预发布\n${latest.link ?? ''}`
            );
            if (ack?.ok) {
              notified++;
              ctx.logger.info(`已通知预发布 ${tag} → 群 ${groupId}`);
              await notifyMentionAll(ctx, groupId, tag);
            } else {
              ctx.logger.error(`预发布 ${tag} 通知发送失败：${ack?.error ?? '未知原因'}`);
            }
          } else if (!groupId) {
            ctx.logger.info(`发现预发布 ${tag}，但没配 groupId`);
          }
          // 预发布发送失败也记状态，否则每轮都重试同一条会刷屏
          state.lastPrereleaseTag = tag;
          state.lastPrereleaseAt = latest.updated ?? '';
          changed = true;
        }
      }
    }

    if (changed) {
      state.updatedAt = new Date().toISOString();
      if (!writeState(stateFile, state)) {
        ctx.logger.warn(`状态文件写入失败：${stateFile}（下一轮可能会重复通知）`);
      }
    }

    // 统一上报本轮抓取结果：全部成功则清零计数，有失败则按连续次数决定告警级别
    reportNetFail(ctx, failMsgs);

    return { notified };
  } finally {
    G[RUNNING_KEY] = false;
  }
}

/**
 * 连续网络失败计数。
 *
 * 为什么需要：这台机器访问不到 GitHub（直连无响应、api.github.com 403、镜像全不通），
 * 于是每轮检查都会失败两次，每 30 分钟就是两条 warn，一天近百条噪音 ——
 * 而它其实什么也做不了，日志里全是刷屏式的无用告警。
 *
 * 策略：前 2 次照常 warn（真要排查看得见），第 3 次明确说「之后降级」，
 * 之后一律 debug（要排查时把日志级别调到 debug 就能看到）。一旦某一轮成功，
 * 计数清零，下次真出问题又会重新警告。
 */
const NET_FAIL_KEY = Symbol.for('qqh.version-monitor.netFailStreak');

function bumpNetFail() {
  const n = (globalThis[NET_FAIL_KEY] ?? 0) + 1;
  globalThis[NET_FAIL_KEY] = n;
  return n;
}

function resetNetFail() {
  globalThis[NET_FAIL_KEY] = 0;
}

/**
 * 统一上报一轮检查里的抓取失败。
 *
 * @param msgs 本轮所有失败原因（一条或多条）
 */
function reportNetFail(ctx, msgs) {
  if (msgs.length === 0) {
    resetNetFail();
    return;
  }
  const n = bumpNetFail();
  const text = msgs.join('；');
  if (n <= 2) {
    ctx.logger.warn(text);
  } else if (n === 3) {
    ctx.logger.warn(`${text}（已连续失败 ${n} 轮，之后再失败只记 debug，不再刷屏；恢复后会自动继续）`);
  } else {
    ctx.logger.debug(`${text}（连续第 ${n} 轮，已降级）`);
  }
}

// ───────────────────────────── 配置合并 ─────────────────────────────
/**
 * 合并配置：DEFAULTS ← plugin.json defaults ← config.json 的 plugin.config。
 *
 * ctx.config 已经是「plugin.json defaults 覆盖了 config.json」之后的结果
 * （框架侧 mergeConfig 负责），所以这里只需要它盖 DEFAULTS。
 */
function resolveConfig(ctx, pluginDir) {
  const fromCtx = (ctx && typeof ctx.config === 'object' && ctx.config) || {};
  const cfg = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (fromCtx[key] !== undefined && fromCtx[key] !== null) cfg[key] = fromCtx[key];
  }
  // intervalMinutes 下限保护：配成 0 会让 setInterval 变成 1ms 空转
  const n = Number(cfg.intervalMinutes);
  cfg.intervalMinutes = Number.isFinite(n) && n >= MIN_INTERVAL_MINUTES ? n : DEFAULTS.intervalMinutes;
  cfg.groupId = String(cfg.groupId ?? '').trim();
  cfg.stateFile = resolve(pluginDir, String(cfg.stateFile ?? DEFAULTS.stateFile));
  if (!Array.isArray(cfg.commands)) cfg.commands = DEFAULTS.commands;
  return cfg;
}

// ───────────────────────────── 插件钩子 ─────────────────────────────

/** 本插件目录（用于定位状态文件）。 */
let pluginDir = '';

export async function plugin_init(ctx) {
  pluginDir = SELF_DIR;

  const cfg = resolveConfig(ctx, pluginDir);

  // 清掉上一次加载留下的定时器 —— 没有这一步，每次重载都会多一个轮询
  const old = globalThis[TIMER_KEY];
  if (old) {
    clearInterval(old);
    globalThis[TIMER_KEY] = undefined;
    ctx.logger.info('已清理上一次加载留下的定时器');
  }
  // 热重载时旧实例已经没了，互斥标志却还挂在 globalThis 上。
  // 不清掉这一轮就会被自己判成「上一轮还在跑」直接跳过，
  // 日志里只剩一行「本轮跳过」，看着像检查根本没跑起来。
  if (globalThis[RUNNING_KEY]) {
    globalThis[RUNNING_KEY] = false;
    ctx.logger.info('已清掉上一轮检查的互斥标志（热重载遗留）');
  }

  ctx.logger.info(
    `版本监控启动：${cfg.owner}/${cfg.repo} · 每 ${cfg.intervalMinutes} 分钟 · ` +
      `${cfg.groupId ? `通知群 ${cfg.groupId}` : '未配置通知群（只写日志）'} · ` +
      `预发布${cfg.includePrerelease ? '开' : '关'}`
  );

  // 启动时先跑一轮。手册上这会触发首次基线记录（不推送）。
  void runCheck(ctx, cfg, cfg.stateFile).catch((e) => {
    ctx.logger.error(`首轮检查异常：${e?.message ?? e}`);
  });

  const timer = setInterval(() => {
    void runCheck(ctx, cfg, cfg.stateFile).catch((e) => {
      ctx.logger.error(`定时检查异常：${e?.message ?? e}`);
    });
  }, cfg.intervalMinutes * 60_000);

  // unref：别让这个定时器把 Node 进程钉住不退出
  if (typeof timer.unref === 'function') timer.unref();
  globalThis[TIMER_KEY] = timer;
}

export async function plugin_cleanup(ctx) {
  const timer = globalThis[TIMER_KEY];
  if (timer) {
    clearInterval(timer);
    globalThis[TIMER_KEY] = undefined;
    ctx.logger.info('版本监控已停止');
  }
}

/**
 * 群内手动查询。
 *
 * 触发词在 cfg.commands 里。用户打「版本」就立刻查一次并回报，
 * 不用等下一个轮询周期。
 */
/**
 * 发一张菜单卡片，带三级降级。
 *
 * Markdown 只有官方腿能发（`msg_type=2`），真实账号那条腿发不了，
 * 所以失败时必须退到纯文本——菜单点不开总比一个字都不回好。
 * 中间那档是「纯文本 + 按钮」：排版没了但按钮还能点。
 */
async function sendCard(ctx, groupId, markdown, keyboard, fallbackText) {
  let ack = await ctx.sendToGroupMarkdown(groupId, markdown, keyboard);
  if (ack?.ok) return ack;

  ctx.logger.warn(`Markdown 卡片发送失败：${ack?.error ?? '未知原因'}`);
  if (fallbackText) {
    ack = await ctx.sendToGroupWithKeyboard(groupId, fallbackText, keyboard);
    if (ack?.ok) return ack;
    ctx.logger.warn(`按钮消息也失败：${ack?.error ?? '未知原因'}`);
  }
  return ctx.sendToGroup(groupId, fallbackText ?? markdown);
}

/**
 * 发一条版本卡片：**先渲染成图发图片**，渲染或发图失败才退回文字卡片。
 *
 * 三处共用（正式版通知 / 预发布通知 / 手动点详情），所以抽出来——否则「发图」
 * 那段逻辑要写三遍，将来改一处忘两处。
 *
 * 为什么要发图：更新日志动辄两三千字，QQ 的 markdown 消息会被折叠成「展开
 * 全文」，表格、代码围栏、多级列表全掉格式。渲染成图后排版由我们控制。
 *
 * @param meta         {tag, title, updated, isPrerelease}
 * @param notes        原始 markdown 更新日志（内部裁成中文段）
 * @param markdown     已经生成好的文字卡片内容（退路用，不由本函数重算）
 * @param fallbackText 连文字卡片都发不出去时的纯文本
 */
async function sendVersionCard(ctx, groupId, meta, notes, keyboard, markdown, fallbackText) {
  // 每条要点挂一个按钮，点了就发这一条的原文。
  // 放在这里而不是各调用点，通知和详情才共用同一套按钮。
  const points = extractPoints(notes);
  const kb = withPointButtons(keyboard, meta.tag, points);

  // 正文一律用摘要：原文两千多字，群里没人读得完，想细看的点按钮。
  // 摘要抽不出来（老版本说明格式太怪）才退回调用方给的原文卡片。
  const brief = briefMarkdown(meta, notes);
  const card = brief || markdown;
  const plain = brief ? briefPlain(meta, notes) : fallbackText;

  // 这个群设成文字模式就别开无头浏览器了：省一次渲染，也省一条图片消息
  if (renderModeOf(groupId) === 'text') {
    ctx.logger.info(`${meta.tag} 本群设置为文字模式，跳过渲染`);
    return await sendCard(ctx, groupId, card, kb, plain);
  }

  if (brief) {
    const png = await ctx.renderReleaseCardPng(
      {
        version: meta.tag,
        prerelease: Boolean(meta.isPrerelease),
        publishedAt: meta.updated ? fmtTime(meta.updated) : undefined,
        title: meta.title,
        // 图上画的也是摘要：原文画出来是一整屏小字，缩在群里看不清
        notes: brief,
      },
      { index: 1, total: 1 }
    );

    if (png) {
      const ack = await ctx.sendGroupImage(groupId, png, `${meta.tag}.png`, kb);
      if (ack?.ok) return ack;
      ctx.logger.warn(`${meta.tag} 更新日志图发送失败：${ack?.error ?? '未知原因'}，退回文字`);
    } else {
      ctx.logger.warn(`${meta.tag} 渲染成图失败，退回文字`);
    }
  } else {
    ctx.logger.warn(`${meta.tag} 抽不出摘要要点，发原文卡片`);
  }

  return await sendCard(ctx, groupId, card, kb, plain);
}

/** 第一级：版本类型选择。 */
async function sendHome(ctx, cfg, groupId) {
  await sendCard(
    ctx,
    groupId,
    homeMarkdown(),
    buildHomeKeyboard(cfg.owner, cfg.repo),
    'DSH Go 版本查询：想看正式版还是测试版？回复「版本」重新打开菜单。'
  );
}

/** 第二级：版本号列表。 */
async function sendList(ctx, cfg, groupId, kind, entries) {
  const label = kind === 's' ? '正式版' : '测试版';
  await sendCard(
    ctx,
    groupId,
    listMarkdown(kind, entries),
    buildListKeyboard(kind, entries),
    `${label}最近 ${entries.length} 个：\n` + entries.map((e) => e.tag).join('\n')
  );
}

/** 第三级：某个版本的更新日志。 */
async function sendDetail(ctx, cfg, groupId, entry) {
  // 列表来自 jsDelivr 时没有正文，按 tag 走镜像补一份 update.json；
  // 拉不到就显示「拿不到更新日志」，不让整条消息失败。
  //
  // 正文和资产互不依赖，必须并行：串行时最坏 18+6 秒，屏幕上就是点了没反应。
  const notesPromise = entry.body
    ? Promise.resolve(entry.body)
    : entry.contentHtml
    ? Promise.resolve(htmlToMarkdown(entry.contentHtml))
    : fetchReleaseByTag(cfg.owner, cfg.repo, entry.tag)
        .then((fresh) => {
          if (!fresh?.notes) return undefined;
          if (fresh.publishedAt && !entry.updated) entry.updated = fresh.publishedAt;
          if (fresh.title && !entry.title) entry.title = fresh.title;
          return fresh.notes;
        })
        .catch(() => undefined);

  // 资产列表拿不到就只挂仓库/官网，不让整条消息失败
  const [notes, assets] = await Promise.all([
    notesPromise,
    fetchAssets(cfg.owner, cfg.repo, entry.tag),
  ]);

  const keyboard = buildDetailKeyboard(cfg.owner, cfg.repo, entry.tag, assets);

  await sendVersionCard(
    ctx,
    groupId,
    {
      tag: entry.tag,
      title: entry.title,
      updated: entry.updated,
      isPrerelease: isPrereleaseEntry(entry) || isPrereleaseTag(entry.tag),
    },
    notes,
    keyboard,
    // 退路用的文字卡片：一个字都不回，比排版难看严重得多
    detailMarkdown(cfg.owner, cfg.repo, entry, cfg.maxNotesChars, notes),
    `${entry.tag} ${entry.title ?? ''}\nhttps://github.com/${cfg.owner}/${cfg.repo}/releases/tag/${entry.tag}`
  );
}

/**
 * 群内手动查询：打「版本」就弹出第一级菜单。
 *
 * 触发词在 cfg.commands 里，回到发问的那个群（不受 cfg.groupId 限制）。
 */
export async function plugin_onmessage(ctx, msg) {
  if (msg.kind !== 'group' || !msg.groupId) return false;
  const text = String(msg.text ?? '').trim();
  if (!text) return false;

  const cfg = resolveConfig(ctx, pluginDir || SELF_DIR);
  // 「版本设置 图片 / 文字」：只让群主与管理员改，改的是**这个群**的形态。
  // 必须在下面那道 commands 匹配之前处理，否则它会被当成无关消息直接 return false。
  const modeHit = /^\/?版本设置(?:\s+(\S+))?(?:\s+(\S+))?$/.exec(text);
  if (modeHit) {
    try {
      await handleSettingsCommand(ctx, msg, modeHit[1], modeHit[2]);
    } catch (e) {
      ctx.logger.error(`版本设置处理异常：${e?.message ?? e}`);
      await ctx.reply(msg, `设置失败：${e?.message ?? e}`);
    }
    return true;
  }
  const hit = cfg.commands.some((c) => text === c || text === `/${c}`);
  if (!hit) return false;

  await ctx.reply(msg, '正在准备版本菜单…');
  try {
    await sendHome(ctx, cfg, msg.groupId);
  } catch (e) {
    ctx.logger.error(`版本菜单发送异常：${e?.message ?? e}`);
    await ctx.sendToGroup(msg.groupId, `菜单加载失败：${e?.message ?? e}`);
  }
  return true;
}

/**
 * 处理菜单点击。
 *
 * 回执由框架统一处理（`INTERACTION_CREATE` 要求 3 秒内 PUT），这里只管发下一级。
 * 返回 true 表示这条互动归本插件处理。
 *
 * 三种 data：`vm:home` 回第一级、`vm:list:s|p` 展开列表、`vm:show:<tag>` 看详情。
 */
export async function plugin_oninteraction(ctx, it) {
  const data = String(it?.resolved?.buttonData ?? '');
  if (!data.startsWith(BTN_NS)) return false;

  // 群聊互动只给 openid，要换回群号才能发消息（查不到就明说，不猜）
  const groupOpenid = it.groupOpenid;
  if (!groupOpenid) {
    ctx.logger.warn('互动事件没有 groupOpenid，无法定位群');
    return true;
  }
  const link = ctx.resolveGroupByOpenid(groupOpenid);
  if (!link) {
    ctx.logger.warn(`群 ${groupOpenid} 还没有映射，菜单回不了话`, {
      hint: '需要该群先产生一条两路都能看到的消息来配对',
    });
    return true;
  }

  const groupId = link.groupId;
  const cfg = resolveConfig(ctx, pluginDir || SELF_DIR);
  const cmd = data.slice(BTN_NS.length);

  try {
    if (cmd === 'home') {
      await sendHome(ctx, cfg, groupId);
      return true;
    }

    if (cmd === 'list:s' || cmd === 'list:p') {
      const kind = cmd === 'list:s' ? 's' : 'p';
      const all = await fetchReleases(cfg.owner, cfg.repo);
      if (all === null) {
        await ctx.sendToGroup(groupId, '拉取 GitHub 发布列表失败，稍后再点一次。');
        return true;
      }
      const entries =
        kind === 's' ? all.filter((e) => !isPrereleaseEntry(e)) : all.filter(isPrereleaseEntry);
      if (entries.length === 0) {
        await ctx.sendToGroup(
          groupId,
          kind === 's' ? '最近没有正式版发布。' : '最近没有测试版发布。'
        );
        return true;
      }
      await sendList(ctx, cfg, groupId, kind, entries);
      return true;
    }

    if (cmd.startsWith('show:')) {
      const tag = cmd.slice('show:'.length);
      // 不拉整份列表：entry 只需要 tag，正文由 sendDetail 自己按 tag 补。
      // 以前这里先 fetchReleases 再 find，镜像下拉一次列表要 40 秒，
      // 用户点一下得干等半分钟才出图。
      await sendDetail(ctx, cfg, groupId, { tag });
      return true;
    }
    if (cmd.startsWith('pt:')) {
      // vm:pt:<tag>:<idx> —— 用户点了某条要点，发这一条的原文
      const rest = cmd.slice('pt:'.length);
      const cut = rest.lastIndexOf(':');
      const tag = rest.slice(0, cut);
      const idx = Number(rest.slice(cut + 1));
      const points = extractPoints(await loadNotesByTag(cfg, tag));
      const p = Number.isInteger(idx) ? points[idx] : undefined;
      if (!p) {
        await ctx.sendToGroup(
          groupId,
          `${tag} 的第 ${idx + 1} 条要点没找到，发布说明可能改过了。发「版本」重新打开菜单。`
        );
        return true;
      }
      const detail = pointDetailText(tag, idx, p);
      const navKb = buildPointNavKeyboard(tag, idx, points.length);
      // 原文可能带 markdown（列表、加粗），走卡片；卡片发不出去再退纯文本。
      await sendCard(ctx, groupId, detail, navKb, detail);
      return true;
    }

    if (cmd.startsWith('ptp:')) {
      // vm:ptp:<tag>:<page> —— 要点超过一页时换页
      const rest = cmd.slice('ptp:'.length);
      const cut = rest.lastIndexOf(':');
      const tag = rest.slice(0, cut);
      const page = Math.max(0, Number(rest.slice(cut + 1)) || 0);
      const points = extractPoints(await loadNotesByTag(cfg, tag));
      const start = page * POINTS_PER_PAGE;
      const slice = points.slice(start, start + POINTS_PER_PAGE);
      if (slice.length === 0) {
        await ctx.sendToGroup(groupId, `${tag} 没有更多要点了。`);
        return true;
      }
      const lines2 = slice.map((p, k) => `${start + k + 1}. ${p.short}`);
      const kb = { content: { rows: buildPointRows(tag, points, page) } };
      kb.content.rows.push({
        buttons: [cbBtn('p-back', '看版本详情', `${BTN_NS}show:${tag}`, 2)],
      });
      const range = `${start + 1}-${start + slice.length}`;
      await sendCard(
        ctx,
        groupId,
        `**${tag} 要点 ${range} / ${points.length}**\n\n` + lines2.join('\n'),
        kb,
        `${tag} 要点 ${range}：\n` + lines2.join('\n')
      );
      return true;
    }

    ctx.logger.warn(`未知的菜单指令：${cmd}`);
  } catch (e) {
    ctx.logger.error(`菜单处理异常：${e?.message ?? e}`);
    await ctx.sendToGroup(groupId, `菜单加载失败：${e?.message ?? e}`);
  }
  return true;
}

// ── 测试导出 ──
// 这几个是纯函数，单独暴露出来好让 dry-run 直接断言转换结果，
// 不必隔着 HTTP 请求和卡片拼装去猜正文是怎么变短的。
export {
  htmlToMarkdown,
  chineseOnly,
  versionCardMarkdown,
  shortTag,
  decodeEntities,
  // 抓取链路的函数也导出：这台机器访问不到 GitHub，镜像降级逻辑
  // 必须能单独验证，不能只靠肉眼看日志
  fetchLatestStable,
  fetchReleases,
  fetchReleasesViaApi,
  fetchReleasesViaJsdelivr,
  fetchReleaseByTag,
  fetchAssets,
  extractPoints,
  buildPointRows,
  pointLabel,
  briefMarkdown,
  briefPlain,
  pointDetailText,
  buildPointNavKeyboard,
  renderModeOf,
  setRenderMode,
  resolveAdmin,
  mentionAllOf,
  setMentionAll,
  notifyMentionAll,
};


/**
 * 自报设置菜单（框架的可选钩子，设置中心会来问）。
 *
 * 每项的 `say` 就是用户手打的那句话：设置中心点按钮时把它当成一条群消息交回
 * 本插件的 plugin_onmessage，所以权限判断、回执、落盘全走同一条路 ——
 * 按钮和指令不会有两套行为。
 *
 * 这里只读本地设置文件，不发网络请求：面板每打开一次就会被问一次。
 */
export function plugin_settings(ctx, groupId) {
  const gid = groupId ? String(groupId) : '';
  const mode = gid ? renderModeOf(gid) : 'text';
  const mention = gid ? mentionAllOf(gid) : false;

  return {
    summary: '盯着上游发布，有新版本就在群里通知（摘要 + 每条要点的原文按钮）',
    groups: [
      {
        name: '发送形态',
        items: [
          { label: '图片', say: '版本设置 图片', active: mode === 'image' },
          { label: '文字', say: '版本设置 文字', active: mode === 'text' },
        ],
      },
      {
        name: '新版本 @全体',
        items: [
          { label: '开', say: '版本设置 艾特全体 开', active: mention },
          { label: '关', say: '版本设置 艾特全体 关', active: !mention },
        ],
      },
      {
        name: '当前设置',
        items: [{ label: '查一查', say: '版本设置' }],
      },
    ],
  };
}

// ─────────────────────── 配置项自报（供设置中心渲染） ───────────────────────
//
// 只管 **config.json 里那几个键**；每群的发送形态和 @全体 存在
// data/version-monitor-settings.json，属于「动作 / 每群状态」，
// 用 plugin_settings 表达（点一下等于发那条指令），不在这里。
export const plugin_config_schema = [
  {
    key: 'prerelease',
    type: 'boolean',
    label: '测试版',
    default: true,
    reactive: true,
    description: '打开后连预发布版一起通知，关掉只报正式版',
  },
  {
    key: 'intervalMinutes',
    type: 'number',
    label: '检查间隔',
    default: 30,
    reactive: true,
    description: '多少分钟看一次上游发布，最小 5，0 会被纠正回 30',
  },
];
