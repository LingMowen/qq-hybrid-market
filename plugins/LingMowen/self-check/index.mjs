/**
 * 能力自检插件。
 *
 * 在群里发「自检」就逐项调用框架暴露的接口，回一张表：哪些能用、各自多久。
 * 用途有两个：
 *   ① 换协议端 / 升级 NapCat 之后，一眼看出哪些能力没了；
 *   ② 排查「插件调不通」时，先分清是协议端不支持还是框架没接线。
 *
 * 只读调用，不改任何群状态。写操作（禁言/改名/踢人）故意不测——
 * 自检不该有副作用。
 */

const TRIGGERS = new Set(['自检', '能力自检', 'selfcheck', 'check']);

/** 逐项跑，单项失败不影响其它项。 */
async function measure(name, fn) {
  const t0 = Date.now();
  try {
    const value = await fn();
    const ms = Date.now() - t0;
    return { name, ok: true, ms, value };
  } catch (err) {
    const ms = Date.now() - t0;
    return { name, ok: false, ms, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 把返回值压成一句人能看懂的摘要。 */
function brief(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return `数组 ${value.length} 项`;
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) return '空对象';
    // 挑几个有意义的字段展示，避免整坨 JSON。
    // 两套命名都要认：框架返回驼峰，但部分接口（如 get_group_info_ex）原样透传
    // 协议端的下划线字段，只挑驼峰会全部落空、退化成「N 个字段」。
    const picks = [
      'nickname', 'groupName', 'group_name', 'yes', 'online', 'appName', 'app_name',
      'fileCount', 'file_count', 'canAtAll', 'can_at_all', 'userId', 'user_id',
      'totalCount', 'total_count', 'messages', 'requests',
    ];
    const shown = [];
    for (const k of picks) {
      const v = value[k];
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) shown.push(`${k}=[${v.length}]`);
      else shown.push(`${k}=${String(v).slice(0, 20)}`);
    }
    return shown.length ? shown.join(' ') : `${keys.length} 个字段`;
  }
  return String(value).slice(0, 40);
}

export async function plugin_init(ctx) {
  ctx.logger.info('能力自检已就绪，群内发「自检」运行');
}

export async function plugin_onmessage(ctx, msg) {
  if (msg.kind !== 'group' || !msg.groupId) return false;

  const text = (msg.text ?? '').trim().toLowerCase();
  if (!TRIGGERS.has(text)) return false;

  const groupId = msg.groupId;

  // 先回一条，让用户知道已经开始（有些项要几百毫秒）
  await ctx.reply(msg, '正在自检，稍等…');

  const items = [
    // 元信息
    ['登录信息', () => ctx.getLoginInfo()],
    ['连接状态', () => ctx.getStatus()],
    ['版本信息', () => ctx.getVersionInfo()],
    ['能否发图', () => ctx.canSendImage()],
    ['能否发语音', () => ctx.canSendRecord()],

    // 社交
    ['好友列表', () => ctx.getFriendList()],
    ['最近联系人', () => ctx.getRecentContact(5)],
    ['单向好友', () => ctx.getUnidirectionalFriendList()],
    ['可疑好友申请', () => ctx.getDoubtFriendsAddRequest()],

    // 群数据（这几个是自检的核心，最容易因协议端差异失效）
    ['群信息(完整)', () => ctx.getGroupInfo(groupId)],
    ['群成员列表', () => ctx.getGroupMemberList(groupId)],
    ['群荣誉', () => ctx.getGroupHonorInfo(groupId)],
    ['群文件容量', () => ctx.getGroupFileSystemInfo(groupId)],
    ['@全体剩余', () => ctx.getGroupAtAllRemain(groupId)],
    ['群禁言名单', () => ctx.getGroupShutList(groupId)],

    // 消息
    ['群历史消息', () => ctx.getGroupMsgHistory(groupId, 3)],
    ['待审申请', () => ctx.getPendingRequests(groupId)],
    ['群公告', () => ctx.getGroupNotice(groupId)],

    // 凭据（不显示内容，只确认能不能取到）
    ['登录凭据', async () => {
      const c = await ctx.getCredentials();
      if (!c) return null;
      return { 有cookie: Boolean(c.cookies), 有token: Boolean(c.token), 有csrf: Boolean(c.csrfToken) };
    }],
  ];

  const results = [];
  for (const [name, fn] of items) {
    results.push(await measure(name, fn));
  }

  const okCount = results.filter((r) => r.ok).length;
  const lines = [`【能力自检】${okCount}/${results.length} 可用`, ''];

  for (const r of results) {
    if (r.ok) {
      lines.push(`✓ ${r.name}  ${r.ms}ms  ${brief(r.value)}`);
    } else {
      lines.push(`✗ ${r.name}  ${r.ms}ms  ${r.error ?? '未知错误'}`);
    }
  }

  // 慢调用单列：超过 1 秒的不能放在同步路径上
  const slow = results.filter((r) => r.ok && r.ms > 1000).sort((a, b) => b.ms - a.ms);
  if (slow.length) {
    lines.push('', '慢调用（>1s，不要放进消息处理主路径）：');
    for (const s of slow) lines.push(`  ${s.name} ${s.ms}ms`);
  }

  await ctx.reply(msg, lines.join('\n'));
  return true;
}

// ─────────────────────────── 设置中心（plugin_settings） ───────────────────────────

/** 给「设置中心」用的功能清单：跑一遍自检，逐项报告接口可用性。 */
export function plugin_settings() {
  return {
    summary: '在群里逐项调用框架暴露的接口，报告哪些可用、各自耗时',
    groups: [
      {
        name: '能力自检',
        items: [{ label: '跑一遍', say: '自检' }],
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
  { key: 'reportToGroup', type: 'boolean', label: '结果发群里', default: false, reactive: true,
    description: '自检结果默认只发给发起人；打开后整群都看得到' },
];
