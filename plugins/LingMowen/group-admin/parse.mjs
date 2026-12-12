/**
 * 群聊管理的纯函数层：指令解析、@ 目标提取、时长换算、模板渲染。
 *
 * 全部写成无副作用的函数，理由很实际——群里每条消息都要过这里，
 * 而真正难测的恰恰是「@ 了谁」「10分钟到底是多少秒」「没写时长该按哪个默认」
 * 这些细节。放在这里就能用 dry-run 一条条钉死，不用起真群。
 */

/** 全角转半角、去零宽、掐首尾空白。QQ 输入法很容易打出全角空格。 */
export function cleanText(text) {
  return String(text ?? '')
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/\u3000/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .trim();
}

/**
 * 去掉指令前缀。
 *
 * 空前缀表示「不带前缀也认」，此时原样返回；只认 `/` 与 `！` 这类显式符号。
 * 注意不能拿空字符串去 startsWith——那恒为真，等于把整句吃掉。
 */
export function stripPrefix(text, prefix) {
  const s = cleanText(text);
  const p = cleanText(prefix);
  if (p && s.startsWith(p)) return s.slice(p.length).trim();
  if (!p) return s.replace(/^[/!！]/, '').trim();
  return s;
}

/**
 * 从原始事件里把 @ 的 QQ 号捞出来。
 *
 * 为什么不用 `text`：OneBot 把 @ 渲染进 text 的是**昵称**，昵称可改、可重名，
 * 拿它去禁言等于猜。段里 `data.qq` 才是稳定标识。
 * `qq=all` 是 @全体，不是人，单独扔掉（要 @全体走通报那条路）。
 */
export function extractAtQqs(raw) {
  const msg = raw?.message;
  if (!Array.isArray(msg)) return [];
  const out = [];
  for (const seg of msg) {
    if (!seg || seg.type !== 'at') continue;
    const qq = String(seg.data?.qq ?? '');
    if (!qq || qq === 'all') continue;
    if (!out.includes(qq)) out.push(qq);
  }
  return out;
}

/** 这段消息是不是 @ 了全体。 */
export function hasAtAll(raw) {
  const msg = raw?.message;
  if (!Array.isArray(msg)) return false;
  return msg.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === 'all');
}

const DURATION_UNITS = [
  [/^(\d+(?:\.\d+)?)\s*(?:秒钟|秒|s|sec)$/i, 1],
  [/^(\d+(?:\.\d+)?)\s*(?:分钟|分|m|min)$/i, 60],
  [/^(\d+(?:\.\d+)?)\s*(?:小时|时|h|hour)$/i, 3600],
  [/^(\d+(?:\.\d+)?)\s*(?:天|d|day)$/i, 86400],
];

/**
 * 解析禁言时长，返回**秒**；认不出返回 null。
 *
 * 裸数字按分钟算：群管说「禁言他 10」几乎都指 10 分钟，
 * 按秒算会变成 10 秒，看起来像没禁——这个默认值是踩过之后定下来的。
 * 上限 30 天（协议端硬限制），超出直接截断而不是报错。
 */
export function parseDuration(word) {
  const s = cleanText(word);
  if (!s) return null;
  for (const [re, mul] of DURATION_UNITS) {
    const m = s.match(re);
    if (m) return clampDuration(Math.round(Number(m[1]) * mul));
  }
  if (/^\d+$/.test(s)) return clampDuration(Number(s) * 60);
  return null;
}

export function clampDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return 1;
  return Math.min(Math.round(sec), 30 * 86400);
}

/** 秒数转人话，回执里用。「600」写成「10 分钟」比「600 秒」好读。 */
export function fmtDuration(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  if (n === 0) return '0 秒';
  if (n % 86400 === 0) return `${n / 86400} 天`;
  if (n % 3600 === 0) return `${n / 3600} 小时`;
  if (n % 60 === 0) return `${n / 60} 分钟`;
  return `${n} 秒`;
}

/**
 * 把指令剩下的部分拆成「目标 + 时长 + 理由」。
 *
 * 规则：@ 过的 QQ 优先；没有 @ 就从前面的词里找纯数字当 QQ 号；
 * 时长用 parseDuration 认；剩下的原文都当理由（可以是空的）。
 * 返回 `{ targets, durationSec, reason }`，其中 `durationSec` 认不出就是 null，
 * 由调用方决定默认值——禁言和踢人需要的默认完全不同，不能在这里定死。
 */
export function parseModerationArgs(rest, raw) {
  const ats = extractAtQqs(raw);
  const words = cleanText(rest).split(/\s+/).filter(Boolean);
  const targets = [...ats];
  const leftover = [];
  let durationSec = null;

  for (const w of words) {
    // 先认 QQ 号再认时长，顺序不能反：
    // `12345` 既像 QQ 号也像「12345 分钟」的裸数字，先当时长会把人禁言三十天（上限截断）。
    if (targets.length === 0 && /^\d{5,12}$/.test(w)) {
      targets.push(w);
      continue;
    }
    const dur = parseDuration(w);
    if (dur !== null) {
      if (durationSec === null) durationSec = dur;
      continue;
    }
    leftover.push(w);
  }

  return { targets, durationSec, reason: leftover.join(' ').trim() };
}

/** 开关词。认不出返回 null，**不要**默认成 false——那样打错字会静默关掉功能。 */
const ON_WORDS = ['开', '开启', '打开', '启用', 'on', 'true', '1', '是'];
const OFF_WORDS = ['关', '关闭', '停用', '禁用', 'off', 'false', '0', '否'];

export function parseOnOff(word) {
  const s = cleanText(word).toLowerCase();
  if (ON_WORDS.includes(s)) return true;
  if (OFF_WORDS.includes(s)) return false;
  return null;
}

/**
 * 模板渲染：把 `{user}` 这类占位符换掉。
 *
 * 未知占位符原样保留，不替换成空——配置里写错一个键名时，
 * 群里看到的应该是 `{nick}` 这样显眼的残留，而不是一句悄悄少了半截的话。
 */
export function renderTemplate(tpl, vars) {
  const s = String(tpl ?? '');
  if (!s) return '';
  return s.replace(/\{(\w+)\}/g, (whole, key) => {
    if (Object.prototype.hasOwnProperty.call(vars ?? {}, key)) return String(vars[key] ?? '');
    return whole;
  });
}

/** 数字转中文整点说法，报时用。 */
export function hourText(hour) {
  const n = Math.max(0, Math.min(23, Math.round(Number(hour) || 0)));
  const names = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  if (n <= 10) return names[n];
  if (n < 20) return `十${names[n - 10]}`;
  return `二十${n === 20 ? '' : names[n - 20]}`;
}
