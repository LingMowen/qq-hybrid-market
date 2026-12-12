/**
 * 入群审核插件（admin-review）—— 框架的示范插件。
 *
 * 它演示的是本框架最核心的一条分工：
 *   收端 OneBot 有「查队列 / 处理申请 / 查群成员身份」，发端官方机器人有「发群消息」，
 *   插件只在中间做业务判断。所以一次「拒绝申请」实际是三个独立动作：
 *     ① getPendingRequests   把积压的申请捞出来（可能失败，失败 ≠ 没人申请）
 *     ② setGroupAddRequest   真的点拒绝（可能失败，申请可能已被别人处理）
 *     ③ sendPrivate          私聊告知申请人（最可能失败：对方可能设了拒收）
 *   三者失败原因完全不同，必须各判各的；任何一个挂了都不能把整条流程带崩。
 *
 * 指令一览（前缀可配，默认不带前缀也认）：
 *   审核                      列出本群积压的待审申请
 *   审核 刷新                  强制重新拉队列
 *   审核 3                    看第 3 条详情
 *   审核 同意 3                同意
 *   审核 拒绝 3 广告           拒绝并私聊告知理由
 *   审核 黑名单 / +QQ / -QQ    查看、增加、移除黑名单（运行时，重启回到配置）
 *   审核 状态                  本次运行的处理统计
 *
 * 权限：只有群主 / 管理员能用。msg.role 直接给的就信；缺失或显示 member 时
 * 再用 getGroupMemberInfo 查一次真实身份（官方侧偶尔给不到 role）。
 * 查不到身份一律按「不是管理员」处理——审核是放人进群的权力，不能靠猜。
 */

import {
  normalizeText,
  parseReviewCommand,
  toList,
  toBool,
  toNumber,
  matchFilter,
  formatPendingList,
  formatEntryDetail,
  typeLabel,
} from './parse.mjs';

// ─────────────────────────── 常量 ───────────────────────────

/** 默认拒绝理由：申请被拒时 QQ 侧会原样展示，必须能自己站得住。 */
const DEFAULT_REJECT_REASON = '管理员审核未通过';

/** 私聊通知模板的兜底值（plugin.json 的 defaults 里也有一份，用户可覆盖）。 */
const DEFAULT_REJECT_TEMPLATE =
  '你在「{groupName}」的入群申请未通过。\n理由：{reason}\n如认为有误，请联系群管理员。';
const DEFAULT_INVITE_TEMPLATE = '你邀请他人加入「{groupName}」的请求未通过。\n理由：{reason}';
const DEFAULT_APPROVE_TEMPLATE = '你加入「{groupName}」的申请已通过，欢迎。';

/** 管理员身份缓存：群里有人反复触发权限判断时，不必每句都去问一次协议端。 */
const ROLE_CACHE_MS = 60_000;

// ─────────────────────────── 运行时状态 ───────────────────────────

/**
 * 全部是内存态，不做持久化。
 *
 * 理由和 auto-approve 一致：黑名单的长期配置属于 plugin.json，
 * 运行时增删是「现场处置」；重启后回到配置文件反而比带着上次的临时改动更可预期。
 * 审核快照更是必须一次性的——它是「管理员此刻看到的那一屏」，重启后自然失效。
 */
const state = {
  cfg: {
    prefix: '',
    maxList: 20,
    ttlMs: 120_000,
    ttlSec: 120,
    approveReason: '管理员审核通过',
    rejectReason: DEFAULT_REJECT_REASON,
    rejectTemplate: DEFAULT_REJECT_TEMPLATE,
    inviteTemplate: DEFAULT_INVITE_TEMPLATE,
    approveTemplate: DEFAULT_APPROVE_TEMPLATE,
    notifyOnApprove: false,
    autoReject: true,
    extraAdmins: new Set(),
  },
  /** 配置里的黑名单 + 运行时增删，统一用 Set 便于 O(1) 判断。 */
  blacklist: new Set(),
  /** 附言关键词，空数组表示不筛。 */
  keywords: [],
  /** 每个群一份待审快照：序号必须对应管理员刚才看到的那一屏。 */
  snapshots: new Map(),
  /** 管理员身份缓存：`groupId:userId` → {role, at}。 */
  roleCache: new Map(),
  stats: { approved: 0, rejected: 0, failed: 0, notified: 0, notifyFailed: 0 },
};

/** 把 plugin.json（含用户覆盖）读进运行时状态。 */
function applyConfig(ctx) {
  const c = ctx.config ?? {};
  const ttlSec = Math.max(10, Math.round(toNumber(c.snapshotTtlSec, 120)));

  state.cfg = {
    prefix: String(c.commandPrefix ?? '').trim(),
    maxList: Math.max(1, Math.min(50, Math.round(toNumber(c.maxListCount, 20)))),
    ttlMs: ttlSec * 1000,
    ttlSec,
    approveReason: String(c.approveReason ?? '').trim() || '管理员审核通过',
    rejectReason: String(c.rejectReason ?? '').trim() || DEFAULT_REJECT_REASON,
    rejectTemplate: String(c.rejectNotifyTemplate ?? '').trim() || DEFAULT_REJECT_TEMPLATE,
    inviteTemplate: String(c.inviteRejectNotifyTemplate ?? '').trim() || DEFAULT_INVITE_TEMPLATE,
    approveTemplate: String(c.approveNotifyTemplate ?? '').trim() || DEFAULT_APPROVE_TEMPLATE,
    notifyOnApprove: toBool(c.notifyOnApprove, false),
    autoReject: toBool(c.autoRejectOnRequest, true),
    extraAdmins: new Set(toList(c.extraAdminUserIds).map((s) => s.replace(/\D/g, '')).filter(Boolean)),
  };

  state.blacklist = new Set(
    toList(c.blacklistUserIds)
      .map((s) => s.replace(/\D/g, ''))
      .filter(Boolean)
  );
  state.keywords = toList(c.blockedKeywords);
}

/** 填模板：只替换认识的占位符，不认识的保持原样（模板写错了要能看出来）。 */
function fill(template, vars) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (whole, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) && vars[key] != null ? String(vars[key]) : whole
  );
}

/** 指令显示名，用于帮助与回执，保证和用户配置的前缀一致。 */
function cmdLabel() {
  return `${state.cfg.prefix || '/'}审核`;
}

// ─────────────────────────── 发消息（全部吞异常） ───────────────────────────

/**
 * 私聊的包装。
 *
 * 这是整个插件最容易失败的一步：对方没加你好友、设了拒收、协议端限流，
 * 任何一种都会让 sendPrivate 返回 ok:false 甚至直接抛异常。
 * 但它失败**不影响**审核结果——人已经被拒了，通知没发出去只是少了一句解释。
 * 所以这里收成一个返回值，调用方据此在回执里补一句，不打断流程。
 */
async function safeSendPrivate(ctx, userId, text) {
  const uid = String(userId ?? '').trim();
  if (!uid) return { ok: false, error: '没有对方 QQ 号' };
  if (typeof ctx.sendPrivate !== 'function') return { ok: false, error: '框架未提供 ctx.sendPrivate' };

  try {
    const ack = await ctx.sendPrivate(uid, text);
    if (ack && typeof ack === 'object') {
      return { ok: Boolean(ack.ok), error: ack.ok ? undefined : (ack.error ?? '未知原因') };
    }
    return { ok: false, error: 'sendPrivate 返回了意外结果' };
  } catch (e) {
    ctx.logger.warn(`私聊 ${uid} 异常：${e?.message ?? e}`);
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 真正落一次「同意 / 拒绝」。
 *
 * flag 必须原样回传，subType 必须和 flag 第 5 段一致：
 * 1 = 加群、2 = 邀请。这里只做一次「不认识就按加群」的兜底，
 * 不做任何猜测性的改写——猜错服务端会直接拒掉这个调用。
 */
/**
 * 执行审批。
 *
 * **两条腿凭据完全不同，不能互相顶替**：
 *   OneBot  → flag + setGroupAddRequest（有 QQ 号）
 *   官方    → join_request_id + approveJoinRequest（只有 openid）
 *
 * 拿错字段不会得到类型错误，只会得到一个「参数无效」。所以先看 origin。
 */
async function applyRequest(ctx, entry, approve, reason) {
  const origin = entry?.origin === 'official' ? 'official' : 'onebot';

  if (origin === 'official') {
    const memberOpenid = String(entry?.memberOpenid ?? '').trim();
    if (!memberOpenid) return { ok: false, error: '这条官方申请没有 memberOpenid，无法处理' };
    if (typeof ctx.approveJoinRequest !== 'function') {
      return { ok: false, error: '框架未提供 ctx.approveJoinRequest' };
    }
    const groupRef = entry.groupId || entry.groupOpenid;
    if (!groupRef) return { ok: false, error: '这条官方申请没有群标识，无法处理' };

    try {
      const r = await ctx.approveJoinRequest(groupRef, memberOpenid, {
        approve,
        joinRequestId: entry.joinRequestId,
        rejectReason: approve ? undefined : reason,
      });
      if (r && typeof r === 'object') {
        return { ok: Boolean(r.ok), error: r.ok ? undefined : (r.error ?? '未知原因') };
      }
      return { ok: false, error: 'approveJoinRequest 返回了意外结果' };
    } catch (e) {
      ctx.logger.error(`approveJoinRequest 异常（${memberOpenid}）：${e?.stack ?? e}`);
      return { ok: false, error: e?.message ?? String(e) };
    }
  }

  const flag = String(entry?.flag ?? '').trim();
  if (!flag) return { ok: false, error: '这条申请没有 flag（凭据缺失），无法处理' };
  if (typeof ctx.setGroupAddRequest !== 'function') {
    return { ok: false, error: '框架未提供 ctx.setGroupAddRequest' };
  }

  const subType = entry.subType === 'invite' ? 'invite' : 'add';
  try {
    const r = await ctx.setGroupAddRequest(flag, subType, approve, reason);
    if (r && typeof r === 'object') {
      return { ok: Boolean(r.ok), error: r.ok ? undefined : (r.error ?? '未知原因') };
    }
    return { ok: false, error: 'setGroupAddRequest 返回了意外结果' };
  } catch (e) {
    ctx.logger.error(`setGroupAddRequest 异常（${subType} / ${flag}）：${e?.stack ?? e}`);
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** 回复的统一包装：回复失败只打日志，不再往上抛（否则会砸到框架的 dispatch 里）。 */
async function reply(ctx, msg, text) {
  try {
    const ack = await ctx.reply(msg, text);
    if (ack && ack.ok === false) ctx.logger.warn(`回复失败：${ack.error ?? '未知原因'}`);
    return ack;
  } catch (e) {
    ctx.logger.warn(`回复异常：${e?.message ?? e}`);
    return { ok: false, error: e?.message ?? String(e) };
  }
}

// ─────────────────────────── 待审快照 ───────────────────────────

/**
 * 拉一次队列，只留本群的申请。
 *
 * 快照的意义在于「序号」：管理员看到「3. 张三」之后按下同意，
 * 中间可能又进来两条申请、也可能别人已经处理掉一条。
 * 如果每次都按最新队列重新数一遍序号，按下的「3」很可能就落到别人身上。
 * 所以序号只对「这一屏」有效，超出 TTL 就先刷新、再按 flag 复核目标还在不在。
 *
 * 查询失败的返回**必须**和「队列为空」分开：`ok:false` 表示这次没查到，
 * 不能拿它当「没人申请」去回一句「队列已清空」。
 */
async function loadSnapshot(ctx, groupId, opts = {}) {
  const force = Boolean(opts.force);
  const key = String(groupId ?? '');
  const prev = state.snapshots.get(key);

  if (!force && prev && Date.now() - prev.at < state.cfg.ttlMs) {
    return { ok: true, snap: prev, cached: true };
  }

  if (typeof ctx.getPendingRequests !== 'function') {
    return { ok: false, error: '当前框架没有 ctx.getPendingRequests，查不了待审队列' };
  }

  let res;
  try {
    res = await ctx.getPendingRequests();
  } catch (e) {
    ctx.logger.error(`查询待审队列异常：${e?.stack ?? e}`);
    return { ok: false, error: e?.message ?? String(e) };
  }

  if (!res || res.ok !== true) {
    // error 里带的是协议端原话，管理员看不懂也没关系，日志里有；回执给一句人话就够
    return { ok: false, error: String(res?.error ?? '查询返回失败') };
  }

  const all = Array.isArray(res.list) ? res.list : [];
  const mine = [];
  let other = 0;
  let unknown = 0;

  for (const raw of all) {
    if (!raw || typeof raw !== 'object') continue;
    const gid = raw.groupId === undefined || raw.groupId === null ? '' : String(raw.groupId);
    if (!gid) {
      // 没有群号的申请不能拿来在某个群里按序号处理：批错群比不批更糟
      unknown += 1;
      continue;
    }
    if (gid !== key) {
      other += 1;
      continue;
    }
    mine.push({ ...raw, _handled: null });
  }

  // 刷新后把「本会话已处理」的标记按 flag 带过来，避免同一条被重复展示、重复处理
  if (prev) {
    const handled = new Map();
    for (const e of prev.list) {
      if (!e._handled) continue;
      handled.set(String(e.flag ?? e.request ?? ''), e._handled);
    }
    for (const e of mine) {
      const k = String(e.flag ?? e.request ?? '');
      if (handled.has(k)) e._handled = handled.get(k);
    }
  }

  const snap = { at: Date.now(), list: mine, other, unknown, total: all.length };
  state.snapshots.set(key, snap);
  ctx.logger.info(`队列已刷新：本群 ${mine.length} 条，其它群 ${other} 条，缺群号 ${unknown} 条`);
  return { ok: true, snap, cached: false };
}

/** 从快照里按 1 起的序号取一条，顺带把「越界 / 已处理」这些情况说清楚。 */
function pickEntry(snap, index) {
  const list = Array.isArray(snap?.list) ? snap.list : [];
  const n = Number(index);

  if (!Number.isInteger(n) || n < 1) {
    return { ok: false, code: 'bad-index', error: '序号要写正整数，例如：审核 同意 3' };
  }
  if (n > list.length) {
    return {
      ok: false,
      code: 'out-of-range',
      error: `序号超出范围：本群当前队列只有 ${list.length} 条`,
    };
  }

  const entry = list[n - 1];
  if (entry._handled) {
    return {
      ok: false,
      code: 'already',
      error: `第 ${n} 条已经处理过了（${entry._handled}），不用再操作一次`,
    };
  }
  return { ok: true, entry, snap, index: n };
}

/**
 * 取一条「可以被处理」的申请。
 *
 * 三种情况：
 *   ① 没有快照        → 拉一次新的，按新队列的序号取（管理员不发「审核」直接下指令也支持）
 *   ② 快照还新鲜      → 直接用，序号就是管理员刚才看到的那一屏
 *   ③ 快照过期        → 先刷新，然后**按 flag 找回同一条**；找不回来说明它已经不在队列里，
 *                       这时宁可拒绝执行，也不能让「3」落到刷新后站在 3 号位的另一个人身上
 */
async function resolveEntry(ctx, groupId, index) {
  const key = String(groupId ?? '');
  const prev = state.snapshots.get(key);
  const n = Number(index);

  if (!prev) {
    const r = await loadSnapshot(ctx, groupId, { force: true });
    if (!r.ok) return { ok: false, code: 'query-failed', error: r.error };
    return pickEntry(r.snap, n);
  }

  if (Date.now() - prev.at < state.cfg.ttlMs) {
    return pickEntry(prev, n);
  }

  const seen = prev.list[n - 1];
  const r = await loadSnapshot(ctx, groupId, { force: true });
  if (!r.ok) {
    // 刷新失败但手里还有旧快照：继续用旧的。flag 本身可能仍然有效，
    // 真失效了 setGroupAddRequest 会明确报错，比在这里凭空拒绝更有信息量。
    ctx.logger.warn(`刷新队列失败，改用缓存快照：${r.error}`);
    return pickEntry(prev, n);
  }

  if (!seen) return pickEntry(r.snap, n);

  const flag = String(seen.flag ?? seen.request ?? '');
  const again = r.snap.list.find(
    (e) => String(e.flag ?? e.request ?? '') === flag && !e._handled
  );
  if (!again) {
    return {
      ok: false,
      code: 'gone',
      error: '这条申请已经不在待审队列里了（可能被别人处理或已失效），请先发「审核」重新看一屏',
    };
  }
  return { ok: true, entry: again, snap: r.snap, index: r.snap.list.indexOf(again) + 1 };
}

// ─────────────────────────── 权限 ───────────────────────────

/**
 * 判断发指令的人是不是群主 / 管理员。
 *
 * 返回三态，而不是简单的 true/false：
 * - 'yes'    确认是管理员
 * - 'no'     确认不是
 * - 'unknown' 判断不了（拿不到真实 QQ 号，或查询失败）
 *
 * 为什么必须区分后两者：真实 QQ 号要 OneBot 那条腿提供，而那条腿可能长时间
 * 不在线（比如被腾讯判验证失效下线）。这时只有官方 openid，查成员身份查不了。
 * 如果把「判断不了」也当成「不是管理员」，群主发指令会收到「只有管理员能用」，
 * 而他明明是群主——问题会被误判成权限配置错了，永远查不到真正原因。
 *
 * 判错的代价：多问一句 vs 随便谁都能放人进群。所以拿不准时一律拒绝执行，
 * 只是把「为什么拒绝」说清楚。
 */
async function isAdmin(ctx, msg) {
  const groupId = String(msg?.groupId ?? '').trim();
  const userId = String(msg?.userId ?? '').trim();
  // 稳定标识：优先 QQ 号，没有就用 openid。白名单用它匹配，
  // 这样 OneBot 离线期间也能把某个 openid 配成管理员。
  const senderKey = String(msg?.senderKey ?? userId).trim();

  if (!groupId) return 'no';
  // 事件里直接给了角色，最可靠，不用查
  if (msg.role === 'owner' || msg.role === 'admin') return 'yes';
  // 白名单：两种标识都认
  if (senderKey && state.cfg.extraAdmins.has(senderKey)) return 'yes';
  if (userId && state.cfg.extraAdmins.has(userId)) return 'yes';

  // 以下都要查成员身份，而查询接口必须真实 QQ 号
  if (!userId) {
    ctx.logger.warn(
      `判断 ${senderKey || '(未知)'} 在群 ${groupId} 的身份失败：拿不到真实 QQ 号` +
        `（OneBot 侧离线，当前只有官方 openid）。` +
        `可以把他加进 extraAdmins，或等 OneBot 恢复。`
    );
    return 'unknown';
  }

  const key = `${groupId}:${userId}`;
  const cached = state.roleCache.get(key);
  if (cached && Date.now() - cached.at < ROLE_CACHE_MS) {
    return cached.role === 'owner' || cached.role === 'admin' ? 'yes' : 'no';
  }

  if (typeof ctx.getGroupMemberInfo !== 'function') return 'unknown';
  try {
    const member = await ctx.getGroupMemberInfo(groupId, userId);
    const role = String(member?.role ?? '');
    state.roleCache.set(key, { role, at: Date.now() });
    return role === 'owner' || role === 'admin' ? 'yes' : 'no';
  } catch (e) {
    ctx.logger.warn(`查 ${userId} 在群 ${groupId} 的身份失败，暂时按非管理员处理：${e?.message ?? e}`);
    return 'unknown';
  }
}

// ─────────────────────────── 指令实现 ───────────────────────────

/** 列出待审申请。force=true 时无视缓存重新拉。 */
async function handleList(ctx, msg, force) {
  const r = await loadSnapshot(ctx, msg.groupId, { force });
  if (!r.ok) {
    await reply(ctx, msg, [
      '❌ 查询待审队列失败。',
      `原因：${r.error}`,
      '这不代表没人申请——只是这次没查到，稍后再试一次「审核 刷新」。',
    ].join('\n'));
    return;
  }

  const groupName = r.snap.list.find((e) => e.groupName)?.groupName ?? '';
  await reply(
    ctx,
    msg,
    formatPendingList(r.snap.list, {
      groupId: msg.groupId,
      groupName,
      max: state.cfg.maxList,
      blacklist: state.blacklist,
      keywords: state.keywords,
      prefix: state.cfg.prefix,
      other: r.snap.other,
      unknown: r.snap.unknown,
      cached: Boolean(r.cached),
      ttlSec: state.cfg.ttlSec,
    })
  );
}

/** 看某一条的详情。 */
async function handleShow(ctx, msg, index) {
  const r = await resolveEntry(ctx, msg.groupId, index);
  if (!r.ok) {
    await reply(ctx, msg, `❌ ${r.error}`);
    return;
  }
  await reply(
    ctx,
    msg,
    formatEntryDetail(r.entry, r.index, {
      blacklist: state.blacklist,
      keywords: state.keywords,
      prefix: state.cfg.prefix,
    })
  );
}

/** 同意某一条。 */
async function handleApprove(ctx, msg, index) {
  const r = await resolveEntry(ctx, msg.groupId, index);
  if (!r.ok) {
    await reply(ctx, msg, `❌ ${r.error}`);
    return;
  }

  const entry = r.entry;
  const userId = String(entry.userId ?? '').trim();

  // 黑名单 / 关键词在「同意」这一步再拦一次：
  // 配置可能是后改的，或者管理员手滑指到了带 ⛔ 的那一条。
  const hit = matchFilter(entry, state.blacklist, state.keywords);
  if (hit.hit) {
    // 提示只针对**实际命中的那条规则**：关键词命中时让管理员去「移出黑名单」，
    // 他会照做然后发现还是被挡，白折腾一轮。
    const reasons = hit.reasons ?? [];
    const lines = [`⛔ 第 ${r.index} 条命中${hit.reason}，不能直接放行。`];
    if (reasons.some((x) => x.startsWith('黑名单'))) {
      lines.push(`确实要放行就先移出黑名单：「${cmdLabel()} 黑名单 -${userId || 'QQ号'}」；`);
    }
    if (reasons.some((x) => x.startsWith('附言命中'))) {
      lines.push('附言命中关键词只能改 plugin.json 的 blockedKeywords 再重启，指令改不了。');
    }
    lines.push(`不放行就用：「${cmdLabel()} 拒绝 ${r.index} ${hit.reason}」。`);
    await reply(ctx, msg, lines.join('\n'));
    return;
  }

  const res = await applyRequest(ctx, entry, true, state.cfg.approveReason);
  if (!res.ok) {
    state.stats.failed += 1;
    ctx.logger.error(`同意失败（${userId || '未知'}）：${res.error ?? '未知原因'}`);
    await reply(ctx, msg, [
      `❌ 同意失败：第 ${r.index} 条 ${typeLabel(entry.subType)}（${userId || '未知'}）。`,
      `原因：${res.error ?? '未知原因'}`,
      '这条申请没有从队列里移除，可以重试；如果一直失败，多半是它已经被别人处理过了。',
    ].join('\n'));
    return;
  }

  entry._handled = `已同意 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
  state.stats.approved += 1;
  ctx.logger.info(`同意 ${typeLabel(entry.subType)}：${userId || '未知'}（群 ${msg.groupId}）`);

  const lines = [`✅ 已同意：第 ${r.index} 条 ${typeLabel(entry.subType)} ${entry.nickname ?? ''}（QQ ${userId || '未知'}）`];

  if (state.cfg.notifyOnApprove && userId) {
    const ack = await safeSendPrivate(
      ctx,
      userId,
      fill(state.cfg.approveTemplate, {
        nickname: entry.nickname ?? '',
        userId,
        groupId: String(msg.groupId ?? ''),
        groupName: entry.groupName ?? String(msg.groupId ?? ''),
      })
    );
    if (ack.ok) {
      state.stats.notified += 1;
    } else {
      state.stats.notifyFailed += 1;
      lines.push(`（ℹ️ 私聊通知未发出：${ack.error}）`);
    }
  }

  await reply(ctx, msg, lines.join('\n'));
}

/** 拒绝某一条，并尽力私聊告知。 */
async function handleReject(ctx, msg, index, reasonInput) {
  const r = await resolveEntry(ctx, msg.groupId, index);
  if (!r.ok) {
    await reply(ctx, msg, `❌ ${r.error}`);
    return;
  }

  const entry = r.entry;
  const userId = String(entry.userId ?? '').trim();
  const reason = String(reasonInput ?? '').trim() || state.cfg.rejectReason;

  const res = await applyRequest(ctx, entry, false, reason);
  if (!res.ok) {
    state.stats.failed += 1;
    ctx.logger.error(`拒绝失败（${userId || '未知'}）：${res.error ?? '未知原因'}`);
    await reply(ctx, msg, [
      `❌ 拒绝失败：第 ${r.index} 条 ${typeLabel(entry.subType)}（${userId || '未知'}）。`,
      `原因：${res.error ?? '未知原因'}`,
      '这条申请没有从队列里移除，可以重试。',
    ].join('\n'));
    return;
  }

  entry._handled = `已拒绝（${reason}）`;
  state.stats.rejected += 1;
  ctx.logger.info(`拒绝 ${typeLabel(entry.subType)}：${userId || '未知'}，理由：${reason}（群 ${msg.groupId}）`);

  const lines = [
    `✅ 已拒绝：第 ${r.index} 条 ${typeLabel(entry.subType)} ${entry.nickname ?? ''}（QQ ${userId || '未知'}）`,
    `理由：${reason}`,
  ];

  // 通知失败只补一句，不回滚已经做出的拒绝，也不让指令本身失败
  const ack = await notifyRejected(ctx, entry, reason);
  if (ack.ok) {
    state.stats.notified += 1;
    lines.push('已私聊告知申请人。');
  } else {
    state.stats.notifyFailed += 1;
    lines.push(`（⚠️ 私聊通知未发出：${ack.error}；拒绝本身已生效）`);
  }

  await reply(ctx, msg, lines.join('\n'));
}

/**
 * 私聊告知被拒。
 *
 * 邀请类申请的「申请人」其实是被邀请的人（接口里拿不到他），
 * 能通知的只有邀请人，所以文案换成「你邀请他人…的请求未通过」。
 * 文案错了比不发更糟，这里按 subType 分开。
 */
async function notifyRejected(ctx, entry, reason) {
  // 官方来源没有 QQ 号（只有 openid），私聊通知根本发不出去。
  // 而且申请人此刻还没进群，本来也没有可通知的渠道——
  // 这不是失败，是这条腿的能力边界，所以不算进 notifyFailed。
  if (entry?.origin === 'official') {
    return { ok: true, skipped: true, reason: '官方来源无 QQ 号，不发送私聊通知' };
  }

  const userId = String(entry?.userId ?? '').trim();
  if (!userId) return { ok: false, error: '没有可通知的 QQ 号' };

  const template = entry.subType === 'invite' ? state.cfg.inviteTemplate : state.cfg.rejectTemplate;
  const text = fill(template, {
    nickname: entry.nickname ?? '',
    userId,
    groupId: String(entry.groupId ?? ''),
    groupName: entry.groupName ?? String(entry.groupId ?? ''),
    reason,
  });

  const ack = await safeSendPrivate(ctx, userId, text);
  if (!ack.ok) ctx.logger.warn(`拒绝通知未送达 ${userId}：${ack.error ?? '未知原因'}`);
  return ack;
}

/** 黑名单的查看与增删（运行时，重启回到 plugin.json）。 */
async function handleBlacklist(ctx, msg, parsed) {
  const op = parsed.blacklistOp ?? 'list';
  const label = cmdLabel();

  if (op === 'list') {
    const ids = [...state.blacklist];
    const shown = ids.slice(0, 30).join('、');
    await reply(ctx, msg, [
      `【黑名单 · ${ids.length} 人】`,
      ids.length ? shown + (ids.length > 30 ? ' …' : '') : '（空）',
      '',
      `增删：${label} 黑名单 +123456789 / -123456789`,
      '只对之后的申请自动拒绝，也会拦住「同意」；重启后回到 plugin.json 里的 blacklistUserIds。',
    ].join('\n'));
    return;
  }

  const ids = Array.isArray(parsed.userIds) ? parsed.userIds : [];
  if (op === 'add') ids.forEach((id) => state.blacklist.add(id));
  else ids.forEach((id) => state.blacklist.delete(id));

  ctx.logger.info(`管理员 ${msg.userId ?? '未知'} ${op === 'add' ? '加入' : '移出'}黑名单：${ids.join('、')}`);
  await reply(ctx, msg, [
    `${op === 'add' ? '已加入' : '已移出'}黑名单：${ids.join('、')}`,
    `当前黑名单 ${state.blacklist.size} 人（仅本次运行有效）。`,
    '已经进群的人不会被自动踢出。',
  ].join('\n'));
}

/** 本次运行的统计。 */
async function handleStats(ctx, msg) {
  const s = state.stats;
  const snap = state.snapshots.get(String(msg.groupId));
  await reply(ctx, msg, [
    '【入群审核 · 本次运行】',
    `已同意 ${s.approved} · 已拒绝 ${s.rejected} · 操作失败 ${s.failed}`,
    `私聊通知：成功 ${s.notified} · 失败 ${s.notifyFailed}`,
    `黑名单 ${state.blacklist.size} 人 · 关键词 ${state.keywords.length} 个`,
    `队列缓存：${snap ? `${Math.max(0, Math.round((Date.now() - snap.at) / 1000))} 秒前，${snap.list.length} 条` : '尚未查询'}`,
    '',
    '统计与名单都是内存态，重启清零。',
  ].join('\n'));
}

/** 用法说明。 */
function helpText() {
  const l = cmdLabel();
  return [
    `【入群审核 · 用法（前缀「${state.cfg.prefix || '无，/审核 或 审核 都行'}」）】`,
    `${l}                    查看本群积压的待审申请`,
    `${l} 刷新               强制重新拉取队列`,
    `${l} 3                  查看第 3 条的详情`,
    `${l} 同意 3              同意第 3 条`,
    `${l} 拒绝 3 广告         拒绝第 3 条，并私聊告知理由`,
    `${l} 黑名单              查看黑名单`,
    `${l} 黑名单 +123456789   拉黑（之后的申请直接拒）`,
    `${l} 黑名单 -123456789   取消拉黑`,
    `${l} 状态                本次运行的处理统计`,
    '',
    '只有群主和管理员能用。序号只对刚才那一屏有效，过期会自动按凭据复核。',
  ].join('\n');
}

/** 解析失败时的人话提示。 */
function invalidHint(parsed) {
  const l = cmdLabel();
  const detail = parsed?.detail ? `「${parsed.detail}」` : '';
  switch (parsed?.code) {
    case 'missing-index':
      return `要给序号。例如：${l} 同意 3`;
    case 'bad-index':
      return `序号要写正整数（收到 ${detail}）。例如：${l} 同意 3`;
    case 'missing-action':
      return `要用 ${l} 后面跟动作，发「${l} 帮助」看用法。`;
    case 'bad-blacklist-op':
      return `黑名单只认 +QQ号 / -QQ号 / 列表（收到 ${detail}）。`;
    case 'no-user-id':
      return `没识别到合法 QQ 号。用法：${l} 黑名单 +123456789`;
    default:
      return `没看懂 ${detail}。发「${l} 帮助」看用法。`;
  }
}

// ─────────────────────────── 钩子 ───────────────────────────

/** 加载：读配置并打一行「当前生效的是什么」，配置读错第一时间能看出来。 */
export async function plugin_init(ctx) {
  applyConfig(ctx);
  ctx.logger.info(
    `入群审核已就绪：前缀「${state.cfg.prefix || '(无)'}」，黑名单 ${state.blacklist.size} 人，` +
      `关键词 ${state.keywords.length} 个，自动拒绝命中 ${state.cfg.autoReject ? '开' : '关'}，` +
      `快照有效期 ${state.cfg.ttlSec}s`
  );
  if (typeof ctx.getPendingRequests !== 'function') {
    ctx.logger.warn('当前框架没有 ctx.getPendingRequests，「审核」查不了队列');
  }
  if (typeof ctx.setGroupAddRequest !== 'function') {
    ctx.logger.warn('当前框架没有 ctx.setGroupAddRequest，只能看不能批');
  }
}

/** 卸载：清空所有内存态，避免热重载后旧名单、旧快照串到新实例。 */
export async function plugin_cleanup(ctx) {
  state.blacklist.clear();
  state.keywords = [];
  state.snapshots.clear();
  state.roleCache.clear();
  state.stats = { approved: 0, rejected: 0, failed: 0, notified: 0, notifyFailed: 0 };
  ctx.logger.info('入群审核已卸载，名单、快照与统计已清空');
}

/**
 * 申请事件：黑名单 / 附言关键词命中就直接拒。
 *
 * 只认入群申请（group-apply）。入群邀请是「别人把机器人拉进群」，
 * 那个动作影响面更大，应该由真人点头（需要的话用 auto-approve 插件的开关）。
 *
 * 返回 true 表示「这条我处理了」，后面的插件（例如 auto-approve）不再看到它，
 * 避免同一条申请被两个插件各批一次、第二次必然因 flag 失效而失败。
 * 没命中就返回 false，把决定权原样交回去。
 */
export async function plugin_onrequest(ctx, req) {
  try {
    if (!req || typeof req !== 'object') return false;
    if (req.kind !== 'group-apply') return false;
    if (!state.cfg.autoReject) return false;

    const isOfficial = req.origin === 'official';

    // 匹配依据按来源换：
    //   官方没有 QQ 号（只有 openid），也没有「附言」，
    //   但它有 verify_message（申请人填的验证消息）和 risk_tips（平台风险提示）。
    // 黑名单只存 QQ 号，所以 openid 申请只能靠关键词 + 风险提示拦，
    // 这是官方腿的能力边界，不是漏做。
    const matchText = isOfficial ? req.verifyInfo?.verifyMessage : req.comment;
    const hit = matchFilter(
      { userId: req.userId, comment: matchText },
      state.blacklist,
      state.keywords
    );
    // 平台标了风险（warning_tips / top_tips）时**只提醒、不自动拒**：
    // top_tips 是「命中风控规则」，warning_tips 只是「可疑」——
    // 后者误杀率不低，而拒错的代价是一个真人被挡在门外。
    // 真要按风险自动拒，把下面这个 if 的 return false 去掉即可。
    if (isOfficial && req.riskTips && !hit.hit) {
      ctx.logger.warn(
        `入群申请带风险提示 ${req.riskTips}，未自动处理，请管理员人工确认：` +
          `${req.memberOpenid?.slice(0, 8) ?? '未知'}…`
      );
      return false;
    }
    if (!hit.hit) return false;
    const reason = hit.reason;

    const entry = {
      origin: isOfficial ? 'official' : 'onebot',
      flag: req.flag,
      joinRequestId: req.joinRequestId,
      memberOpenid: req.memberOpenid,
      groupOpenid: req.groupOpenid,
      subType: isOfficial
        ? req.applySource === 'invited' ? 'invite' : 'add'
        : req.subType === 'invite' ? 'invite' : 'add',
      userId: req.userId,
      nickname: req.nickname ?? '',
      groupId: req.groupId,
      comment: matchText,
    };

    const res = await applyRequest(ctx, entry, false, reason);
    if (!res.ok) {
      ctx.logger.error(`自动拒绝失败（${req.userId ?? req.memberOpenid ?? '未知'}，${reason}）：${res.error ?? '未知原因'}`);
      state.stats.failed += 1;
      // 即使失败也认领这条申请：交回给「自动同意」插件反而可能把黑名单放进来
      return true;
    }

    state.stats.rejected += 1;
    ctx.logger.info(`自动拒绝入群申请：${req.userId ?? req.memberOpenid ?? '未知'}（${reason}）`);

    const ack = await notifyRejected(ctx, entry, reason);
    if (ack.ok) state.stats.notified += 1;
    else state.stats.notifyFailed += 1;

    return true;
  } catch (e) {
    ctx.logger.error(`自动拒绝时出现未捕获异常：${e?.stack ?? e}`);
    // 出了异常就不认领，让后面的插件/真人接手；总比默默吞掉一条申请好
    return false;
  }
}

/**
 * 群内指令入口。
 *
 * 三条铁律：
 *   ① 不是审核指令 → return false，群里的普通聊天必须照常往后走
 *   ② 是审核指令但不是管理员 → 回一句「只有管理员能用」，并吃掉这条（不再让别的插件把它当聊天）
 *   ③ 任何内部异常都在这里收口，不许冒到框架的 dispatch 里去
 */
export async function plugin_onmessage(ctx, msg) {
  try {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.isSelf) return false;
    if (msg.kind !== 'group' || !msg.groupId) return false;

    const text = normalizeText(msg.text);
    if (!text) return false;

    const parsed = parseReviewCommand(text, { prefix: state.cfg.prefix });
    if (!parsed || parsed.kind === 'none') return false;

    const adminState = await isAdmin(ctx, msg);
    if (adminState !== 'yes') {
      const who = msg.senderKey ?? msg.userId ?? '未知';
      if (adminState === 'unknown') {
        // 判断不了和「确定不是」必须分开说：否则群主会以为自己权限没了
        ctx.logger.info(`无法判断 ${who} 的身份，已拒绝审核指令`);
        await reply(ctx, msg, [
          '⚠️ 暂时没法确认你的身份，所以没执行。',
          '',
          '原因：现在只能拿到你的 openid，查不到你在群里的角色',
          '（真实 QQ 号那条通道当前离线）。',
          '',
          '等那条通道恢复后再试，或者把你这时的 openid 加进管理员白名单。',
        ].join('\n'));
      } else {
        ctx.logger.info(`非管理员 ${who} 尝试使用审核指令，已拒绝`);
        await reply(ctx, msg, '只有管理员能用这些指令（群主或管理员）。');
      }
      return true;
    }

    switch (parsed.kind) {
      case 'list':
        await handleList(ctx, msg, false);
        return true;
      case 'refresh':
        await handleList(ctx, msg, true);
        return true;
      case 'show':
        await handleShow(ctx, msg, parsed.index);
        return true;
      case 'approve':
        await handleApprove(ctx, msg, parsed.index);
        return true;
      case 'reject':
        await handleReject(ctx, msg, parsed.index, parsed.reason);
        return true;
      case 'blacklist':
        await handleBlacklist(ctx, msg, parsed);
        return true;
      case 'stats':
        await handleStats(ctx, msg);
        return true;
      case 'help':
        await reply(ctx, msg, helpText());
        return true;
      default:
        await reply(ctx, msg, invalidHint(parsed));
        return true;
    }
  } catch (e) {
    ctx.logger.error(`处理审核指令异常：${e?.stack ?? e}`);
    try {
      await reply(ctx, msg, '处理这条指令时出错了，详情见日志。');
    } catch {
      // 连回复都失败就没什么能做的了，日志已经记过
    }
    return true;
  }
}

/** 通知事件：本插件不需要，但保留钩子方便以后接「退群时清身份缓存」这类逻辑。 */
export async function plugin_onnotice(ctx, notice) {
  ctx.logger.debug(`收到通知事件：${String(notice?.kind ?? notice?.type ?? 'unknown')}（本插件不处理）`);
  return false;
}

/**
 * 只给离线测试（dry-run.mjs）用的只读入口。
 *
 * 框架从不调用它；放在这里是因为「快照过期后仍按 flag 复核同一条申请」
 * 这条最关键的防护，只能通过观察快照时间来构造场景，否则没法测。
 * 别在业务代码里依赖这个导出。
 */
export function __state() {
  return state;
}

// ─────────────────────────── 设置中心（plugin_settings） ───────────────────────────

/**
 * 给「设置中心」用的功能清单。
 *
 * 每一项的 `say` 就是用户手打的那句指令；设置中心点按钮时把它当成一条群消息
 * 交回本插件，所以权限判断、回执、快照过期复核全走现成那条路，
 * 不会出现「按钮和手打两种行为」。
 *
 * 只列**不需要序号**的指令：`审核 同意 3` 里的 3 依赖上一屏的快照，
 * 按钮点下去那一屏早过期了，列出来只会骗人。
 */
export function plugin_settings() {
  const l = cmdLabel();
  return {
    summary: '审批入群申请：黑名单与屏蔽词先拒，其余按设置放行',
    groups: [
      {
        name: '入群审核',
        items: [
          { label: '待审', say: l },
          { label: '刷新', say: `${l} 刷新` },
          { label: '统计', say: `${l} 状态` },
          { label: '黑名单', say: `${l} 黑名单` },
          { label: '用法', say: `${l} 帮助` },
        ],
      },
    ],
  };
}

// ─────────────────────── 配置项自报（供设置中心渲染） ───────────────────────
//
// 写法对齐 kakake 的 plugin_config_schema：一个静态数组，框架直接读，
// 不需要函数、不需要回调。设置中心拿它把 key 渲染成中文标签 + 一句说明，
// 布尔项直接画成可点的开关（点了真的改 config.json 并重载本插件）。
//
// 这里的 key 必须与 plugin.json 的 defaults 同名，否则设置面板指向一个
// 不存在的项 —— 那条 dry-run 断言会拦住。

export const plugin_config_schema = [
  { key: 'autoRejectOnRequest', type: 'boolean', label: '命中即拒', default: true, reactive: true,
    description: '申请命中黑名单或屏蔽词就自动拒绝，不用等人点' },
  { key: 'notifyOnApprove', type: 'boolean', label: '通过也通知', default: false, reactive: true,
    description: '通过之后也私聊申请人，默认只通知拒绝' },
  { key: 'commandPrefix', type: 'string', label: '指令前缀', default: '',
    description: '审批指令要加的前缀；留空就是直接说「通过」「拒绝」' },
  { key: 'blacklistUserIds', type: 'string', label: '黑名单QQ', default: '',
    description: '逗号分隔的 QQ 号，这些人申请一律拒' },
  { key: 'blockedKeywords', type: 'string', label: '屏蔽词', default: '',
    description: '申请附言里出现就拒，逗号分隔' },
  { key: 'extraAdminUserIds', type: 'string', label: '额外管理员', default: '',
    description: '除群主和管理员之外，也允许审批的 QQ 号，逗号分隔' },
  { key: 'maxListCount', type: 'number', label: '列表条数', default: 20, reactive: true,
    description: '「待审」一次最多列几条，太多会被平台截断' },
  { key: 'snapshotTtlSec', type: 'number', label: '快照秒数', default: 120,
    description: '待审列表缓存多久，过期后点刷新会重新拉' },
  { key: 'approveReason', type: 'string', label: '通过理由', default: '管理员已通过',
    description: '写进通过回执里的理由' },
  { key: 'rejectReason', type: 'string', label: '拒绝理由', default: '未通过',
    description: '写进拒绝回执、以及模板里的 {reason}' },
  { key: 'rejectNotifyTemplate', type: 'string', label: '拒绝模板', default: '',
    description: '私聊申请人的文案，可用 {groupName} {reason}' },
];
