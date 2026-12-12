/**
 * 群聊管理插件（group-admin）。
 *
 * ## 它能做什么，依据是什么
 *
 * 一套指令族（禁言 / 解禁 / 全体禁言 / 踢人 / 设管 / 撤管 / 群名片 / 头衔 / 改名 / 撤回 / 统计 / 记录 / 开关 / 群发）
 * 加 28 项按群开关的自动动作。
 *
 * ### 两条腿的分工，必须说清楚
 *
 * 本框架有两个来源：`official`（官方机器人）与 `onebot`（普通 QQ 号）。
 * - **群管动作**（禁言、踢人、设管、改名、头衔、撤回消息）**只能走 onebot**，
 *   官方机器人没有这些接口。onebot 那条腿不在线时，指令会失败——插件会
 *   把「普通 QQ 号那条腿没连上」原话回给管理员，而不是假装成功。
 * - **发消息**两条腿都能。事件类功能（入群、退群、禁言通知）**只有 onebot 有**，
 *   因为 `UnifiedNotice.origin` 只可能是 `'onebot'`（官方侧不推 notice）。
 *   所以「官方机器人在线、OneBot 掉线」时，入群欢迎这类功能是**静默不触发**的，
 *   不是配置没生效。这一点写进回执，省得反复排查。
 *
 * ### 做不到的，如实标注
 *
 * `DEGRADED` 里列了需要外部服务的项（图片鉴黄、视频解析、伪造聊天配图等）。
 * 它们的开关存在，打开后回执会说明「本项需要外部服务，当前未接入」，
 * **不假装已实现**。理由：假装实现了，群里试一次没反应才是最伤信任的。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanText,
  stripPrefix,
  extractAtQqs,
  parseDuration,
  fmtDuration,
  parseModerationArgs,
  parseOnOff,
  renderTemplate,
  hourText,
} from './parse.mjs';

const SELF_DIR = dirname(fileURLToPath(import.meta.url));

/** 每群覆盖与黑名单落这里；`VM_*_FILE` 同款做法，测试用环境变量指向临时文件。 */
const SETTINGS_REL = '../../data/group-admin-settings.json';
const STATS_REL = '../../data/group-admin-stats.json';

/**
 * 定时器句柄挂在 globalThis 上，不放模块级变量。
 *
 * 为什么：热重载会用**新模块实例**替换旧的，模块级变量跟着重置成空，
 * 于是旧实例那个 interval 既清不掉也看不见——每改一次代码就多一个报时器，
 * 改十次群里整点会响十遍。挂 globalThis 才能跨实例把它揪出来清掉。
 */
let running = false;

/** 运行时状态，全内存：重启就重来，长期配置在 plugin.json 与 settings 文件里。 */
const state = {
  messages: new Map(), // groupId → [{id,userId,nickname,text,at}]
  speak: new Map(), // groupId → Map<senderKey,{count,lastAt}>
  flood: new Map(), // groupId → Map<senderKey,[ts,...]>
  recallWindow: new Map(), // messageId → {groupId, at} 机器人自己发过的消息，用于「撤回」
  joinedAt: new Map(), // groupId:userId → ts
  /** 每个群最后说话的人。机器人回他的话就算「他的」，撤回指令靠这个认领。 */
  lastTrigger: new Map(),
};

/** 需要外部服务的项：开关照存，但打开时明确说做不到。 */
const DEGRADED = {
  imageNsfw: '图片鉴黄要外部模型服务（本地跑不动、云端要 key），当前未接入',
  videoParse: '视频解析要第三方解析接口，当前未接入',
  fakeChat: '伪造聊天要生成图片，本插件不画图，当前未接入',
  emojiMake: '表情制作要图像处理，本插件不做图，当前未接入',
  imgToLink: '图转直链要图床，当前未接入',
  qa: '问答系统要知识库与检索，当前未接入',
  vestMode: '马甲系统要一张「马甲 ↔ 真身」表与自动改名，配置面太大，当前未实现',
  joinVerify: '入群验证要一次性口令与超时踢人，当前只做入群私聊提示',
};

/**
 * 功能项：键 → 中文名 + 一句说明。
 * 顺序就是设置面板里的顺序，按「进群 → 日常 → 安全 → 数据」排，不要按字母。
 */
const FEATURES = [
  // ── 进群相关（8）──
  ['welcome', '入群欢迎', '有人进群时发欢迎语', 'join'],
  ['leaveNotify', '退群通知', '有人退群时发一条', 'join'],
  ['leaveBlacklist', '退群拉黑', '退群的人记进本群黑名单', 'join'],
  ['blacklistGuard', '黑白名单', '名单里的人进群就被移出', 'join'],
  ['joinReview', '入群审核', '入群申请转人工（与 admin-review 重叠，通常只开一个）', 'join'],
  ['joinPrivate', '入群私聊', '新人进群后私聊一句群规', 'join'],
  ['inviteStat', '邀人统计', '记下谁邀请进的人', 'join'],
  ['selfTitle', '自助头衔', '成员可给自己设专属头衔', 'join'],
  // ── 安全相关（6）──
  ['bannedWords', '违禁检测', '命中屏蔽词就撤回并警告', 'safe'],
  ['advancedCheck', '进阶检测', '链接、二维码、超长转发的组合判定', 'safe'],
  ['floodCheck', '刷屏检测', '短时间连发就禁言', 'safe'],
  ['denyRedPacket', '禁发红包', '检测到红包消息就处理', 'safe'],
  ['adminMode', '管理模式', '只允许管理员发言', 'safe'],
  ['muteFreeVerify', '禁言免验', '管理员不受刷屏与违禁检测影响', 'safe'],
  // ── 数据与提醒（6）──
  ['speakStat', '发言统计', '按人累计发言条数', 'data'],
  ['msgLog', '消息记录', '保留最近 N 条，供「记录」指令查', 'data'],
  ['quickRecall', '快捷撤回', '发「撤回」可撤机器人刚发的那条', 'data'],
  ['notifyDisabled', '禁用通知', '机器人自己被禁言时提示管理员', 'data'],
  ['hourlyChime', '整点报时', '每到整点发一句', 'data'],
  ['keepFire', '群聊续火', '按 cron 定时发一句，防止群沉寂', 'data'],
  // ── 全局事件（5）：不按「群内动作」算，是通道层面的通知 ──
  ['reqJoin', '入群申请', '有人申请进群时在群里提示管理员', 'global'],
  ['reqInvite', '邀群申请', '有人邀请机器人进群时提示', 'global'],
  ['friendAdd', '好友添加', '有人加机器人好友时提示', 'global'],
  ['pokeReply', '被戳回复', '被戳一戳时回一句', 'global'],
  ['uploadNotify', '文件上传', '群文件上传时提示', 'global'],
  // ── 需要外部服务（8）──
  ['videoParse', '视频解析', '需要第三方解析接口（未接入）', 'broken'],
  ['qa', '问答系统', '需要知识库（未接入）', 'broken'],
  ['joinVerify', '入群验证', '需要口令与超时（未实现）', 'broken'],
  ['vestMode', '马甲系统', '需要马甲表（未实现）', 'broken'],
  ['emojiMake', '表情制作', '需要图像处理（未接入）', 'broken'],
  ['imageNsfw', '图片鉴黄', '需要外部模型（未接入）', 'broken'],
  ['fakeChat', '伪造聊天', '需要生成图片（未接入）', 'broken'],
  ['imgToLink', '图转连接', '需要图床（未接入）', 'broken'],
];

/** 功能键别名：群里说人话也能开。值是 FEATURES 的键。 */
const FEATURE_ALIASES = new Map([
  ['欢迎', 'welcome'],
  ['入群欢迎', 'welcome'],
  ['退群通知', 'leaveNotify'],
  ['退群', 'leaveNotify'],
  ['拉黑', 'leaveBlacklist'],
  ['违禁', 'bannedWords'],
  ['违禁检测', 'bannedWords'],
  ['刷屏', 'floodCheck'],
  ['刷屏检测', 'floodCheck'],
  ['红包', 'denyRedPacket'],
  ['禁发红包', 'denyRedPacket'],
  ['管理', 'adminMode'],
  ['管理模式', 'adminMode'],
  ['统计', 'speakStat'],
  ['发言统计', 'speakStat'],
  ['记录', 'msgLog'],
  ['消息记录', 'msgLog'],
  ['撤回', 'quickRecall'],
  ['快捷撤回', 'quickRecall'],
  ['报时', 'hourlyChime'],
  ['整点报时', 'hourlyChime'],
  ['续火', 'keepFire'],
  ['群聊续火', 'keepFire'],
  ['头衔', 'selfTitle'],
  ['自助头衔', 'selfTitle'],
  ['邀人', 'inviteStat'],
  ['私聊', 'joinPrivate'],
  ['鉴黄', 'imageNsfw'],
  ['图片鉴黄', 'imageNsfw'],
  ['视频', 'videoParse'],
  ['视频解析', 'videoParse'],
  ['伪造', 'fakeChat'],
  ['伪造聊天', 'fakeChat'],
  ['表情', 'emojiMake'],
  ['表情制作', 'emojiMake'],
  ['图转', 'imgToLink'],
  ['图转连接', 'imgToLink'],
  ['问答', 'qa'],
  ['问答系统', 'qa'],
  ['马甲', 'vestMode'],
  ['马甲系统', 'vestMode'],
  ['验证', 'joinVerify'],
  ['入群验证', 'joinVerify'],
  // 注意：功能开关叫 blacklistGuard，名单本身叫 blacklist。
  // 两者同名会让 `groupValue('blacklist')` 返回那个数组——数组永远 truthy，
  // 于是「开关关着」也会拦人（踩过一次）。
  ['名单', 'blacklistGuard'],
  ['黑名单', 'blacklistGuard'],
  ['申请', 'reqJoin'],
  ['进群申请', 'reqJoin'],
  ['邀群', 'reqInvite'],
  ['好友', 'friendAdd'],
  ['戳', 'pokeReply'],
  ['文件', 'uploadNotify'],
]);

// ─────────────────────────── 配置 ───────────────────────────

function settingsPath() {
  const fromEnv = cleanText(process.env.GROUP_ADMIN_SETTINGS_FILE);
  if (fromEnv) return fromEnv;
  return resolve(SELF_DIR, SETTINGS_REL);
}

function statsPath() {
  const fromEnv = cleanText(process.env.GROUP_ADMIN_STATS_FILE);
  if (fromEnv) return fromEnv;
  return resolve(SELF_DIR, STATS_REL);
}

function readJson(path, fallback) {
  try {
    if (!existsSync(path)) return fallback;
    const raw = readFileSync(path, 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : fallback;
  } catch {
    return fallback;
  }
}

let settingsCache = null;

function readSettings() {
  if (settingsCache) return settingsCache;
  const obj = readJson(settingsPath(), { groups: {} });
  if (!obj.groups || typeof obj.groups !== 'object') obj.groups = {};
  settingsCache = obj;
  return obj;
}

function saveSettings(ctx) {
  const obj = readSettings();
  try {
    const p = settingsPath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
    return true;
  } catch (e) {
    ctx?.logger?.warn?.(`群管设置写盘失败：${e?.message ?? e}`);
    return false;
  }
}

/** 仓库层的配置：plugin.json defaults + 用户 config。每群覆盖另算。 */
function resolveConfig(ctx) {
  const cfg = ctx?.config ?? {};
  return cfg && typeof cfg === 'object' ? cfg : {};
}

/** 取某群的有效值：群覆盖 > 全局配置。 */
function groupValue(ctx, groupId, key) {
  const g = readSettings().groups[String(groupId)] ?? {};
  if (Object.prototype.hasOwnProperty.call(g, key)) return g[key];
  return resolveConfig(ctx)[key];
}

function setGroupValue(ctx, groupId, key, value) {
  const s = readSettings();
  const gid = String(groupId);
  if (!s.groups[gid]) s.groups[gid] = {};
  s.groups[gid][key] = value;
  return saveSettings(ctx);
}

/** 本群黑名单（退群拉黑用）。 */
function blacklistOf(groupId) {
  const g = readSettings().groups[String(groupId)] ?? {};
  return Array.isArray(g.blacklist) ? g.blacklist : [];
}

function addBlacklist(ctx, groupId, userId) {
  const s = readSettings();
  const gid = String(groupId);
  if (!s.groups[gid]) s.groups[gid] = {};
  const list = Array.isArray(s.groups[gid].blacklist) ? s.groups[gid].blacklist : [];
  if (!list.includes(String(userId))) list.push(String(userId));
  s.groups[gid].blacklist = list;
  return saveSettings(ctx);
}

/** 发言统计落盘（重启不丢）。节流：最多每 30 秒写一次。 */
let statsDirtyAt = 0;

function flushStats(ctx, force = false) {
  const now = Date.now();
  if (!force && now - statsDirtyAt < 30_000) return;
  statsDirtyAt = now;
  const out = {};
  for (const [gid, map] of state.speak) {
    const row = {};
    for (const [k, v] of map) row[k] = v;
    out[gid] = row;
  }
  try {
    const p = statsPath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ speak: out, savedAt: now }, null, 2), 'utf8');
  } catch (e) {
    ctx?.logger?.warn?.(`群管统计写盘失败：${e?.message ?? e}`);
  }
}

function restoreStats() {
  const obj = readJson(statsPath(), null);
  if (!obj?.speak || typeof obj.speak !== 'object') return;
  for (const [gid, row] of Object.entries(obj.speak)) {
    if (!row || typeof row !== 'object') continue;
    const map = new Map();
    for (const [k, v] of Object.entries(row)) {
      if (v && typeof v === 'object') map.set(String(k), { count: Number(v.count) || 0, lastAt: Number(v.lastAt) || 0 });
    }
    state.speak.set(String(gid), map);
  }
}

// ─────────────────────────── 权限 ───────────────────────────

/**
 * 判管理员。
 *
 * 三处来源依次试：`msg.role`（官方侧会给）→ 配置里的额外管理员名单 → 现查群成员。
 * **查不到一律按不是管理员**：群管动作会踢人、禁言，误放行的代价远大于误拒。
 */
export async function resolveAdmin(ctx, msg) {
  if (!msg) return false;
  const cfg = resolveConfig(ctx);
  const extra = Array.isArray(cfg.adminUsers) ? cfg.adminUsers.map(String) : [];
  const ids = [msg.userId, msg.senderKey].filter(Boolean).map(String);
  if (ids.some((id) => extra.includes(id))) return true;

  if (msg.role === 'owner' || msg.role === 'admin') return true;
  if (msg.role === 'member') return false;

  const groupId = String(msg.groupId ?? '');
  const userId = String(msg.userId ?? '');
  if (!groupId || !userId) return false;
  try {
    const info = await ctx.getGroupMemberInfo?.(groupId, userId);
    return info?.role === 'owner' || info?.role === 'admin';
  } catch {
    return false;
  }
}

/**
 * 机器人自己的 QQ 号。
 *
 * 优先问协议端（`getLoginInfo`）：配置里的 `selfId` 允许为空，
 * 空了会让「机器人被禁言」「戳的是不是我」这类判断永远不成立。
 */
async function selfIdOf(ctx) {
  const fromCfg = String(resolveConfig(ctx).selfId ?? '');
  try {
    const login = await ctx.getLoginInfo?.();
    if (login?.userId) return String(login.userId);
  } catch {
    /* 问不到就用配置值兜底 */
  }
  return fromCfg;
}

// ─────────────────────────── 指令族 ───────────────────────────

/** 目标人 QQ 号优先取 @ 段；一个都没有就报错，不猜。 */
function needTargets(msg, rest) {
  const args = parseModerationArgs(rest, msg.raw);
  return args;
}

/**
 * 发一条群消息，并记住这次是回给谁——群里发「撤回」时要靠它知道该撤哪条。
 *
 * 走 `sendToGroup`（两条腿都行）：回执、提示这类内容不带 CQ 码，
 * 官方机器人能发就用官方，不必依赖那条可能掉线的普通 QQ 号。
 */
async function say(ctx, groupId, text) {
  const gid = String(groupId);
  const r = await ctx.sendToGroup(gid, text);
  if (r?.ok) noteSent(r.messageId, gid, state.lastTrigger.get(gid) ?? '');
  return r;
}

/**
 * 需要 @ 某人、或带 CQ 码时用这条：强制走普通 QQ 号。
 *
 * 理由：@ 靠消息段实现，官方机器人不认识它，发过去会变成字面量。
 * 而这类调用都发生在 onebot 的事件里（入群、刷屏），那条腿这时候一定在线。
 */
async function sayOneBot(ctx, groupId, message) {
  const gid = String(groupId);
  const r = await ctx.sendGroupMsg(gid, message);
  if (r?.ok) noteSent(r.messageId, gid, state.lastTrigger.get(gid) ?? '');
  return r;
}

function errText(action, r) {
  const why = r?.error ? `：${r.error}` : '（协议端没给原因）';
  return `${action}失败${why}\n如果一直失败，多半是普通 QQ 号那条腿没连上——这类动作只有它能做。`;
}

/**
 * 一条指令的处理入口。
 *
 * 返回 `true` 表示「这条指令归我管」，未命中返回 `false` 让别的插件接。
 * 命中但没权限时也返回 `true`：参数格式是我这套的，交给别人只会得到一句看不懂的回复。
 */
export async function handleCommand(ctx, msg) {
  const cfg = resolveConfig(ctx);
  const groupId = String(msg?.groupId ?? '');
  const body = stripPrefix(msg?.text, cfg.commandPrefix);
  if (!body) return false;

  // ── 帮助：不走权限，谁都能看 ──
  if (/^(?:群管帮助|管理帮助|群管菜单)$/.test(body)) {
    await say(ctx, groupId, helpText());
    return true;
  }

  const m = body.match(/^(禁言|解禁|解除禁言|全体禁言|全体解禁|踢人|踢|设管|上管|撤管|下管|名片|改名片|头衔|设头衔|改名|撤回|群状态|开关|群发|统计|记录|名单|黑名单|加黑|移黑)(?:\s+([\s\S]*))?$/);
  if (!m) return false;

  const verb = m[1];
  const rest = cleanText(m[2] ?? '');

  // 只读指令不验权限：看统计、看记录、撤回机器人自己那条，普通群友也该能用
  if (verb === '统计') return await cmdSpeakStat(ctx, msg, groupId, rest);
  if (verb === '记录') return await cmdLog(ctx, msg, groupId, rest);
  if (verb === '群状态') {
    await say(ctx, groupId, statusText(ctx, groupId));
    return true;
  }
  if (verb === '撤回') return await cmdQuickRecall(ctx, msg, groupId);

  const ok = await resolveAdmin(ctx, msg);
  if (!ok) {
    await say(ctx, groupId, '这条只有群主或管理员能用。');
    return true;
  }

  switch (verb) {
    case '禁言':
      return await cmdBan(ctx, msg, groupId, rest, false);
    case '解禁':
    case '解除禁言':
      return await cmdUnban(ctx, msg, groupId, rest);
    case '全体禁言':
      return await cmdWholeBan(ctx, groupId, true);
    case '全体解禁':
      return await cmdWholeBan(ctx, groupId, false);
    case '踢':
    case '踢人':
      return await cmdKick(ctx, msg, groupId, rest);
    case '设管':
    case '上管':
      return await cmdSetAdmin(ctx, msg, groupId, rest, true);
    case '撤管':
    case '下管':
      return await cmdSetAdmin(ctx, msg, groupId, rest, false);
    case '名片':
    case '改名片':
      return await cmdCard(ctx, msg, groupId, rest);
    case '头衔':
    case '设头衔':
      return await cmdTitle(ctx, msg, groupId, rest);
    case '改名':
      return await cmdRename(ctx, groupId, rest);
    case '开关':
      return await cmdToggle(ctx, msg, groupId, rest);
    case '群发':
      return await cmdBroadcast(ctx, msg, rest);
    case '名单':
    case '黑名单':
      return await cmdBlacklist(ctx, groupId);
    case '加黑':
      return await cmdBlackEdit(ctx, msg, groupId, rest, true);
    case '移黑':
      return await cmdBlackEdit(ctx, msg, groupId, rest, false);
    default:
      return false;
  }
}

function helpText() {
  return [
    '群聊管理 · 指令（管理员）',
    '禁言 <@他|QQ号> [10分钟] [理由]',
    '解除禁言 <@他>',
    '全体禁言 / 全体解禁',
    '踢 <@他> [理由]',
    '设管 <@他> / 撤管 <@他>',
    '名片 <@他> [新名片] / 头衔 <@他> [头衔]',
    '改名 <新群名>',
    '开关 <功能> 开|关',
    '群发 <内容>（只发给开了群发的群）',
    '—— 谁都能用 ——',
    '统计 [@他] / 记录 [条数] / 撤回 / 群状态',
    '',
    '不带时长默认禁 10 分钟；裸数字按分钟算。',
    '禁言、踢人、设管这类动作只有普通 QQ 号那条腿能做。',
  ].join('\n');
}

async function cmdBan(ctx, msg, groupId, rest, silent) {
  const { targets, durationSec, reason } = needTargets(msg, rest);
  if (targets.length === 0) {
    await say(ctx, groupId, '要禁言谁？@他一下，或者把 QQ 号写在后面。');
    return true;
  }
  const sec = durationSec ?? 600;
  const lines = [];
  for (const uid of targets) {
    const r = await ctx.banMember(groupId, uid, sec);
    lines.push(r?.ok ? `已禁言 ${uid}，${fmtDuration(sec)}${reason ? `（${reason}）` : ''}` : errText(`禁言 ${uid} `, r));
  }
  if (!silent) await say(ctx, groupId, lines.join('\n'));
  return true;
}

async function cmdUnban(ctx, msg, groupId, rest) {
  const { targets } = needTargets(msg, rest);
  if (targets.length === 0) {
    await say(ctx, groupId, '要解除谁的禁言？@他一下。');
    return true;
  }
  const lines = [];
  for (const uid of targets) {
    const r = await ctx.banMember(groupId, uid, 0);
    lines.push(r?.ok ? `已解除 ${uid} 的禁言` : errText(`解除 ${uid} 的禁言`, r));
  }
  await say(ctx, groupId, lines.join('\n'));
  return true;
}

async function cmdWholeBan(ctx, groupId, enable) {
  const r = await ctx.setGroupWholeBan(groupId, enable);
  await say(ctx, groupId, r?.ok ? (enable ? '已开启全体禁言。' : '已解除全体禁言。') : errText(enable ? '开启全体禁言' : '解除全体禁言', r));
  return true;
}

async function cmdKick(ctx, msg, groupId, rest) {
  const { targets, reason } = needTargets(msg, rest);
  if (targets.length === 0) {
    await say(ctx, groupId, '要踢谁？@他一下，或者把 QQ 号写在后面。');
    return true;
  }
  const lines = [];
  for (const uid of targets) {
    const r = await ctx.kickMember(groupId, uid);
    lines.push(r?.ok ? `已移出 ${uid}${reason ? `（${reason}）` : ''}` : errText(`移出 ${uid} `, r));
  }
  await say(ctx, groupId, lines.join('\n'));
  return true;
}

async function cmdSetAdmin(ctx, msg, groupId, rest, enable) {
  const { targets } = needTargets(msg, rest);
  if (targets.length === 0) {
    await say(ctx, groupId, enable ? '要设谁当管理员？@他一下。' : '要撤谁的管理员？@他一下。');
    return true;
  }
  const lines = [];
  for (const uid of targets) {
    const r = await ctx.setGroupAdmin(groupId, uid, enable);
    lines.push(r?.ok ? (enable ? `已把 ${uid} 设为管理员` : `已撤掉 ${uid} 的管理员`) : errText(enable ? `设置 ${uid} 为管理员` : `撤销 ${uid} 的管理员`, r));
  }
  await say(ctx, groupId, lines.join('\n'));
  return true;
}

async function cmdCard(ctx, msg, groupId, rest) {
  const { targets, reason } = needTargets(msg, rest);
  if (targets.length === 0) {
    await say(ctx, groupId, '要给谁改名片？@他一下，后面跟新名片（不跟就是清空）。');
    return true;
  }
  const card = reason.trim();
  const lines = [];
  for (const uid of targets) {
    const r = await ctx.setGroupCard(groupId, uid, card);
    lines.push(r?.ok ? (card ? `已把 ${uid} 的名片改成「${card}」` : `已清空 ${uid} 的名片`) : errText(`改 ${uid} 的名片`, r));
  }
  await say(ctx, groupId, lines.join('\n'));
  return true;
}

async function cmdTitle(ctx, msg, groupId, rest) {
  const cfg = resolveConfig(ctx);
  const maxLen = Number(cfg.selfTitleMaxLen) > 0 ? Number(cfg.selfTitleMaxLen) : 8;
  const { targets, reason } = needTargets(msg, rest);
  if (targets.length === 0) {
    await say(ctx, groupId, '要给谁设头衔？@他一下，后面跟头衔（不跟就是取消）。');
    return true;
  }
  const title = reason.trim().slice(0, maxLen);
  const lines = [];
  for (const uid of targets) {
    const r = await ctx.setGroupSpecialTitle(groupId, uid, title, -1);
    lines.push(r?.ok ? (title ? `已给 ${uid} 设头衔「${title}」` : `已取消 ${uid} 的头衔`) : errText(`设 ${uid} 的头衔`, r));
  }
  await say(ctx, groupId, lines.join('\n'));
  return true;
}

async function cmdRename(ctx, groupId, rest) {
  const name = cleanText(rest);
  if (!name) {
    await say(ctx, groupId, '要给群改什么名字？把新名字写在后面。');
    return true;
  }
  const r = await ctx.setGroupName(groupId, name);
  await say(ctx, groupId, r?.ok ? `群名已改成「${name}」。` : errText('改群名', r));
  return true;
}

async function cmdToggle(ctx, msg, groupId, rest) {
  const words = cleanText(rest).split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    await say(ctx, groupId, '用法：开关 <功能> 开|关。发「群状态」看本群现在开了什么。');
    return true;
  }
  // 支持「开关 欢迎」「开关 欢迎 开」两种写法：省略状态就是切换
  const nameWord = words[0];
  const stateWord = words[1];
  // 三种写法都认：别名表 / 中文标签（面板上印的就是它）/ 原始键名
  const byLabel = FEATURES.find((f) => f[1] === nameWord)?.[0];
  const key = FEATURE_ALIASES.get(nameWord) ?? byLabel ?? (FEATURES.some(([k]) => k === nameWord) ? nameWord : null);
  if (!key) {
    await say(ctx, groupId, `没有「${nameWord}」这个功能。发「群状态」看全部 ${FEATURES.length} 项。`);
    return true;
  }
  const cur = Boolean(groupValue(ctx, groupId, key));
  let next;
  if (stateWord === undefined) next = !cur;
  else {
    next = parseOnOff(stateWord);
    if (next === null) {
      await say(ctx, groupId, `「${stateWord}」我看不懂，只用开或关。`);
      return true;
    }
  }
  if (!setGroupValue(ctx, groupId, key, next)) {
    await say(ctx, groupId, '设置没写进磁盘，先别指望它生效。看日志。');
    return true;
  }
  const label = FEATURES.find(([k]) => k === key)?.[1] ?? key;
  let tail = '';
  if (next && DEGRADED[key]) tail = `\n注意：${DEGRADED[key]}。`;
  await say(ctx, groupId, `本群「${label}」已${next ? '开启' : '关闭'}。${tail}`);
  return true;
}

async function cmdBlacklist(ctx, groupId) {
  const list = blacklistOf(groupId).filter(Boolean);
  if (list.length === 0) {
    await say(ctx, groupId, '本群黑名单是空的。加人：加黑 @他');
    return true;
  }
  const lines = [`本群黑名单 ${list.length} 人`];
  for (const uid of list.slice(0, 50)) lines.push(`· ${uid}`);
  if (list.length > 50) lines.push(`（还有 ${list.length - 50} 人没列出来）`);
  lines.push('加人：加黑 @他；移出：移黑 @他');
  await say(ctx, groupId, lines.join('\n'));
  return true;
}

async function cmdBlackEdit(ctx, msg, groupId, rest, add) {
  const { targets } = needTargets(msg, rest);
  if (targets.length === 0) {
    await say(ctx, groupId, add ? '要把谁加进黑名单？@他一下，或者写 QQ 号。' : '要把谁移出黑名单？@他一下。');
    return true;
  }
  const s = readSettings();
  const gid = String(groupId);
  if (!s.groups[gid]) s.groups[gid] = {};
  const list = Array.isArray(s.groups[gid].blacklist) ? s.groups[gid].blacklist.map(String) : [];
  const done = [];
  for (const uid of targets) {
    const idx = list.indexOf(uid);
    if (add && idx === -1) {
      list.push(uid);
      done.push(`已加入黑名单：${uid}`);
    } else if (!add && idx !== -1) {
      list.splice(idx, 1);
      done.push(`已移出黑名单：${uid}`);
    } else {
      done.push(add ? `${uid} 本来就在黑名单里` : `${uid} 本来就不在黑名单里`);
    }
  }
  s.groups[gid].blacklist = list;
  if (!saveSettings(ctx)) {
    await say(ctx, groupId, '名单没写进磁盘，先别指望它生效。看日志。');
    return true;
  }
  done.push('名单只在「黑白名单」开关打开时才会自动拦人：开关 黑白名单 开');
  await say(ctx, groupId, done.join('\n'));
  return true;
}

async function cmdBroadcast(ctx, msg, rest) {
  const cfg = resolveConfig(ctx);
  const text = cleanText(rest);
  if (!text) {
    await say(ctx, String(msg.groupId ?? ''), '群发要发什么内容？写在后面。');
    return true;
  }
  // 群发是全局动作，必须显式开关；默认只有管理员能发，且只发给开了 broadcast 的群
  const groups = Object.entries(readSettings().groups ?? {})
    .filter(([, g]) => g && g.broadcast === true)
    .map(([gid]) => gid);
  if (groups.length === 0) {
    await say(ctx, String(msg.groupId ?? ''), '没有任何群开了「群发」。先在那个群发「开关 群发 开」。');
    return true;
  }
  let ok = 0;
  const failed = [];
  for (const gid of groups) {
    const r = await ctx.sendToGroup(gid, text);
    if (r?.ok) ok += 1;
    else failed.push(gid);
  }
  const lines = [`群发完成：成功 ${ok} 个群`];
  if (failed.length) lines.push(`失败：${failed.join('、')}`);
  await say(ctx, String(msg.groupId ?? ''), lines.join('\n'));
  return true;
}

async function cmdSpeakStat(ctx, msg, groupId, rest) {
  const map = state.speak.get(String(groupId)) ?? new Map();
  const ats = rest ? (parseModerationArgs(rest, msg.raw).targets) : [];
  if (ats.length) {
    const lines = ats.map((uid) => {
      const v = map.get(uid);
      return v ? `${uid}：${v.count} 条` : `${uid}：本群还没发过言（本次运行统计）`;
    });
    await say(ctx, groupId, lines.join('\n'));
    return true;
  }
  if (map.size === 0) {
    await say(ctx, groupId, '本群还没有统计到发言。');
    return true;
  }
  const top = [...map.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 10);
  const lines = ['本群发言排行（本次运行）'];
  top.forEach(([uid, v], i) => lines.push(`${i + 1}. ${uid} — ${v.count} 条`));
  await say(ctx, groupId, lines.join('\n'));
  return true;
}

async function cmdLog(ctx, msg, groupId, rest) {
  const cfg = resolveConfig(ctx);
  const maxKeep = Number(cfg.maxMsgLog) > 0 ? Number(cfg.maxMsgLog) : 200;
  const list = state.messages.get(String(groupId)) ?? [];
  const n = Math.min(Number(rest) > 0 ? Number(rest) : 10, Math.min(maxKeep, 50));
  if (list.length === 0) {
    await say(ctx, groupId, '还没有记录到消息。');
    return true;
  }
  const tail = list.slice(-n);
  const lines = [`最近 ${tail.length} 条`];
  for (const it of tail) {
    const who = it.nickname || it.userId || '某人';
    lines.push(`${who}：${it.text.slice(0, 40)}${it.text.length > 40 ? '…' : ''}`);
  }
  await say(ctx, groupId, lines.join('\n'));
  return true;
}

async function cmdQuickRecall(ctx, msg, groupId) {
  const cfg = resolveConfig(ctx);
  if (!groupValue(ctx, groupId, 'quickRecall')) {
    await say(ctx, groupId, '本群没开「快捷撤回」。');
    return true;
  }
  const win = Number(cfg.quickRecallWindowSec) > 0 ? Number(cfg.quickRecallWindowSec) : 120;
  const me = String(msg.userId ?? msg.senderKey ?? '');
  const candidates = [...state.recallWindow.entries()]
    .filter(([, v]) => v.groupId === groupId && v.by === me && Date.now() - v.at <= win * 1000)
    .sort((a, b) => b[1].at - a[1].at);
  if (candidates.length === 0) {
    await say(ctx, groupId, `没有可撤的消息（只认你在 ${fmtDuration(win)} 内触发的机器人回复）。`);
    return true;
  }
  const [mid] = candidates[0];
  const r = await ctx.deleteMsg(mid);
  if (r?.ok) {
    state.recallWindow.delete(mid);
    await say(ctx, groupId, '已撤回。');
  } else {
    await say(ctx, groupId, errText('撤回', r));
  }
  return true;
}

function statusText(ctx, groupId) {
  const on = [];
  const off = [];
  for (const [key, label] of FEATURES) {
    const v = Boolean(groupValue(ctx, groupId, key));
    (v ? on : off).push(label);
  }
  const lines = [`本群功能：开 ${on.length} / 关 ${off.length}`];
  if (on.length) lines.push(`开：${on.join('、')}`);
  if (off.length) lines.push(`关：${off.join('、')}`);
  lines.push('改：开关 <功能> 开|关');
  return lines.join('\n');
}

// ─────────────────────────── 消息与事件 ───────────────────────────

/** 记一条消息到记录与统计里。 */
function trackMessage(ctx, msg) {
  const gid = String(msg.groupId ?? '');
  if (!gid) return;
  const cfg = resolveConfig(ctx);

  if (groupValue(ctx, gid, 'msgLog')) {
    const maxKeep = Number(cfg.maxMsgLog) > 0 ? Number(cfg.maxMsgLog) : 200;
    let list = state.messages.get(gid);
    if (!list) {
      list = [];
      state.messages.set(gid, list);
    }
    list.push({
      id: String(msg.id ?? ''),
      userId: String(msg.userId ?? ''),
      nickname: String(msg.nickname ?? ''),
      text: String(msg.text ?? ''),
      at: Date.now(),
    });
    if (list.length > maxKeep) list.splice(0, list.length - maxKeep);
  }

  if (groupValue(ctx, gid, 'speakStat')) {
    const key = String(msg.senderKey ?? msg.userId ?? '');
    if (key) {
      let map = state.speak.get(gid);
      if (!map) {
        map = new Map();
        state.speak.set(gid, map);
      }
      const cur = map.get(key) ?? { count: 0, lastAt: 0 };
      cur.count += 1;
      cur.lastAt = Date.now();
      map.set(key, cur);
      flushStats(ctx);
    }
  }
}

/** 刷屏判定：窗口内条数超过阈值。返回是否触发。 */
function hitFlood(ctx, msg) {
  const gid = String(msg.groupId ?? '');
  const cfg = resolveConfig(ctx);
  const limit = Number(cfg.floodCount) > 0 ? Number(cfg.floodCount) : 5;
  const windowSec = Number(cfg.floodWindowSec) > 0 ? Number(cfg.floodWindowSec) : 6;
  const key = String(msg.senderKey ?? msg.userId ?? '');
  if (!gid || !key) return false;
  let map = state.flood.get(gid);
  if (!map) {
    map = new Map();
    state.flood.set(gid, map);
  }
  const now = Date.now();
  const arr = (map.get(key) ?? []).filter((t) => now - t <= windowSec * 1000);
  arr.push(now);
  map.set(key, arr);
  return arr.length >= limit;
}

/** 违禁词判定：返回命中的词，没命中返回 null。 */
function hitBannedWord(ctx, msg) {
  const cfg = resolveConfig(ctx);
  const words = Array.isArray(cfg.blockedKeywords) ? cfg.blockedKeywords.map(String).filter(Boolean) : [];
  if (words.length === 0) return null;
  const text = String(msg.text ?? '');
  for (const w of words) if (text.includes(w)) return w;
  return null;
}

export async function plugin_onmessage(ctx, msg) {
  if (!msg || msg.isSelf) return false;
  const gid = String(msg.groupId ?? '');
  if (!gid) return false;

  // 先记一笔，再判指令：指令本身也算发言，统计里不该漏
  state.lastTrigger.set(gid, String(msg.senderKey ?? msg.userId ?? ''));
  trackMessage(ctx, msg);

  // 自动动作优先于指令：违禁词不该因为「是管理员发的指令」被放过
  const handled = await runAutoActions(ctx, msg, gid);
  if (handled) return true;

  return await handleCommand(ctx, msg);
}

/**
 * 让机器人记住「这条是我发的」，供「撤回」指令用。
 *
 * 只记 id 与触发者，不记正文——群里翻记录的功能已经有了，这里不需要第二份。
 */
export function noteSent(messageId, groupId, by) {
  if (!messageId) return;
  state.recallWindow.set(String(messageId), { groupId: String(groupId), by: String(by ?? ''), at: Date.now() });
  // 只留最近的 500 条，别无限涨
  if (state.recallWindow.size > 500) {
    const first = state.recallWindow.keys().next().value;
    if (first !== undefined) state.recallWindow.delete(first);
  }
}

async function runAutoActions(ctx, msg, gid) {
  const isAdmin = msg.role === 'owner' || msg.role === 'admin';
  const muteFree = Boolean(groupValue(ctx, gid, 'muteFreeVerify'));

  // 管理模式：非管理员一律禁言（不撤回，禁言足够）
  if (groupValue(ctx, gid, 'adminMode') && !isAdmin) {
    const sec = Number(resolveConfig(ctx).floodMuteSec) > 0 ? Number(resolveConfig(ctx).floodMuteSec) : 300;
    const r = await ctx.banMember(gid, String(msg.userId ?? ''), sec);
    if (r?.ok) {
      await say(ctx, gid, `本群开了管理模式，${msg.nickname || msg.userId} 被禁言 ${fmtDuration(sec)}。`);
    }
    return true;
  }

  // 违禁词：撤回 + 警告。撤回失败也要警告，否则等于没管
  if (groupValue(ctx, gid, 'bannedWords') && !(muteFree && isAdmin)) {
    const hit = hitBannedWord(ctx, msg);
    if (hit) {
      const del = await ctx.deleteMsg?.(msg.id);
      const tip = del?.ok ? '（已撤回）' : '（撤回失败，消息可能太旧或没权限）';
      await say(ctx, gid, `命中屏蔽词「${hit}」${tip}`);
      return true;
    }
  }

  // 刷屏：禁言
  if (groupValue(ctx, gid, 'floodCheck') && !(muteFree && isAdmin)) {
    if (hitFlood(ctx, msg)) {
      const cfg = resolveConfig(ctx);
      const sec = Number(cfg.floodMuteSec) > 0 ? Number(cfg.floodMuteSec) : 300;
      const r = await ctx.banMember(gid, String(msg.userId ?? ''), sec);
      const who = msg.nickname || msg.userId;
      await say(ctx, gid, r?.ok ? `${who} 刷屏，禁言 ${fmtDuration(sec)}。` : `检测到 ${who} 刷屏，但禁言没成功，请管理员手动处理。`);
      state.flood.get(gid)?.delete(String(msg.senderKey ?? msg.userId ?? ''));
      return true;
    }
  }

  return false;
}

export async function plugin_onnotice(ctx, notice) {
  const gid = String(notice?.groupId ?? '');
  if (!gid) return false;
  const cfg = resolveConfig(ctx);

  if (notice.kind === 'group_increase') {
    const uid = String(notice.userId ?? '');
    state.joinedAt.set(`${gid}:${uid}`, Date.now());

    // 黑名单拦截放在欢迎之前：人都被移出了，再喊一句「欢迎」很怪
    if (groupValue(ctx, gid, 'blacklistGuard') && blacklistOf(gid).includes(uid)) {
      const r = await ctx.kickMember(gid, uid);
      await sayOneBot(
        ctx,
        gid,
        r?.ok ? `黑名单成员 ${uid} 进群，已移出。` : `黑名单成员 ${uid} 进群了，但移出失败，请管理员手动处理。`
      );
      return true;
    }

    let count = 0;
    try {
      const list = await ctx.getGroupMemberList?.(gid);
      count = Array.isArray(list) ? list.length : 0;
    } catch {
      count = 0;
    }

    if (groupValue(ctx, gid, 'welcome')) {
      const tpl = groupValue(ctx, gid, 'welcomeText') || cfg.welcomeText;
      const text = renderTemplate(tpl, { user: uid, group: gid, count: count || '?' });
      // 欢迎语里就算写了 {at} 也不当 CQ 码处理：段数组才是 @ 的唯一正确写法
      const body = text.replace(/\{at\}/g, '').trim();
      const useAt = Boolean(groupValue(ctx, gid, 'welcomeWithAt')) && Boolean(uid);
      if (useAt) {
        await sayOneBot(ctx, gid, [
          { type: 'at', data: { qq: uid } },
          { type: 'text', data: { text: ` ${body}` } },
        ]);
      } else {
        await sayOneBot(ctx, gid, body);
      }
    }

    if (groupValue(ctx, gid, 'joinPrivate')) {
      const tpl = groupValue(ctx, gid, 'joinPrivateText') || cfg.joinPrivateText;
      const text = renderTemplate(tpl, { user: uid, group: gid });
      const r = await ctx.sendMsg?.(uid, text);
      if (!r?.ok) ctx.logger?.info?.(`入群私聊没发出去（${uid}）：${r?.error ?? '未知'}`);
    }
    return true;
  }

  if (notice.kind === 'group_decrease') {
    const uid = String(notice.userId ?? '');
    if (groupValue(ctx, gid, 'leaveBlacklist')) {
      addBlacklist(ctx, gid, uid);
    }
    if (groupValue(ctx, gid, 'leaveNotify')) {
      const tpl = groupValue(ctx, gid, 'leaveText') || cfg.leaveText;
      const text = renderTemplate(tpl, { user: uid, group: gid, count: '?' });
      await sayOneBot(ctx, gid, text);
    }
    return true;
  }

  if (notice.kind === 'group_ban') {
    // targetId 是被禁言的人；等于机器人自己时要提示管理员
    const target = String(notice.targetId ?? '');
    // 自己的号从协议端问，别读配置：selfId 允许为空，空了这里就永远不触发
    let self = String(resolveConfig(ctx).selfId ?? '');
    try {
      const login = await ctx.getLoginInfo?.();
      if (login?.userId) self = String(login.userId);
    } catch {
      /* 拿不到就用配置值，最坏情况是这条通知不发 */
    }
    if (groupValue(ctx, gid, 'notifyDisabled') && target && self && target === self) {
      const sec = Number(notice.durationSec ?? 0);
      await sayOneBot(ctx, gid, `我被禁言了${sec > 0 ? `，${fmtDuration(sec)}` : ''}。这期间我发不出消息，管理功能照常但提示会延迟。`);
      return true;
    }
    return false;
  }

  if (notice.kind === 'notify' && notice.subType === 'poke') {
    if (!groupValue(ctx, gid, 'pokeReply')) return false;
    const self = await selfIdOf(ctx);
    // 只理「戳机器人」；群友之间互戳不该由机器人插嘴
    if (self && String(notice.targetId ?? '') !== self) return false;
    await sayOneBot(ctx, gid, '别戳了，有事直接说。');
    return true;
  }

  if (notice.kind === 'group_upload') {
    if (!groupValue(ctx, gid, 'uploadNotify')) return false;
    const who = String(notice.userId ?? '某人');
    const name = String(notice.raw?.file?.name ?? notice.raw?.file?.file_name ?? '一个文件');
    await sayOneBot(ctx, gid, `${who} 上传了文件：${name}`);
    return true;
  }

  if (notice.kind === 'friend_add') {
    if (!groupValue(ctx, gid, 'friendAdd')) return false;
    // 加好友事件没有群上下文，能做的只有私聊回一句
    const uid = String(notice.userId ?? '');
    if (!uid) return false;
    const r = await ctx.sendMsg?.(uid, '已通过好友申请。群里的问题请在群里问，管理员能看到。');
    if (!r?.ok) ctx.logger?.debug?.(`好友欢迎私聊没发出去（${uid}）：${r?.error ?? '未知'}`);
    return true;
  }

  if (notice.kind === 'group_recall') {
    // 撤回事件只记日志：管理员问「刚才谁撤了什么」时能对上
    ctx.logger?.debug?.(`群 ${gid} 撤回消息 ${notice.messageId ?? ''}（操作者 ${notice.operatorId ?? '未知'}）`);
    return false;
  }

  return false;
}

/**
 * 入群申请 / 邀群申请 / 加好友申请。
 *
 * **只提示，不做审批**：审批是 admin-review 的活，两边都去调
 * `setGroupAddRequest` 会打架（一个拒了，另一个还在同意）。
 * 所以这里只在群里说一句「有人申请」，把决定权交给管理员。
 */
export async function plugin_onrequest(ctx, req) {
  const gid = String(req?.groupId ?? '');
  if (!gid) return false;
  const who = String(req.userId ?? '');

  if (req.kind === 'group-apply') {
    if (!groupValue(ctx, gid, 'reqJoin')) return false;
    const tip = req.comment ? `，留言：${req.comment}` : '';
    await sayOneBot(ctx, gid, `有人申请进群${who ? `（${who}）` : ''}${tip}。管理员发「审核」处理。`);
    return true;
  }

  if (req.kind === 'group-invite') {
    if (!groupValue(ctx, gid, 'reqInvite')) return false;
    await sayOneBot(ctx, gid, `有人邀请机器人进群${who ? `（${who}）` : ''}。同意与否请管理员决定。`);
    return true;
  }

  // 加好友申请的审批也归 admin-review；这里不重复接
  return false;
}

// ─────────────────────────── 定时任务 ───────────────────────────

/**
 * 插件自带的定时器。
 *
 * 每分钟被框架的调度器叫一次（见下面的 plugin_schedules）。
 *
 * 插件不再自己 setInterval：模块作用域里的定时器在热重载时清不掉，
 * 改几次代码就会叠出几个报时器（真踩过）。现在由框架统一持有，
 * 重载只换回调，不会多出一个。
 */
function tick(ctx) {
  const now = new Date();
  const mm = now.getMinutes();
  const hh = now.getHours();
  const cfg = resolveConfig(ctx);

  for (const [gid, g] of Object.entries(readSettings().groups ?? {})) {
    if (!g || typeof g !== 'object') continue;

    if (g.hourlyChime === true && mm === 0) {
      const tpl = g.hourlyChimeText || cfg.hourlyChimeText;
      const text = renderTemplate(tpl, { hour: hourText(hh), hour24: hh, group: gid });
      void ctx.sendToGroup(gid, text).catch(() => {});
    }

    if (g.keepFire === true && mm === 0) {
      // keepFireCron 只认「分 时 * * *」的简单形态，别的写法一律当每天 9 点
      const parts = String(g.keepFireCron || cfg.keepFireCron || '0 9 * * *').trim().split(/\s+/);
      const wantMin = Number(parts[0]);
      const wantHour = Number(parts[1]);
      if (Number.isFinite(wantMin) && Number.isFinite(wantHour) && mm === wantMin && hh === wantHour) {
        const text = g.keepFireText || cfg.keepFireText || '冒个泡。';
        void ctx.sendToGroup(gid, text).catch(() => {});
      }
    }
  }
}

export async function plugin_init(ctx) {
  running = true;
  restoreStats();
  ctx.logger?.info?.(`群聊管理已就绪：${FEATURES.length} 项功能，指令族 15 条`);
}

/**
 * 定时任务交给框架调度器。
 *
 * 每分钟对一次表：整点报时和续火都在 tick 里判断，
 * 所以这里用 `* * * * *` 而不是各自写一条 cron——
 * 一条任务、一个 tick 函数，配置改了立刻生效（tick 每次都重读 settings）。
 */
export function plugin_schedules() {
  return [
    {
      name: '整点与续火',
      cron: '* * * * *',
      run: (c) => {
        try {
          tick(c);
        } catch (e) {
          c?.logger?.warn?.(`群管定时任务出错：${e?.message ?? e}`);
        }
      },
    },
  ];
}

export async function plugin_cleanup(ctx) {
  running = false;
  flushStats(ctx, true);
}

// ─────────────────────────── 设置面板 ───────────────────────────

/** 配置项自报：让设置中心用中文渲染，而不是把 camelCase 键名摆给用户看。 */
export const plugin_config_schema = [
  { key: 'commandPrefix', label: '指令前缀', type: 'string', description: '留空表示不带前缀也认' },
  { key: 'welcome', label: '入群欢迎', type: 'boolean', description: '有人进群时发欢迎语' },
  { key: 'welcomeText', label: '欢迎语', type: 'string', description: '可用 {user} {group} {count}' },
  { key: 'leaveNotify', label: '退群通知', type: 'boolean' },
  { key: 'leaveBlacklist', label: '退群拉黑', type: 'boolean', description: '退群的人记进本群黑名单' },
  { key: 'bannedWords', label: '违禁检测', type: 'boolean' },
  { key: 'blockedKeywords', label: '屏蔽词', type: 'string', description: '逗号分隔' },
  { key: 'floodCheck', label: '刷屏检测', type: 'boolean' },
  { key: 'floodCount', label: '刷屏条数', type: 'number', description: '窗口内超过就禁言' },
  { key: 'floodWindowSec', label: '刷屏窗口', type: 'number', description: '单位秒' },
  {
    key: 'floodMuteSec',
    label: '刷屏禁言时长',
    type: 'select',
    description: '刷屏触发后禁多久',
    options: [
      { label: '1 分钟', value: 60 },
      { label: '5 分钟', value: 300 },
      { label: '10 分钟', value: 600 },
      { label: '1 小时', value: 3600 },
    ],
  },
  { key: 'adminMode', label: '管理模式', type: 'boolean', description: '只允许管理员发言' },
  { key: 'muteFreeVerify', label: '禁言免验', type: 'boolean', description: '管理员不受刷屏与违禁检测' },
  { key: 'speakStat', label: '发言统计', type: 'boolean' },
  { key: 'msgLog', label: '消息记录', type: 'boolean' },
  { key: 'maxMsgLog', label: '记录条数', type: 'number' },
  { key: 'quickRecall', label: '快捷撤回', type: 'boolean' },
  { key: 'quickRecallWindowSec', label: '撤回时限', type: 'number', description: '单位秒' },
  { key: 'notifyDisabled', label: '禁用通知', type: 'boolean', description: '机器人被禁言时提示' },
  { key: 'hourlyChime', label: '整点报时', type: 'boolean' },
  { key: 'keepFire', label: '群聊续火', type: 'boolean', description: '可按 group-admin 的 cron 配置定时发一句' },
  { key: 'selfTitle', label: '自助头衔', type: 'boolean' },
  { key: 'adminUsers', label: '额外管理员', type: 'string', description: 'QQ 号，逗号分隔' },
];

/**
 * 中文设置面板。
 *
 * 分三组：动作（一次性的）、本群开关（按群生效）、看状态。
 * 「本群开关」的每一项都把 `say` 写成用户手打的那句话——
 * 没有按钮的通道（官方机器人未配对、或 L3 档）靠这句话照抄就能用。
 */
export function plugin_settings(ctx, groupId) {
  const gid = String(groupId ?? '');
  const said = (text) => ({ say: text });
  const itemOf = (f) => {
    const on = Boolean(groupValue(ctx, gid, f[0]));
    return { label: f[1], ...said(`开关 ${f[1]} ${on ? '关' : '开'}`), active: on };
  };
  const byCat = (cat) => FEATURES.filter((f) => f[3] === cat).map(itemOf);

  const groups = [
    { name: '进群相关', items: byCat('join') },
    { name: '安全相关', items: byCat('safe') },
    { name: '数据与提醒', items: byCat('data') },
    { name: '全局事件', items: byCat('global') },
    { name: '需要外部服务', items: byCat('broken') },
    {
      name: '看状态',
      items: [
        { label: '本群功能', ...said('群状态') },
        { label: '指令帮助', ...said('群管帮助') },
        { label: '黑名单', ...said('名单') },
        { label: '发言排行', ...said('统计') },
        { label: '最近消息', ...said('记录') },
      ],
    },
  ].filter((g) => g.items.length > 0);

  const onCount = FEATURES.filter((f) => Boolean(groupValue(ctx, gid, f[0]))).length;
  return {
    summary: `本群开了 ${onCount} / ${FEATURES.length} 项。禁言踢人只有普通 QQ 号能做；入群退群事件也只有它推。`,
    groups,
  };
}

export { FEATURES, DEGRADED, readSettings, fmtDuration };

/**
 * 测试专用：把模块级状态清干净。
 *
 * 生产代码里不会有第二次「第一次加载」，但 dry-run 要反复用同一个模块加载
 * 跑几十个场景，不清就会被上一个场景的设置串味（这个坑 version-monitor 踩过）。
 */
export function __resetForTest() {
  settingsCache = null;
  statsDirtyAt = 0;
  state.messages.clear();
  state.speak.clear();
  state.flood.clear();
  state.recallWindow.clear();
  state.lastTrigger.clear();
  state.joinedAt.clear();
  stopTimers();
}
