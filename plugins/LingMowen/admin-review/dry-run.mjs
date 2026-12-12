/**
 * admin-review 的离线 dry-run。
 *
 * 目的：不启动框架、不连 OneBot、不碰真实 QQ 账号，把「指令解析 → 权限判断 →
 * 查队列 → 调 setGroupAddRequest → 私聊通知」整条路径跑一遍。
 * 这样验证的是插件自己的逻辑，而不是线上那几条真申请。
 *
 * 跑法：
 *   cd qq-hybrid
 *   node plugins/admin-review/dry-run.mjs
 *
 * 全部通过退出码 0，有失败退出码 1。
 */

import fs from 'node:fs';
import {
  normalizeText,
  parseReviewCommand,
  matchFilter,
  formatPendingList,
} from './parse.mjs';
import * as plugin from './index.mjs';

// ─────────────────────────── 测试夹具 ───────────────────────────

const GROUP = '900000001';
const OTHER_GROUP = '900000002';

const PENDING = [
  {
    request: 'r1',
    subType: 'add',
    groupId: GROUP,
    groupName: '测试群',
    userId: '10001',
    nickname: '小明',
    comment: '想进群学习',
    flag: 'slreq:1:r1:900000001:1:0',
  },
  {
    request: 'r2',
    subType: 'add',
    groupId: GROUP,
    groupName: '测试群',
    userId: '10002',
    nickname: '广告号',
    comment: '代刷各种业务',
    flag: 'slreq:1:r2:900000001:1:0',
  },
  {
    request: 'r3',
    subType: 'invite',
    groupId: GROUP,
    groupName: '测试群',
    userId: '10003',
    nickname: '邀请人',
    comment: '',
    flag: 'slreq:1:r3:900000001:2:0',
  },
  {
    request: 'r4',
    subType: 'add',
    groupId: OTHER_GROUP,
    groupName: '别的群',
    userId: '10004',
    nickname: '别人',
    comment: '',
    flag: 'slreq:1:r4:900000002:1:0',
  },
];

const manifest = JSON.parse(fs.readFileSync(new URL('./plugin.json', import.meta.url), 'utf8'));

/** 用 plugin.json 的 defaults 做基础配置，测试里只覆盖需要的键。 */
const BASE_CONFIG = {
  ...manifest.defaults,
  blacklistUserIds: '10002',
  blockedKeywords: '代刷',
};

// ─────────────────────────── mock ctx ───────────────────────────

function makeCtx(overrides = {}) {
  const outbox = [];
  const calls = { reply: [], setGroupAddRequest: [], sendPrivate: [], getPendingRequests: 0 };
  const roleMap = overrides.roleMap ?? { 10001: 'member' };

  const ctx = {
    name: '入群审核',
    config: { ...BASE_CONFIG, ...(overrides.config ?? {}) },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    reply: async (msg, text) => {
      outbox.push(text);
      calls.reply.push(text);
      return { ok: true, messageId: `m${outbox.length}` };
    },
    sendToGroup: async () => ({ ok: true, messageId: 'g1' }),
    sendPrivate: async (userId, text) => {
      calls.sendPrivate.push({ userId, text });
      if (overrides.sendPrivateThrows) throw new Error('对方拒绝接收');
      return overrides.sendPrivateAck ?? { ok: true, messageId: 'p1' };
    },
    getPendingRequests: async () => {
      calls.getPendingRequests += 1;
      if (overrides.pendingResult) return overrides.pendingResult;
      return { ok: true, list: overrides.pending ?? PENDING };
    },
    setGroupAddRequest: async (flag, subType, approve, reason) => {
      calls.setGroupAddRequest.push({ flag, subType, approve, reason });
      return overrides.setAck ?? { ok: true };
    },
    getGroupMemberInfo: async (groupId, userId) => {
      const role = roleMap[String(userId)] ?? 'member';
      return { userId: String(userId), nickname: 'n', card: '', role };
    },
  };

  return { ctx, outbox, calls };
}

function msg(text, { role = 'admin', userId = '10001', groupId = GROUP } = {}) {
  return {
    id: `m-${Math.random().toString(16).slice(2)}`,
    origin: 'onebot',
    kind: 'group',
    groupId,
    userId,
    nickname: '管理员',
    role,
    text,
    isSelf: false,
    raw: {},
    receivedAt: Date.now(),
  };
}

// ─────────────────────────── 断言小工具 ───────────────────────────

let passed = 0;
const failures = [];

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ✅ ${name}`);
  } else {
    failures.push({ name, detail });
    console.log(`  ❌ ${name}${detail ? `  → ${detail}` : ''}`);
  }
}

function includesAll(text, needles) {
  return needles.every((n) => String(text).includes(n));
}

/** 每个场景都重新 init / cleanup，避免模块级状态串场。 */
async function scenario(name, fn, overrides = {}) {
  console.log(`\n── ${name}`);
  const { ctx, outbox, calls } = makeCtx(overrides);
  await plugin.plugin_init(ctx);
  try {
    await fn({ ctx, outbox, calls });
  } catch (e) {
    check(`${name} 未抛异常`, false, e?.stack ?? String(e));
  } finally {
    await plugin.plugin_cleanup(ctx);
  }
}

// ─────────────────────────── 1. 导出检查 ───────────────────────────

console.log('=== 1. 钩子导出检查 ===');
for (const hook of [
  'plugin_init',
  'plugin_cleanup',
  'plugin_onmessage',
  'plugin_onrequest',
  'plugin_onnotice',
]) {
  check(`导出 ${hook}`, typeof plugin[hook] === 'function');
}

// ─────────────────────────── 2. 指令解析 ───────────────────────────

console.log('\n=== 2. 指令解析（纯函数，不碰 ctx） ===');
const cases = [
  ['审核', { kind: 'list' }],
  ['审核 刷新', { kind: 'refresh' }],
  ['/审核 同意 3', { kind: 'approve', index: 3 }],
  ['／审核　同意　３', { kind: 'approve', index: 3 }],
  ['审核 拒绝 3 广告 刷屏', { kind: 'reject', index: 3, reason: '广告 刷屏' }],
  ['审核 拒绝 3：广告', { kind: 'reject', index: 3, reason: '广告' }],
  ['审核 3', { kind: 'show', index: 3 }],
  ['审核同意3', { kind: 'approve', index: 3 }],
  ['审核 同意', { kind: 'invalid', code: 'missing-index' }],
  ['审核 同意 abc', { kind: 'invalid', code: 'bad-index' }],
  ['审核 同意 0', { kind: 'invalid', code: 'bad-index' }],
  ['审核 黑名单', { kind: 'blacklist', blacklistOp: 'list' }],
  ['审核 黑名单 +123456789', { kind: 'blacklist', blacklistOp: 'add', userIds: ['123456789'] }],
  ['审核 黑名单 -123456789 987654321', { kind: 'blacklist', blacklistOp: 'remove', userIds: ['123456789', '987654321'] }],
  ['审核 黑名单 xyz', { kind: 'invalid', code: 'bad-blacklist-op' }],
  ['审核 帮助', { kind: 'help' }],
  ['审核 状态', { kind: 'stats' }],
  ['review approve 2', { kind: 'approve', index: 2 }],
  ['审核 乱写', { kind: 'invalid', code: 'unknown-action' }],
  ['今天吃什么', { kind: 'none' }],
  ['', { kind: 'none' }],
];

for (const [input, expect] of cases) {
  const got = parseReviewCommand(input);
  const ok =
    got.kind === expect.kind &&
    (expect.index === undefined || got.index === expect.index) &&
    (expect.reason === undefined || got.reason === expect.reason) &&
    (expect.blacklistOp === undefined || got.blacklistOp === expect.blacklistOp) &&
    (expect.code === undefined || got.code === expect.code) &&
    (expect.userIds === undefined || JSON.stringify(got.userIds) === JSON.stringify(expect.userIds));
  check(
    `「${input}」 → ${JSON.stringify(expect)}`,
    ok,
    ok ? '' : `实际 ${JSON.stringify(got)}`
  );
}

// 前缀模式：配了 "!" 之后，「审核」不带前缀就不该被认领
const prefixed = parseReviewCommand('审核', { prefix: '!' });
check('前缀 ! 时裸「审核」不算本插件指令', prefixed.kind === 'none', JSON.stringify(prefixed));
const prefixed2 = parseReviewCommand('!审核 同意 1', { prefix: '!' });
check('前缀 ! 时「!审核 同意 1」正常解析', prefixed2.kind === 'approve' && prefixed2.index === 1, JSON.stringify(prefixed2));

// 归一化
check('全角归一化', normalizeText('／审核　同意　３') === '/审核 同意 3', normalizeText('／审核　同意　３'));

// ─────────────────────────── 3. 列表排版 ───────────────────────────

console.log('\n=== 3. 列表排版 ===');
{
  const text = formatPendingList(PENDING.filter((e) => e.groupId === GROUP), {
    groupId: GROUP,
    groupName: '测试群',
    max: 20,
    blacklist: new Set(['10002']),
    keywords: ['代刷'],
    prefix: '',
    other: 1,
    cached: true,
    ttlSec: 120,
  });
  check('标题带群名与待审条数', includesAll(text, ['测试群', '待审 3 条']), text);
  check('序号从 1 开始且按原始位置', includesAll(text, ['1. 小明', '2. 广告号', '3. 邀请人']), text);
  check('黑名单条目有标记', text.includes('⛔ 黑名单用户 10002'), text);
  check('关键词条目有标记', text.includes('附言命中关键词「代刷」'), text);
  check('两条原因同时命中都会列出', text.includes('黑名单用户 10002；附言命中关键词「代刷」'), text);
  check('展示附言', text.includes('附言：想进群学习'), text);
  check('提示其它群被略过', text.includes('另有 1 条申请属于其它群'), text);
  check('缓存提示', text.includes('队列读自缓存'), text);
  check('附指令提示', text.includes('/审核 同意 序号'), text);
  console.log('\n--- 列表实际输出 ---\n' + text + '\n---');
}

// ─────────────────────────── 4. 权限 ───────────────────────────

console.log('\n=== 4. 权限判断 ===');

await scenario('普通成员发「审核」被拒', async ({ ctx, outbox, calls }) => {
  const handled = await plugin.plugin_onmessage(ctx, msg('审核', { role: 'member', userId: '10001' }));
  check('吃掉这条消息', handled === true);
  check('回了「只有管理员能用」', outbox[0]?.includes('只有管理员能用'), outbox[0]);
  check('没有去查队列', calls.getPendingRequests === 0, `调用了 ${calls.getPendingRequests} 次`);
  check('没有执行任何审核动作', calls.setGroupAddRequest.length === 0);
});

await scenario('msg.role 缺失时用 getGroupMemberInfo 查身份', async ({ ctx, outbox, calls }) => {
  const handled = await plugin.plugin_onmessage(
    ctx,
    { ...msg('审核', { role: undefined, userId: '10001' }) }
  );
  check('管理员身份被识别，正常查队列', handled === true && calls.getPendingRequests === 1);
  check('回了列表', outbox[0]?.includes('待审 3 条'), outbox[0]);
}, { roleMap: { 10001: 'admin' } });

// ─────────────────────────── 5. 同意 ───────────────────────────

console.log('\n=== 5. 同意 ===');

await scenario('管理员「审核 同意 1」', async ({ ctx, outbox, calls }) => {
  // 先看一屏，建立快照（真实使用也是这个顺序）
  await plugin.plugin_onmessage(ctx, msg('审核'));
  outbox.length = 0;

  const handled = await plugin.plugin_onmessage(ctx, msg('审核 同意 1'));
  check('吃掉这条消息', handled === true);
  check('恰好调了一次 setGroupAddRequest', calls.setGroupAddRequest.length === 1, JSON.stringify(calls.setGroupAddRequest));
  const call = calls.setGroupAddRequest[0] ?? {};
  check('flag 原样回传', call.flag === 'slreq:1:r1:900000001:1:0', call.flag);
  check('subType = add', call.subType === 'add', call.subType);
  check('approve = true', call.approve === true);
  check('回执写了同意与昵称', includesAll(outbox[0] ?? '', ['已同意', '小明', '10001']), outbox[0]);

  // 再列一次：已处理的 #1 不该再出现
  outbox.length = 0;
  await plugin.plugin_onmessage(ctx, msg('审核'));
  check('已处理的条目不再列出', !outbox[0]?.includes('1. 小明') && outbox[0]?.includes('2. 广告号'), outbox[0]);
  check('提示本次已处理 1 条', outbox[0]?.includes('本次会话已处理 1 条'), outbox[0]);
});

await scenario('黑名单用户不能被直接同意', async ({ ctx, outbox, calls }) => {
  await plugin.plugin_onmessage(ctx, msg('审核'));
  outbox.length = 0;

  await plugin.plugin_onmessage(ctx, msg('审核 同意 2'));
  check('没有执行同意', calls.setGroupAddRequest.length === 0, JSON.stringify(calls.setGroupAddRequest));
  check('回了命中黑名单的说明', includesAll(outbox[0] ?? '', ['命中黑名单用户 10002', '不能直接放行']), outbox[0]);
});

// ─────────────────────────── 6. 拒绝 + 私聊通知 ───────────────────────────

console.log('\n=== 6. 拒绝与私聊通知 ===');

await scenario('拒绝 #3（邀请类）并私聊告知', async ({ ctx, outbox, calls }) => {
  await plugin.plugin_onmessage(ctx, msg('审核'));
  outbox.length = 0;

  await plugin.plugin_onmessage(ctx, msg('审核 拒绝 3 广告骚扰'));
  const call = calls.setGroupAddRequest[0] ?? {};
  check('approve = false', call.approve === false);
  check('subType = invite（与 flag 第 5 段一致）', call.subType === 'invite', call.subType);
  check('理由原样传入', call.reason === '广告骚扰', call.reason);
  check('发了私聊', calls.sendPrivate.length === 1);
  check('私聊发给申请人', calls.sendPrivate[0]?.userId === '10003', calls.sendPrivate[0]?.userId);
  check('邀请类用邀请模板', calls.sendPrivate[0]?.text.includes('你邀请他人加入'), calls.sendPrivate[0]?.text);
  check('私聊带理由', calls.sendPrivate[0]?.text.includes('广告骚扰'), calls.sendPrivate[0]?.text);
  check('回执说明已告知', includesAll(outbox[0] ?? '', ['已拒绝', '已私聊告知申请人']), outbox[0]);
  console.log('\n--- 私聊内容 ---\n' + (calls.sendPrivate[0]?.text ?? '') + '\n---');
});

await scenario('私聊抛异常也不影响拒绝结果', async ({ ctx, outbox, calls }) => {
  await plugin.plugin_onmessage(ctx, msg('审核'));
  outbox.length = 0;

  const handled = await plugin.plugin_onmessage(ctx, msg('审核 拒绝 1 不符合条件'));
  check('指令仍然正常结束', handled === true);
  check('拒绝动作已执行', calls.setGroupAddRequest.length === 1 && calls.setGroupAddRequest[0].approve === false);
  check('回执仍报「已拒绝」', outbox[0]?.includes('已拒绝'), outbox[0]);
  check('回执补了通知失败', outbox[0]?.includes('私聊通知未发出'), outbox[0]);
  check('没有把异常抛出去', true);
}, { sendPrivateThrows: true });

await scenario('拒绝不带理由时用默认理由', async ({ ctx, calls }) => {
  await plugin.plugin_onmessage(ctx, msg('审核'));
  await plugin.plugin_onmessage(ctx, msg('审核 拒绝 1'));
  check('理由回退到配置的默认值', calls.setGroupAddRequest[0]?.reason === '管理员审核未通过', calls.setGroupAddRequest[0]?.reason);
});

// ─────────────────────────── 7. 边界与错误 ───────────────────────────

console.log('\n=== 7. 边界与错误 ===');

await scenario('序号越界 / 缺序号 / 乱写', async ({ ctx, outbox, calls }) => {
  await plugin.plugin_onmessage(ctx, msg('审核'));
  outbox.length = 0;

  await plugin.plugin_onmessage(ctx, msg('审核 同意 99'));
  check('越界有明确提示', (outbox[0] ?? '').includes('序号超出范围'), outbox[0]);

  await plugin.plugin_onmessage(ctx, msg('审核 同意'));
  check('缺序号有用法提示', (outbox[1] ?? '').includes('要给序号'), outbox[1]);

  await plugin.plugin_onmessage(ctx, msg('审核 乱写'));
  check('未知动作有用法提示', (outbox[2] ?? '').includes('没看懂'), outbox[2]);

  check('以上都没有触发真实审核动作', calls.setGroupAddRequest.length === 0);
});

await scenario('队列查询失败时不谎报「已清空」', async ({ ctx, outbox }) => {
  await plugin.plugin_onmessage(ctx, msg('审核'));
  check('回了查询失败', (outbox[0] ?? '').includes('查询待审队列失败'), outbox[0]);
  check('明确说明不代表没人申请', (outbox[0] ?? '').includes('不代表没人申请'), outbox[0]);
}, { pendingResult: { ok: false, error: 'get_group_system_msg 超时' } });

await scenario('普通聊天不会被抢答', async ({ ctx, outbox, calls }) => {
  for (const text of ['今天吃什么', '有人吗', '1']) {
    const handled = await plugin.plugin_onmessage(ctx, msg(text));
    check(`「${text}」交回框架`, handled === false);
  }
  check('一句都没回', outbox.length === 0, JSON.stringify(outbox));
  check('没去查队列', calls.getPendingRequests === 0);
});

// ─────────────────────────── 8. 申请事件自动拒绝 ───────────────────────────

console.log('\n=== 8. plugin_onrequest 自动拒绝 ===');

function request(over = {}) {
  return {
    origin: 'onebot',
    kind: 'group-apply',
    flag: 'slreq:1:r9:900000001:1:0',
    groupId: GROUP,
    userId: '10009',
    comment: '正常申请',
    subType: 'add',
    raw: {},
    receivedAt: Date.now(),
    ...over,
  };
}

await scenario('黑名单用户申请 → 自动拒绝 + 私聊', async ({ ctx, calls, outbox }) => {
  const handled = await plugin.plugin_onrequest(ctx, request({ userId: '10002' }));
  check('认领了这条申请', handled === true);
  check('执行了拒绝', calls.setGroupAddRequest.length === 1 && calls.setGroupAddRequest[0].approve === false);
  check('理由带黑名单', (calls.setGroupAddRequest[0]?.reason ?? '').includes('黑名单用户 10002'), calls.setGroupAddRequest[0]?.reason);
  check('私聊了申请人', calls.sendPrivate.length === 1 && calls.sendPrivate[0].userId === '10002');
  check('私聊用申请模板', (calls.sendPrivate[0]?.text ?? '').includes('入群申请未通过'), calls.sendPrivate[0]?.text);
  check('没有往群里刷消息', outbox.length === 0);
});

await scenario('附言命中关键词 → 自动拒绝', async ({ ctx, calls }) => {
  const handled = await plugin.plugin_onrequest(ctx, request({ userId: '10010', comment: '找我代刷业务' }));
  check('认领了这条申请', handled === true);
  check('理由带关键词', (calls.setGroupAddRequest[0]?.reason ?? '').includes('代刷'), calls.setGroupAddRequest[0]?.reason);
});

await scenario('正常申请 → 不认领，交回后续插件', async ({ ctx, calls }) => {
  const handled = await plugin.plugin_onrequest(ctx, request());
  check('返回 false', handled === false);
  check('没有执行任何动作', calls.setGroupAddRequest.length === 0 && calls.sendPrivate.length === 0);
});

await scenario('入群邀请不自动处理', async ({ ctx, calls }) => {
  const handled = await plugin.plugin_onrequest(ctx, request({ kind: 'group-invite', userId: '10002', groupId: OTHER_GROUP }));
  check('返回 false', handled === false);
  check('没有执行任何动作', calls.setGroupAddRequest.length === 0);
});

// ─────────────────────────── 9. 黑名单指令 ───────────────────────────

console.log('\n=== 9. 黑名单指令 ===');

await scenario('增量、移除、查看', async ({ ctx, outbox }) => {
  await plugin.plugin_onmessage(ctx, msg('审核 黑名单 +10009'));
  check('加入黑名单', (outbox[0] ?? '').includes('已加入黑名单：10009'), outbox[0]);

  await plugin.plugin_onmessage(ctx, msg('审核 黑名单'));
  check('查看时能看到 10009', (outbox[1] ?? '').includes('10009'), outbox[1]);

  await plugin.plugin_onmessage(ctx, msg('审核 黑名单 -10009'));
  check('移出黑名单', (outbox[2] ?? '').includes('已移出黑名单：10009'), outbox[2]);

  // #1 本来就能放行，用它验证「黑名单没把无关的人一起挡住」
  await plugin.plugin_onmessage(ctx, msg('审核 同意 1'));
  check('正常条目照常同意', outbox[outbox.length - 1]?.includes('已同意'), outbox[outbox.length - 1]);

  // #2 移出黑名单后仍然命中 blockedKeywords，提示要指向配置项而不是黑名单
  await plugin.plugin_onmessage(ctx, msg('审核 黑名单 -10002'));
  await plugin.plugin_onmessage(ctx, msg('审核 同意 2'));
  const last = outbox[outbox.length - 1] ?? '';
  check('移出黑名单后仍被关键词拦下', last.includes('附言命中关键词「代刷」'), last);
  check('提示指向 blockedKeywords 而非黑名单', last.includes('blockedKeywords'), last);
  check('不再提示移出黑名单', !last.includes('黑名单 -10002'), last);});

// ─────────────────────────── 10. 其它 ───────────────────────────

console.log('\n=== 10. 帮助 / 状态 / 私聊消息 ===');

await scenario('帮助与状态', async ({ ctx, outbox }) => {
  await plugin.plugin_onmessage(ctx, msg('审核 帮助'));
  check('帮助列出同意/拒绝/黑名单', includesAll(outbox[0] ?? '', ['同意 3', '拒绝 3 广告', '黑名单 +123456789']), outbox[0]);

  await plugin.plugin_onmessage(ctx, msg('审核 状态'));
  check('状态有统计', includesAll(outbox[1] ?? '', ['已同意 0', '已拒绝 0', '黑名单 1 人']), outbox[1]);
});

await scenario('私聊里的「审核」不处理', async ({ ctx, outbox }) => {
  const handled = await plugin.plugin_onmessage(ctx, { ...msg('审核'), kind: 'private', groupId: undefined });
  check('返回 false', handled === false);
  check('没有回复', outbox.length === 0);
});

await scenario('快照过期后按 flag 复核目标', async ({ ctx, calls }) => {
  // 把快照时间往前拨，模拟「列表是两分钟前看的，期间队列已经变了」
  await plugin.plugin_onmessage(ctx, msg('审核'));
  const snap = plugin.__state().snapshots.get(GROUP);
  check('快照已建立', Boolean(snap), 'snapshots 里没有这个群');
  if (!snap) return;

  snap.at = Date.now() - 60_000;
  await plugin.plugin_onmessage(ctx, msg('审核 同意 1'));
  check('过期后仍按 flag 找到同一条', calls.setGroupAddRequest[0]?.flag === 'slreq:1:r1:900000001:1:0', JSON.stringify(calls.setGroupAddRequest));
  check('过期后仍执行了同意', calls.setGroupAddRequest[0]?.approve === true);
}, { config: { snapshotTtlSec: 10 } });

await scenario('缓存里那条申请已经不在队列中', async ({ ctx, outbox, calls }) => {
  // 看一屏拿到快照，然后把快照拨旧、把队列换掉，
  // 模拟「管理员看着旧列表按同意，但这条已经被别人在手机 QQ 里处理掉了」
  await plugin.plugin_onmessage(ctx, msg('审核'));
  outbox.length = 0;

  const snap = plugin.__state().snapshots.get(GROUP);
  if (!snap) {
    check('快照已建立', false, 'snapshots 里没有这个群');
    return;
  }
  check('快照里有 3 条', snap.list.length === 3, String(snap.list.length));
  snap.at = Date.now() - 60_000;

  // 队列里 r1 消失，只剩 r2 / r3
  ctx.getPendingRequests = async () => ({
    ok: true,
    list: PENDING.filter((e) => e.request !== 'r1'),
  });

  await plugin.plugin_onmessage(ctx, msg('审核 同意 1'));
  check('拒绝执行已失效的序号', calls.setGroupAddRequest.length === 0, JSON.stringify(calls.setGroupAddRequest));
  check('提示该申请已不在待审队列', (outbox[0] ?? '').includes('不在待审队列里了'), outbox[0]);
  console.log('\n--- 失效序号的实际提示 ---\n' + (outbox[0] ?? '') + '\n---');
}, { config: { snapshotTtlSec: 10 } });

// ─────────────────────────── 汇总 ───────────────────────────

console.log('\n' + '='.repeat(56));
if (failures.length === 0) {
  console.log(`全部通过：${passed} 项断言`);
  process.exit(0);
} else {
  console.log(`失败 ${failures.length} 项 / 通过 ${passed} 项`);
  for (const f of failures) console.log(`  - ${f.name}${f.detail ? `：${f.detail}` : ''}`);
  process.exit(1);
}
