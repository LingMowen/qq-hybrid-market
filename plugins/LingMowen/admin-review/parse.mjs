/**
 * 入群审核插件的「纯函数层」。
 *
 * 这里刻意不碰 ctx、不碰网络、不碰定时器：指令怎么解析、列表怎么排版、
 * 黑名单和关键词怎么匹配，全部是字符串进字符串出的纯函数。
 * 好处是 dry-run.mjs 可以拿一堆假输入把边界情况跑穿，
 * 而不必启动框架、不必碰真实 QQ 账号，也不必真的去处理线上那几条申请。
 *
 * index.mjs 只负责「拿 ctx 干活」：查队列、调 setGroupAddRequest、发私聊。
 */

// ─────────────────────────── 文本归一化 ───────────────────────────

/**
 * 全角转半角。
 *
 * 中文输入法下管理员打出来的是「／审核　同意　３」——全角斜杠、全角空格、
 * 全角数字。不归一化的话 `3` 和 `３` 是两个字符串，序号永远解析不出来。
 */
function toHalfWidth(ch) {
  const code = ch.charCodeAt(0);
  if (code === 0x3000) return ' ';
  if (code >= 0xff01 && code <= 0xff5e) return String.fromCharCode(code - 0xfee0);
  return ch;
}

/** 归一化：全角→半角、各种空白折成一个空格、去首尾空白。 */
export function normalizeText(input) {
  const s = String(input ?? '');
  let out = '';
  for (const ch of s) out += toHalfWidth(ch);
  return out.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * 去掉一个词前面的装饰符号。
 *
 * 只处理「前缀」，不处理正文：`3` 前面的 `#` 要去掉，
 * 但黑名单指令里的 `+123456` / `-123456` 的加减号必须留给解析器自己看，
 * 所以黑名单那几个 token 不经过这个函数。
 */
function stripMarks(token) {
  return String(token ?? '').replace(/^[\s:：,，。.、/\\#!！\-—_]+/, '');
}

// ─────────────────────────── 配置读取 ───────────────────────────

/**
 * 把「逗号分隔字符串」或数组统一成字符串数组。
 * plugin.json 里写字符串最省事，用户覆盖时写成数组也要能认。
 */
export function toList(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v ?? '').trim()).filter(Boolean);
  }
  if (typeof value !== 'string') return [];
  return value
    .split(/[,，、;；\s]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

/** 读布尔配置：兼容 true / "true" / 1 / "开"，其余回退。 */
export function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on', '开'].includes(v)) return true;
    if (['false', '0', 'no', 'off', '关'].includes(v)) return false;
  }
  return fallback;
}

/** 读数字配置：非法值（空串、NaN、负数）回退，避免把上限算成 0 把列表清空。 */
export function toNumber(value, fallback) {
  const n =
    typeof value === 'number'
      ? value
      : Number.parseFloat(String(value ?? '').replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

// ─────────────────────────── 指令解析 ───────────────────────────

/** 指令头。前两个是主用法，后两个是给不习惯中文指令的人留的别名。 */
const HEAD_WORDS = ['审核', 'review', '审查', '入群审核'];

/**
 * 动作词表。
 *
 * 每个动作给足同义词：管理员在慌乱时打的是「通过」「放行」，
 * 在手机上打的是「同意」，打英文的时候是 approve。认不出来就等于没这个功能。
 */
const ACTIONS = {
  approve: ['同意', '批准', '通过', '放行', 'approve', 'ok', 'yes', 'y', 'a'],
  reject: ['拒绝', '驳回', '拒', 'reject', 'no', 'n', 'r'],
  list: ['列表', '队列', '待审', 'list', 'ls'],
  refresh: ['刷新', '重新拉取', 'refresh', 'reload'],
  show: ['详情', 'info', 'show'],
  help: ['帮助', '用法', 'help', '?', '-h', '--help'],
  stats: ['状态', '统计', 'status', 'stats'],
  blacklist: ['黑名单', '拉黑', 'blacklist', 'bl'],
};

/**
 * 解析一条审核指令。
 *
 * @param {string} rawText 原始消息正文
 * @param {{prefix?: string}} [options] prefix = plugin.json 里配的指令前缀，空串表示不要求前缀
 * @returns {{
 *   kind: 'none'|'list'|'refresh'|'show'|'approve'|'reject'|'blacklist'|'stats'|'help'|'invalid',
 *   index?: number,
 *   reason?: string,
 *   blacklistOp?: 'add'|'remove'|'list',
 *   userIds?: string[],
 *   code?: string,
 *   detail?: string
 * }}
 *
 * 返回 `{kind:'none'}` 表示「这不是审核指令」，调用方必须把消息交回框架，
 * 不能因为群里有人聊天就抢着回一句。这是插件之间不打架的前提。
 */
export function parseReviewCommand(rawText, options = {}) {
  const prefix = String(options.prefix ?? '').trim();
  const text = normalizeText(rawText);
  if (!text) return { kind: 'none' };

  let body = text;
  if (prefix) {
    if (!body.startsWith(prefix)) return { kind: 'none' };
    body = body.slice(prefix.length).trim();
  }
  if (!body) return { kind: 'invalid', code: 'missing-action' };

  // 拆指令头与后续参数。注意 `/审核同意3` 这种不留空格的写法也要认。
  const spaceAt = body.search(/\s/);
  let head = spaceAt === -1 ? body : body.slice(0, spaceAt);
  let tail = spaceAt === -1 ? '' : body.slice(spaceAt + 1).trim();

  const bareHead = stripMarks(head).toLowerCase();
  let matched = HEAD_WORDS.find((w) => bareHead === w.toLowerCase());

  if (!matched) {
    for (const w of HEAD_WORDS) {
      const lower = w.toLowerCase();
      if (bareHead.startsWith(lower) && bareHead.length > lower.length) {
        matched = w;
        // bareHead 已经去过前缀符号，切掉指令头剩下的就是参数
        tail = `${bareHead.slice(lower.length)} ${tail}`.trim();
        break;
      }
    }
  }
  if (!matched) return { kind: 'none' };

  const tokens = tail ? tail.split(' ').filter(Boolean) : [];
  if (!tokens.length) return { kind: 'list' };

  const first = stripMarks(tokens[0]).toLowerCase();
  if (!first) return { kind: 'invalid', code: 'unknown-action', detail: tokens[0] };

  // `审核同意3`：动作词和序号粘在一起（手机输入法常把空格吞掉）。
  // 先在首 token 上试着把「动作词 + 序号」切开，切不开再走下面的精确匹配。
  const glued = splitGluedAction(first);
  if (glued) return parseWithIndex([glued.rest, ...tokens.slice(1)], glued.kind);

  if (ACTIONS.help.includes(first)) return { kind: 'help' };
  if (ACTIONS.stats.includes(first)) return { kind: 'stats' };
  if (ACTIONS.blacklist.includes(first)) return parseBlacklist(tokens.slice(1));
  if (ACTIONS.refresh.includes(first)) return { kind: 'refresh' };
  if (ACTIONS.list.includes(first)) return { kind: 'list' };
  if (ACTIONS.approve.includes(first)) return parseWithIndex(tokens.slice(1), 'approve');
  if (ACTIONS.reject.includes(first)) return parseWithIndex(tokens.slice(1), 'reject');
  if (ACTIONS.show.includes(first)) return parseWithIndex(tokens.slice(1), 'show');

  // `/审核 3`：看第 3 条的详情。刻意**不**把它当成「同意 3」——
  // 少打一个字就放一个人进群，这种误判代价太高。
  if (/^\d+$/.test(first)) {
    const index = Number.parseInt(first, 10);
    return { kind: 'show', index };
  }

  return { kind: 'invalid', code: 'unknown-action', detail: tokens[0] };
}

/**
 * 把粘在一起的动作词和序号切开。
 *
 * `审核同意3`、`审核 批准2`、`review reject7` 这类写法在手机上很常见。
 * 只认「动作词 + 纯序号」：`同意吧` 不算，避免把口头禅当指令。
 */
function splitGluedAction(head) {
  const words = [
    ...ACTIONS.approve.map((w) => ({ w, kind: 'approve' })),
    ...ACTIONS.reject.map((w) => ({ w, kind: 'reject' })),
  ].sort((a, b) => b.w.length - a.w.length); // 长的先试，避免「拒」抢了「拒绝」

  for (const { w, kind } of words) {
    if (!head.startsWith(w)) continue;
    const rest = head.slice(w.length);
    if (!rest) continue;
    if (/^\d+$/.test(rest)) return { kind, rest };
  }
  return null;
}

/** 解析「同意 / 拒绝 / 详情 + 序号 + 理由」。 */
function parseWithIndex(tokens, kind) {
  if (!tokens.length) return { kind: 'invalid', code: 'missing-index', detail: kind };

  // 首 token 可能是纯序号，也可能把序号和理由粘在一起（`拒绝 3：广告`、`拒绝3:广告`）。
  const head = stripMarks(tokens[0]);
  const inline = head.match(/^(\d+)\s*[:：,，、.。\-—]+\s*(.*)$/);
  const digits = inline ? inline[1] : head;
  if (!/^\d+$/.test(digits)) return { kind: 'invalid', code: 'bad-index', detail: tokens[0] };

  const index = Number.parseInt(digits, 10);
  if (!Number.isInteger(index) || index < 1) {
    return { kind: 'invalid', code: 'bad-index', detail: tokens[0] };
  }

  // 理由可能是多段：`/审核 拒绝 3 广告 刷屏` → 「广告 刷屏」。
  // 冒号开头的写法（`拒绝 3：广告`）上面已经切成 inline 了，这里再兜一层，
  // 因为管理员也常敲「拒绝 3 : 广告」这种带空格的。
  const restTokens = inline ? [inline[2], ...tokens.slice(1)] : tokens.slice(1);
  const reason = String(restTokens.join(' '))
    .replace(/^[\s:：,，、\-—]+/, '')
    .replace(/\s+/g, ' ')
    .trim();

  return { kind, index, reason };
}

/** 解析黑名单子指令：列表 / +QQ / -QQ。 */
function parseBlacklist(tokens) {
  if (!tokens.length) return { kind: 'blacklist', blacklistOp: 'list', userIds: [] };

  const opToken = tokens[0];
  let op = null;
  if (opToken.startsWith('+') || ['加', '添加', '加入'].includes(opToken)) op = 'add';
  else if (opToken.startsWith('-') || ['减', '删除', '移除', '取消'].includes(opToken)) op = 'remove';
  else if (/^(list|列表|查看|ls)$/i.test(opToken)) op = 'list';

  if (!op) return { kind: 'invalid', code: 'bad-blacklist-op', detail: opToken };
  if (op === 'list') return { kind: 'blacklist', blacklistOp: 'list', userIds: [] };

  // `+123` 和 `+ 123` 都要吃；也允许一次写多个号（现场处置常要连着拉黑一串）。
  const restTokens = [opToken.replace(/^[+-]/, ''), ...tokens.slice(1)].filter(Boolean);
  const ids = restTokens
    .join(',')
    .split(/[,，、;；\s]+/)
    .map((s) => s.replace(/[^\d]/g, ''))
    .filter((s) => /^\d{5,12}$/.test(s));

  if (!ids.length) return { kind: 'invalid', code: 'no-user-id', detail: opToken };

  return { kind: 'blacklist', blacklistOp: op, userIds: ids };
}

// ─────────────────────────── 黑名单 / 关键词匹配 ───────────────────────────

/** 申请类型的中文名。 */
export function typeLabel(subType) {
  return subType === 'invite' ? '入群邀请' : '入群申请';
}

/**
 * 判断一条申请是否命中黑名单或附言关键词。
 *
 * 关键词匹配用小写比较：广告里的「QQ」「Vx」大小写很随意，
 * 配置里写 qq 就应该连 QQ 一起挡住。
 *
 * @returns {{hit: boolean, reason: string}} reason 直接拿去拼日志和回执，
 *          所以要写成「黑名单用户 123456」这种管理员一眼能懂的话。
 */
export function matchFilter(entry, blacklist, keywords, aliases = []) {
  // 命中原因要**列全**：一个人可能既在黑名单里、附言又带关键词。
  // 只报第一条会误导管理员——照着提示把号移出黑名单，再点同意还是被挡，
  // 然后得回头翻配置才发现关键词也命中了。
  const reasons = [];

  const bl = blacklist instanceof Set ? blacklist : new Set(toList(blacklist));

  // 候选标识：原始值 + （仅当它本身就是纯数字时）它自己 + 调用方补的别名。
  //
  // 这里以前写的是 `String(entry.userId).replace(/\D/g,'')`——把非数字全删掉。
  // 对 QQ 号没影响（本来就是数字），但 openid 是十六进制串
  // （如 B57B86BCB83230DD07A7B63D481B6961），删掉 A-F 之后剩一串
  // 毫不相干的数字：既命不中黑名单，又可能正好撞上别人的 QQ 号把人误拦。
  // 所以只在「原值本来就是纯数字」时才做这层归一，其余一律原样比。
  const raw = String(entry?.userId ?? '').trim();
  const candidates = new Set();
  if (raw) {
    candidates.add(raw);
    if (/^\d+$/.test(raw)) candidates.add(raw);
  }
  for (const a of Array.isArray(aliases) ? aliases : [aliases]) {
    const v = String(a ?? '').trim();
    if (v) candidates.add(v);
  }

  let hitId = '';
  for (const c of candidates) {
    if (bl.has(c)) { hitId = c; break; }
  }
  if (hitId) reasons.push(`黑名单用户 ${hitId}`);

  const comment = String(entry?.comment ?? '');
  const kws = Array.isArray(keywords) ? keywords : toList(keywords);
  if (comment && kws.length) {
    const lower = comment.toLowerCase();
    for (const kw of kws) {
      const k = String(kw ?? '').trim();
      if (k && lower.includes(k.toLowerCase())) {
        reasons.push(`附言命中关键词「${k}」`);
        break; // 关键词只报第一个，报一串对判断没帮助
      }
    }
  }

  return reasons.length
    ? { hit: true, reason: reasons.join('；'), reasons }
    : { hit: false, reason: '', reasons: [] };
}

// ─────────────────────────── 排版 ───────────────────────────

/** 指令显示名：配了前缀就带前缀，没配默认显示「/审核」（不带前缀也能触发）。 */
function commandLabel(prefix) {
  return `${String(prefix ?? '').trim() || '/'}审核`;
}

/** 把昵称里可能的换行压掉，免得一条昵称把列表排版撕开。 */
function oneLine(s, max = 80) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * 待审列表正文。
 *
 * 序号用的是 `entries` 里的**原始位置**（1 起），已处理的条目只是不显示，
 * 不会让后面的序号往前挤——否则管理员看着「3」按下同意，
 * 实际批的却是刷新后挪到 3 号的另一个人。
 *
 * @param {Array<object>} entries 快照里的申请列表（可能带 _handled 标记）
 * @param {{groupId?: string, groupName?: string, max?: number, blacklist?: Set<string>|string[],
 *          keywords?: string[], prefix?: string, other?: number, unknown?: number,
 *          cached?: boolean, ttlSec?: number}} [opts]
 */
export function formatPendingList(entries, opts = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : 20;
  const label = commandLabel(opts.prefix);

  const pending = [];
  let handled = 0;
  list.forEach((e, i) => {
    if (!e || typeof e !== 'object') return;
    if (e._handled) {
      handled += 1;
      return;
    }
    pending.push({ entry: e, no: i + 1 });
  });

  const where = oneLine(opts.groupName || opts.groupId || '本群', 30);
  const lines = [`【入群审核 · ${where} · 待审 ${pending.length} 条】`];

  if (!pending.length) {
    lines.push('');
    lines.push(handled ? `本次会话已处理 ${handled} 条。` : '队列里没有待审申请。');
    if (opts.other) lines.push(`另有 ${opts.other} 条申请属于其它群，已略过。`);
    if (opts.unknown) lines.push(`另有 ${opts.unknown} 条申请缺少群号，未纳入。`);
    lines.push(`输入「${label} 刷新」重新拉取队列。`);
    return lines.join('\n');
  }

  lines.push('');
  for (const { entry, no } of pending.slice(0, max)) {
    const nickname = oneLine(entry.nickname, 30) || '（无昵称）';
    const userId = String(entry.userId ?? '').trim() || '未知';
    const hit = matchFilter(entry, opts.blacklist, opts.keywords);
    lines.push(`${no}. ${nickname}（QQ ${userId}）· ${typeLabel(entry.subType)}${hit.hit ? ` ⛔ ${hit.reason}` : ''}`);

    const comment = oneLine(entry.comment, 80);
    if (comment) lines.push(`   附言：${comment}`);
  }

  lines.push('');
  if (pending.length > max) {
    lines.push(`只显示前 ${max} 条，还有 ${pending.length - max} 条未显示（调 maxListCount 或先处理前面的）。`);
  }
  if (handled) lines.push(`本次会话已处理 ${handled} 条，不再列出。`);
  if (opts.other) lines.push(`另有 ${opts.other} 条申请属于其它群，已略过。`);
  if (opts.unknown) lines.push(`另有 ${opts.unknown} 条申请缺少群号，未纳入。`);
  if (opts.cached) {
    const ttl = Number.isFinite(opts.ttlSec) ? `，${opts.ttlSec} 秒内有效` : '';
    lines.push(`（队列读自缓存${ttl}；要看最新用「${label} 刷新」）`);
  }
  lines.push(`指令：${label} 同意 序号 · ${label} 拒绝 序号 理由 · ${label} 序号 看详情`);
  return lines.join('\n');
}

/**
 * 单条申请详情正文。
 *
 * 刻意**不**打印 flag 原文：它是服务端签发的处理凭据，
 * 贴到群里等于把「谁都能拿它去处理这条申请」的机会公开了。
 * 只告诉管理员「凭据是否有效」，够判断能不能操作了。
 */
export function formatEntryDetail(entry, no, opts = {}) {
  const e = entry ?? {};
  const label = commandLabel(opts.prefix);
  const hit = matchFilter(e, opts.blacklist, opts.keywords);

  const lines = [
    `【第 ${no} 条 · ${typeLabel(e.subType)}】`,
    `昵称：${oneLine(e.nickname, 40) || '（无昵称）'}`,
    `QQ：${String(e.userId ?? '').trim() || '未知'}`,
    `附言：${oneLine(e.comment, 120) || '（无）'}`,
    `群：${oneLine(e.groupName || e.groupId || '未知', 40)}`,
    `申请编号：${String(e.request ?? '').trim() || '未知'}`,
    `处理凭据：${String(e.flag ?? '').trim() ? '有效（服务端签发）' : '缺失，无法处理'}`,
  ];

  if (hit.hit) lines.push(`⛔ ${hit.reason}：不能直接同意。`);
  lines.push('');
  lines.push(`同意：${label} 同意 ${no}`);
  lines.push(`拒绝：${label} 拒绝 ${no} 理由`);
  return lines.join('\n');
}
