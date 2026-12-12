/**
 * 自动审核插件（auto-approve）。
 *
 * 本框架有两条腿：OneBot（真实账号）负责收申请、做账号操作；官方机器人负责发消息。
 * 所以一次「同意入群」其实是两件独立的事：
 *   ① ctx.handleRequest 让 OneBot 去点同意——可能失败，因为申请已被别人处理或已过期；
 *   ② ctx.sendToGroup 在群里发欢迎语——也可能失败，因为该群还没配到 openid。
 * 两者失败原因完全不同，必须分开判断、分开记日志；不能用一个「成功」把两种结果糊在一起。
 *
 * 审核顺序：先拒后放。「拒」的规则（黑名单、屏蔽词）不受开关影响，
 * 因为人工接管期间最危险的情况恰好是黑名单被绕过；而「放不放陌生人进来」
 * 才是真人想用「审核开 / 审核关」现场决定的事。
 *
 *   ① 黑名单用户      → 直接拒绝
 *   ② 附言命中屏蔽词  → 直接拒绝
 *   ③ 自动同意开关关  → 不处理，交回框架/真人
 *   ④ 群人数已达上限  → 不自动放行，交人工
 *   ⑤ 其余            → 同意，并在群里发欢迎语
 */

// ─────────────────────────── 常量与纯函数 ───────────────────────────

/** 内存里最多保留多少条审核记录：够「谁进来了」查，又不会把内存吃出一个大数组。 */
const RECORD_LIMIT = 20;

/** 「谁进来了」一次回几条：手机上超过五条就刷屏了。 */
const RECORD_VIEW = 5;

/** 群对象里可能叫「人数」的字段名，各版本命名不一致，全都试一遍。 */
const SIZE_FIELDS = ['memberCount', 'member_count', 'memberNum', 'member_num', 'groupSize', 'group_size', 'count'];

/** 申请类型的中文名，用于日志和记录展示。 */
const KIND_LABEL = {
  'group-apply': '入群申请',
  'group-invite': '入群邀请',
  friend: '好友申请',
};

/**
 * 把配置里的「逗号分隔字符串」或数组统一成字符串数组。
 * 配置项在 plugin.json 里是字符串（方便用户直接写），但用户覆盖时也可能写成数组，
 * 两种都吃下，省得调用方到处判断类型。
 */
function toList(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v ?? '').trim()).filter(Boolean);
  }
  if (typeof value !== 'string') return [];
  // 同时支持中英文逗号、顿号、分号与空白分隔
  return value
    .split(/[,，、;；\s]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

/** 读一个布尔配置：兼容 true / "true" / 1 / "1"，其它一律回退。 */
function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on', '开'].includes(v)) return true;
    if (['false', '0', 'no', 'off', '关'].includes(v)) return false;
  }
  return fallback;
}

/** 读一个数字配置：非法值（空串、NaN、负数）回退，避免把上限算成 0 把所有人都挡住。 */
function toNumber(value, fallback) {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? '').replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

/** 把时间戳格式化成 HH:MM:SS，记录里只关心「什么时候」，日期靠日志。 */
function formatTime(at) {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * 填欢迎语模板。
 * 只替换认识的占位符；不认识的保持原样，这样管理员一眼能看出模板写错了，
 * 而不是发出一个被清空的句子。
 */
function fillTemplate(template, vars) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (whole, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) && vars[key] != null ? String(vars[key]) : whole
  );
}

/** 从任意对象里挑出人数，挑不到返回 undefined（调用方据此决定「未知」而不是当成 0）。 */
function pickSize(source) {
  if (!source || typeof source !== 'object') return undefined;
  for (const field of SIZE_FIELDS) {
    const v = source[field];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number.parseInt(v.trim(), 10);
  }
  return undefined;
}

// ─────────────────────────── 运行时状态 ───────────────────────────

/**
 * 全部是内存态：不做持久化。
 * 理由——审核开关和临时黑名单是「现场处置」用的，重启后回到 plugin.json 的配置
 * 反而比带着上次的临时状态更可预期；真要长期生效就改 plugin.json。
 */
const state = {
  /** 自动同意的运行时开关，初始值来自 ctx.config.autoApprove。 */
  autoApprove: true,
  /** 黑名单 QQ 号集合：Set 便于 O(1) 判断，也天然去重。 */
  blacklist: new Set(),
  /** 最近审核记录，新的在前。 */
  records: [],
  /** 群人数缓存：同一群反复有人申请时不必每次都去问框架。 */
  groupSizes: new Map(),
  /** 只把「框架缺能力」的警告打一次，免得每条申请刷一行日志。 */
  warnedNoHandleRequest: false,
};

/** 把 plugin.json（含用户覆盖）里的值读进运行时状态。 */
function applyConfig(ctx) {
  state.autoApprove = toBool(ctx.config?.autoApprove, true);
  state.blacklist = new Set(toList(ctx.config?.blacklistUserIds));
}

/** 记一条审核记录；approve 表示「最终有没有让他进来」，失败也记，免得查询时给出假结论。 */
function addRecord(kind, userId, groupId, approve, reason) {
  state.records.unshift({
    at: Date.now(),
    kind,
    userId: String(userId ?? ''),
    groupId: String(groupId ?? ''),
    approve: Boolean(approve),
    reason: String(reason ?? ''),
  });
  // 只留最近若干条：审核记录是给人看的，不是审计日志
  if (state.records.length > RECORD_LIMIT) {
    state.records.length = RECORD_LIMIT;
  }
}

/**
 * 统一调用 ctx.handleRequest 的包装。
 *
 * 为什么单独包一层：这是唯一会「真的改变别人能不能进群」的调用，
 * 它可能因为框架版本不同、申请已过期、OneBot 掉线等原因抛异常。
 * 任何一条申请都不能把插件搞挂，所以这里把异常收成一个 {ok:false} 的返回值，
 * 让上层逻辑照常走「失败 → 记日志 → 记录」的路径。
 */
async function decide(ctx, req, approve, reason) {
  if (typeof ctx.handleRequest !== 'function') {
    if (!state.warnedNoHandleRequest) {
      state.warnedNoHandleRequest = true;
      ctx.logger.warn('当前框架的 ctx 还没有 handleRequest，本次申请无法自动处理，交给框架/真人');
    }
    return { ok: false, error: '框架未提供 ctx.handleRequest' };
  }

  try {
    const result = await ctx.handleRequest(req.kind, req.flag, approve, reason);
    if (result && typeof result === 'object') {
      return { ok: Boolean(result.ok), error: result.error ? String(result.error) : undefined };
    }
    // 返回了非对象说明框架实现和约定不一致，按失败处理并说清楚，不假装成功
    return { ok: false, error: 'handleRequest 返回了意外结果' };
  } catch (e) {
    ctx.logger.error(`调用 handleRequest 异常（${req.kind} / ${req.flag}）：${e?.message ?? e}`);
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 查群人数。
 *
 * 现有 ctx 契约里没有「群成员数」这一项，所以按能力探测：
 * 先看缓存，再试几种常见命名，最后从 listGroups() 的结果里捞。
 * 全都拿不到时返回 undefined —— 此时**不**拿它当 0，
 * 否则一次查询失败就会把所有人都当成「群还没满」而放进一群陌生人。
 * 拿不到人数时宁可不设闸，让开关和真人把关。
 */
async function resolveGroupSize(ctx, groupId) {
  if (!groupId) return undefined;

  const cached = state.groupSizes.get(groupId);
  if (typeof cached === 'number') return cached;

  let size;
  try {
    if (typeof ctx.getGroupMemberCount === 'function') {
      const v = await ctx.getGroupMemberCount(groupId);
      size = typeof v === 'number' ? v : pickSize(v);
    }
    if (size === undefined && typeof ctx.getGroupInfo === 'function') {
      size = pickSize(await ctx.getGroupInfo(groupId));
    }
    if (size === undefined && typeof ctx.listGroups === 'function') {
      const list = await ctx.listGroups();
      if (Array.isArray(list)) {
        const hit = list.find((g) => String(g?.groupId ?? g?.group_id ?? '') === String(groupId));
        size = pickSize(hit);
      }
    }
  } catch (e) {
    ctx.logger.debug(`查询群 ${groupId} 人数失败，按未知处理：${e?.message ?? e}`);
  }

  if (typeof size === 'number') state.groupSizes.set(groupId, size);
  return size;
}

/** 同意成功后把缓存人数 +1，让上限判断在同一天的多条申请之间保持大致准确。 */
function bumpGroupSize(groupId) {
  const cached = state.groupSizes.get(groupId);
  if (typeof cached === 'number') state.groupSizes.set(groupId, cached + 1);
}

/**
 * 发欢迎语。
 *
 * 即使发失败也不回滚已经做出的「同意」——人已经进群了，这时候再去撤，
 * 只会在群里留下一条莫名其妙的拒绝。所以这里失败只记 warn。
 */
async function sendWelcome(ctx, req, userId, groupId) {
  const template = String(ctx.config?.welcomeTemplate ?? '').trim();
  if (!template || !groupId) return;

  const nickname = String(req.nickname ?? '').trim() || userId || '新成员';
  const text = fillTemplate(template, {
    userId: userId || '未知',
    nickname,
    groupId,
    inviterId: String(req.inviterId ?? ''),
  });

  try {
    const ack = await ctx.sendToGroup(groupId, text);
    if (!ack || !ack.ok) {
      ctx.logger.warn(`欢迎语发送失败（群 ${groupId}）：${ack?.error ?? '未知原因'}`);
    }
  } catch (e) {
    ctx.logger.warn(`欢迎语发送异常（群 ${groupId}）：${e?.message ?? e}`);
  }
}

/** 拒绝一条申请并落记录。 */
async function rejectRequest(ctx, req, reason) {
  const result = await decide(ctx, req, false, reason);
  if (result.ok) {
    ctx.logger.info(`拒绝${KIND_LABEL[req.kind] ?? req.kind}：${req.userId ?? '未知'}（${reason}）`);
    addRecord(req.kind, req.userId, req.groupId, false, reason);
  } else {
    // 拒绝没成功比同意没成功更值得警惕：人可能还在外面排队，也可能已经被放进来了
    ctx.logger.error(`拒绝失败（${req.userId ?? '未知'}，${reason}）：${result.error ?? '未知原因'}`);
    addRecord(req.kind, req.userId, req.groupId, false, `${reason}｜拒绝操作失败：${result.error ?? '未知原因'}`);
  }
  return true;
}

// ─────────────────────────── 申请事件处理 ───────────────────────────

/** 入群申请：黑名单 → 屏蔽词 → 开关 → 人数上限 → 同意并欢迎。 */
async function onGroupApply(ctx, req) {
  const userId = String(req.userId ?? '');
  const groupId = String(req.groupId ?? '');

  // ① 黑名单：先挡人，代价最小也最该优先
  if (userId && state.blacklist.has(userId)) {
    return rejectRequest(ctx, req, `黑名单用户 ${userId}`);
  }

  // ② 附言屏蔽词：诈骗和广告几乎都写在附言里
  const comment = String(req.comment ?? '');
  const blocked = toList(ctx.config?.blockedKeywords).find((kw) => comment.includes(kw));
  if (blocked) {
    return rejectRequest(ctx, req, `附言命中屏蔽词「${blocked}」`);
  }

  // ③ 自动同意被关掉：不碰这条申请，交回框架/真人
  if (!state.autoApprove) {
    ctx.logger.info(`自动审核已关闭，入群申请 ${userId || '未知'} 交人工处理`);
    return false;
  }

  // ④ 人数上限：查询不到人数时按未知处理，不设闸
  const size = await resolveGroupSize(ctx, groupId);
  const max = toNumber(ctx.config?.maxGroupSize, 200);
  if (typeof size === 'number' && max > 0 && size >= max) {
    ctx.logger.warn(`群 ${groupId} 人数 ${size} 已达上限 ${max}，不自动放行 ${userId || '未知'}`);
    addRecord('group-apply', userId, groupId, false, `群人数 ${size} 已达上限 ${max}，交人工`);
    return false;
  }

  // ⑤ 同意
  const reason = `自动审核放行（${typeof size === 'number' ? `群人数 ${size}/${max}` : '人数未知'}）`;
  const result = await decide(ctx, req, true, reason);

  if (!result.ok) {
    ctx.logger.error(`同意入群失败（${userId || '未知'} → 群 ${groupId || '未知'}）：${result.error ?? '未知原因'}`);
    addRecord('group-apply', userId, groupId, false, `同意失败：${result.error ?? '未知原因'}`);
    return true;
  }

  bumpGroupSize(groupId);
  ctx.logger.info(`已同意入群：${userId || '未知'}（${req.nickname ?? '无昵称'}）→ 群 ${groupId || '未知'}，${reason}`);
  addRecord('group-apply', userId, groupId, true, reason);

  // 人已经进来了，欢迎语尽力发
  await sendWelcome(ctx, req, userId, groupId);
  return true;
}

/** 入群邀请（别人把机器人拉进群）：默认不动，开 acceptInvites 才自动同意并在目标群通知。 */
async function onInvite(ctx, req) {
  const groupId = String(req.groupId ?? '');
  const inviterId = String(req.inviterId ?? '');

  if (!toBool(ctx.config?.acceptInvites, false)) {
    // 默认不处理：拉机器人进群这件事影响面比单个申请人更大，应该由真人点头
    ctx.logger.debug(`收到入群邀请（群 ${groupId || '未知'}，邀请人 ${inviterId || '未知'}），acceptInvites=false，不处理`);
    return false;
  }

  const reason = `自动接受入群邀请（邀请人 ${inviterId || '未知'}）`;
  const result = await decide(ctx, req, true, reason);

  if (!result.ok) {
    ctx.logger.error(`接受入群邀请失败（群 ${groupId || '未知'}）：${result.error ?? '未知原因'}`);
    addRecord('group-invite', inviterId, groupId, false, `接受邀请失败：${result.error ?? '未知原因'}`);
    return true;
  }

  ctx.logger.info(`已接受入群邀请：群 ${groupId || '未知'}，邀请人 ${inviterId || '未知'}`);
  addRecord('group-invite', inviterId, groupId, true, reason);

  // 进群后先报个到，让群里知道这个机器人是谁放进来的
  if (groupId) {
    try {
      const ack = await ctx.sendToGroup(
        groupId,
        fillTemplate('已接受 {inviterId} 的邀请进入本群，输入「审核状态」可查看审核配置', {
          inviterId: inviterId || '群成员',
        })
      );
      if (!ack || !ack.ok) {
        ctx.logger.warn(`入群通知发送失败（群 ${groupId}）：${ack?.error ?? '未知原因'}`);
      }
    } catch (e) {
      ctx.logger.warn(`入群通知发送异常（群 ${groupId}）：${e?.message ?? e}`);
    }
  }
  return true;
}

/** 好友申请：默认不动，开 acceptFriend 才自动同意；黑名单同样生效。 */
async function onFriend(ctx, req) {
  const userId = String(req.userId ?? '');

  if (userId && state.blacklist.has(userId)) {
    return rejectRequest(ctx, req, `黑名单用户 ${userId}`);
  }

  if (!toBool(ctx.config?.acceptFriend, false)) {
    ctx.logger.debug(`收到好友申请（${userId || '未知'}），acceptFriend=false，不处理`);
    return false;
  }

  const reason = '自动通过好友申请';
  const result = await decide(ctx, req, true, reason);

  if (!result.ok) {
    ctx.logger.error(`通过好友申请失败（${userId || '未知'}）：${result.error ?? '未知原因'}`);
    addRecord('friend', userId, '', false, `通过失败：${result.error ?? '未知原因'}`);
    return true;
  }

  ctx.logger.info(`已通过好友申请：${userId || '未知'}`);
  addRecord('friend', userId, '', true, reason);
  return true;
}

// ─────────────────────────── 群内管理指令 ───────────────────────────

/** 是否是本插件认识的指令。先判断这个，是为了不误吞群里的普通聊天。 */
function isAdminCommand(text) {
  if (['审核状态', '审核开', '审核关', '谁进来了'].includes(text)) return true;
  return /^黑名单\s*[+-]/.test(text);
}

/** 去掉管理员配置的指令前缀；配了前缀却对不上时返回 null（说明不是在叫本插件）。 */
function stripPrefix(ctx, text) {
  const prefix = String(ctx.config?.adminCommandPrefix ?? '').trim();
  if (!prefix) return text;
  if (!text.startsWith(prefix)) return null;
  return text.slice(prefix.length).trim();
}

/** 生成「审核状态」摘要：一屏之内说清开关、名单规模与关键限制。 */
function buildStatusText(ctx) {
  const blacklist = [...state.blacklist];
  const blacklistText = blacklist.length
    ? `${blacklist.length} 人 —— ${blacklist.slice(0, 10).join('、')}${blacklist.length > 10 ? ' …' : ''}`
    : '空';
  const keywords = toList(ctx.config?.blockedKeywords);
  const max = toNumber(ctx.config?.maxGroupSize, 200);

  return [
    '【自动审核状态】',
    `自动同意入群：${state.autoApprove ? '开' : '关'}`,
    `自动接受邀请：${toBool(ctx.config?.acceptInvites, false) ? '开' : '关'}`,
    `自动通过好友：${toBool(ctx.config?.acceptFriend, false) ? '开' : '关'}`,
    `群人数上限：${max > 0 ? max : '不限'}（查询不到人数时不拦）`,
    `黑名单：${blacklistText}`,
    `屏蔽词：${keywords.length ? `${keywords.length} 个 —— ${keywords.join('、')}` : '空'}`,
    `欢迎语：${String(ctx.config?.welcomeTemplate ?? '').trim() || '未设置'}`,
    `审核记录：${state.records.length} 条（内存，重启清空）`,
    '',
    '注：黑名单与屏蔽词的拒绝不受开关影响。',
    '指令：审核开 / 审核关 / 黑名单 +QQ号 / 黑名单 -QQ号 / 谁进来了',
  ].join('\n');
}

/** 生成「谁进来了」文本：最近几条，通过和拒绝都标出来，避免看起来像全都放进来了。 */
function buildRecordsText() {
  if (!state.records.length) return '暂无审核记录';

  const lines = state.records.slice(0, RECORD_VIEW).map((r, i) => {
    const kind = KIND_LABEL[r.kind] ?? r.kind;
    const who = r.userId || '未知';
    const where = r.groupId ? ` → 群 ${r.groupId}` : '';
    return `${i + 1}. ${formatTime(r.at)} ${kind} ${who}${where} ${r.approve ? '✅ 通过' : '⛔ 未放行'} — ${r.reason}`;
  });

  return ['【最近审核记录】', ...lines].join('\n');
}

/** 处理黑名单增删指令，返回是否已处理。 */
async function handleBlacklistCommand(ctx, msg, text) {
  const matched = /^黑名单\s*([+-])\s*(.+)$/.exec(text);
  if (!matched) return false;

  const adding = matched[1] === '+';
  // 允许一次写多个号：现场处置时往往要连着拉黑一串
  const nums = matched[2]
    .split(/[,，、;；\s]+/)
    .map((s) => s.replace(/[^\d]/g, ''))
    .filter((s) => /^\d{5,12}$/.test(s));

  if (!nums.length) {
    await ctx.reply(msg, '没识别到合法 QQ 号。用法：黑名单 +123456789 / 黑名单 -123456789');
    return true;
  }

  if (adding) {
    nums.forEach((n) => state.blacklist.add(n));
  } else {
    nums.forEach((n) => state.blacklist.delete(n));
  }

  ctx.logger.info(`管理员 ${msg.senderKey ?? msg.userId ?? '未知'} ${adding ? '加入' : '移出'}黑名单：${nums.join('、')}`);
  await ctx.reply(
    msg,
    [
      adding ? `已加入黑名单：${nums.join('、')}` : `已移出黑名单：${nums.join('、')}`,
      `当前黑名单 ${state.blacklist.size} 人（仅本次运行有效）`,
      '注意：只对之后的申请生效，已经进群的人需要手动踢出。',
    ].join('\n')
  );
  return true;
}

// ─────────────────────────── 对外导出的钩子 ───────────────────────────

/** 插件加载：把配置读进内存态，并提示两条腿的分工，方便排查「批了但没发出去」。 */
export async function plugin_init(ctx) {
  applyConfig(ctx);
  ctx.logger.info(
    `自动审核已就绪：自动同意${state.autoApprove ? '开' : '关'}，黑名单 ${state.blacklist.size} 人，` +
      `人数上限 ${toNumber(ctx.config?.maxGroupSize, 200)}`
  );
  if (typeof ctx.handleRequest !== 'function') {
    ctx.logger.warn('当前 ctx 没有 handleRequest，审核只做判断不会真的同意/拒绝');
  }
}

/** 插件卸载：清掉内存态，避免热重载后旧名单、旧记录串到新实例里。 */
export async function plugin_cleanup(ctx) {
  state.records = [];
  state.blacklist.clear();
  state.groupSizes.clear();
  ctx.logger.info('自动审核已卸载，运行时的名单与记录已清空');
}

/**
 * 申请事件（关键入口）。
 * 整段包一层 try/catch：这是外部事件驱动的最外层，
 * 任何一条格式怪异的申请都不允许把插件带崩。
 */
export async function plugin_onrequest(ctx, req) {
  try {
    if (!req || typeof req !== 'object') return false;

    switch (req.kind) {
      case 'group-apply':
        return await onGroupApply(ctx, req);
      case 'group-invite':
        return await onInvite(ctx, req);
      case 'friend':
        return await onFriend(ctx, req);
      default:
        ctx.logger.debug(`忽略未知申请类型：${String(req.kind)}`);
        return false;
    }
  } catch (e) {
    ctx.logger.error(`处理申请时出现未捕获异常（kind=${String(req?.kind)}，flag=${String(req?.flag)}）：${e?.stack ?? e}`);
    return false;
  }
}

/**
 * 群内管理指令。
 *
 * 只认群主和管理员：审核开关直接决定谁能进群，不能交给任意群成员。
 * 非管理员的指令不回复也不报错，直接放回框架——一来避免和别的插件抢指令，
 * 二来避免把「你有权限吗」刷成一屏噪音。
 */
export async function plugin_onmessage(ctx, msg) {
  try {
    if (!msg || msg.kind !== 'group' || !msg.groupId) return false;

    const raw = String(msg.text ?? '').trim();
    if (!raw) return false;

    const text = stripPrefix(ctx, raw);
    if (!text) return false;

    // 不是本插件的指令就别拦，群里的普通聊天要能继续往后传
    if (!isAdminCommand(text)) return false;

    const role = String(msg.role ?? '');
    if (role !== 'owner' && role !== 'admin') {
      ctx.logger.debug(`非管理员 ${msg.senderKey ?? msg.userId ?? '未知'}（${role || '无身份'}）尝试使用审核指令，已忽略`);
      return false;
    }

    if (text === '审核状态') {
      await ctx.reply(msg, buildStatusText(ctx));
      return true;
    }

    if (text === '审核开' || text === '审核关') {
      state.autoApprove = text === '审核开';
      ctx.logger.info(`管理员 ${msg.senderKey ?? msg.userId ?? '未知'} 将自动审核切换为${state.autoApprove ? '开' : '关'}`);
      await ctx.reply(
        msg,
        [
          `自动同意入群已${state.autoApprove ? '开启' : '关闭'}${state.autoApprove ? '' : '，之后的申请交给人工'}`,
          '黑名单与屏蔽词仍然生效。',
          '（内存态，重启后回到 plugin.json 的配置）',
        ].join('\n')
      );
      return true;
    }

    if (text === '谁进来了') {
      await ctx.reply(msg, buildRecordsText());
      return true;
    }

    if (await handleBlacklistCommand(ctx, msg, text)) return true;

    return false;
  } catch (e) {
    // 指令处理失败只回一句，不让异常冒到框架层
    ctx.logger.error(`处理审核指令异常：${e?.stack ?? e}`);
    try {
      await ctx.reply(msg, '处理这条指令时出错了，详情见日志');
    } catch {
      // 连回复都失败就没什么可做的了，日志已经记过
    }
    return true;
  }
}

/**
 * 其它通知事件。
 * 本插件目前不需要通知类型事件，但保留这个钩子并在 debug 里记账，
 * 方便以后接入「有人退群后刷新人数缓存」这类逻辑时不必改框架。
 */
export async function plugin_onnotice(ctx, notice) {
  const type = String(notice?.type ?? 'unknown');
  ctx.logger.debug(`收到通知事件：${type}（本插件不处理）`);
  return false;
}

// ─────────────────────────── 设置中心（plugin_settings） ───────────────────────────

/**
 * 给「设置中心」用的功能清单。
 *
 * `审核开 / 审核关` 只改内存态（重启回到 plugin.json 的 autoApprove），
 * 所以这里如实标出当前内存里的值；要改默认值请点面板上那个 autoApprove 配置开关，
 * 那个是真写进 config.json 并热重载的。
 *
 * 指令前缀 `adminCommandPrefix` 配了就必须带上——stripPrefix 对不上会直接返回 null，
 * 按钮发出去也会被本插件当成「不是在叫我」。
 */
export function plugin_settings(ctx) {
  const prefix = String(ctx?.config?.adminCommandPrefix ?? '').trim();
  const say = (cmd) => (prefix ? `${prefix}${cmd}` : cmd);
  const auto = state.autoApprove !== false;
  return {
    summary: '按规则自动同意入群申请，先拒后放',
    groups: [
      {
        name: '审核动作',
        items: [
          { label: '状态', say: say('审核状态') },
          { label: '开', say: say('审核开'), active: auto },
          { label: '关', say: say('审核关'), active: !auto },
          { label: '名单', say: say('谁进来了') },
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
  { key: 'autoApprove', type: 'boolean', label: '自动同意', default: true, reactive: true,
    description: '关掉之后申请全部转人工，不会再自己点同意' },
  { key: 'acceptInvites', type: 'boolean', label: '同意邀群', default: false, reactive: true,
    description: '机器人被人邀请进群时自动接受' },
  { key: 'acceptFriend', type: 'boolean', label: '同意加好友', default: false, reactive: true,
    description: '有人加机器人好友时自动通过' },
  { key: 'maxGroupSize', type: 'number', label: '群人数上限', default: 200, reactive: true,
    description: '群人数超过这个数就不再自动同意，防止被拉进大群' },
  { key: 'blacklistUserIds', type: 'string', label: '黑名单QQ', default: '',
    description: '逗号分隔，这些人不自动同意' },
  { key: 'blockedKeywords', type: 'string', label: '屏蔽词', default: '',
    description: '昵称或附言里出现就跳过，逗号分隔' },
  { key: 'welcomeTemplate', type: 'string', label: '欢迎语', default: '欢迎 {nickname}（{userId}）加入本群',
    description: '新成员入群后的欢迎文案，可用 {nickname} {userId} {groupName}' },
  { key: 'adminCommandPrefix', type: 'string', label: '管理前缀', default: '',
    description: '管理指令要加的前缀，留空直接说' },
];
