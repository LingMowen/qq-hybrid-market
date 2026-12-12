/**
 * group-admin 的离线自检。
 *
 * 群里试一次的成本是「打扰一整个群」，所以每条指令、每个自动动作都要先在
 * 这里跑一遍：假 ctx 记录所有动作调用，断言不碰真协议端、不发真消息。
 *
 * 设置文件走 `GROUP_ADMIN_SETTINGS_FILE` 指到临时目录，跑完删掉，
 * 绝不污染 `data/group-admin-settings.json`。
 */

import { readFileSync, existsSync, unlinkSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const SETTINGS_FILE = join(tmpdir(), `group-admin-settings-${process.pid}.json`);
const STATS_FILE = join(tmpdir(), `group-admin-stats-${process.pid}.json`);
process.env.GROUP_ADMIN_SETTINGS_FILE = SETTINGS_FILE;
process.env.GROUP_ADMIN_STATS_FILE = STATS_FILE;

const DEFAULTS = JSON.parse(readFileSync(resolve(SELF_DIR, 'plugin.json'), 'utf8')).defaults;

const P = await import('./parse.mjs');
const G = await import('./index.mjs');

/**
 * 每段测试前彻底清场：内存状态 + 磁盘设置文件都要清。
 *
 * 只清内存不够——上一段把 `welcome` 关掉写进了设置文件，下一段读到的还是关，
 * 表现为「配置明明给了 true 却没发消息」，会让人以为代码坏了。
 */
function resetAll() {
  G.__resetForTest();
  for (const f of [SETTINGS_FILE, STATS_FILE]) {
    try {
      if (existsSync(f)) unlinkSync(f);
    } catch {
      /* 删不掉也继续：后面读到的是旧数据，断言会暴露 */
    }
  }
}

// ─────────────────────────── 断言工具 ───────────────────────────

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, label, extra = '') {
  if (cond) {
    pass += 1;
  } else {
    fail += 1;
    failures.push(`${label}${extra ? ` —— ${extra}` : ''}`);
  }
}

function eq(actual, expected, label) {
  ok(
    JSON.stringify(actual) === JSON.stringify(expected),
    label,
    `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`
  );
}

function contains(text, sub, label) {
  ok(String(text ?? '').includes(sub), label, `「${String(text ?? '').slice(0, 80)}」里没有「${sub}」`);
}

function section(name) {
  console.log(`\n[${name}]`);
}

// ─────────────────────────── 假 ctx ───────────────────────────

function makeCtx(opts = {}) {
  const calls = [];
  const push = (row) => {
    calls.push(row);
    return { ok: true, messageId: `mid-${calls.length}` };
  };
  const failIf = (kind) => (opts.failOn === kind ? { ok: false, error: '协议端报错' } : null);

  const ctx = {
    config: { ...DEFAULTS, ...(opts.config ?? {}) },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    sendToGroup: async (gid, text) => {
      calls.push({ kind: 'sendToGroup', gid: String(gid), text });
      return failIf('sendToGroup') ?? { ok: true, messageId: `mid-${calls.length}` };
    },
    sendGroupMsg: async (gid, message) => {
      calls.push({ kind: 'sendGroupMsg', gid: String(gid), message });
      return failIf('sendGroupMsg') ?? { ok: true, messageId: `mid-${calls.length}` };
    },
    sendMsg: async (uid, message) => {
      calls.push({ kind: 'sendMsg', uid: String(uid), message });
      return failIf('sendMsg') ?? { ok: true, messageId: `mid-${calls.length}` };
    },
    banMember: async (gid, uid, sec) => {
      calls.push({ kind: 'banMember', gid: String(gid), uid: String(uid ?? ''), sec });
      return failIf('banMember') ?? { ok: true };
    },
    kickMember: async (gid, uid) => {
      calls.push({ kind: 'kickMember', gid: String(gid), uid: String(uid) });
      return failIf('kickMember') ?? { ok: true };
    },
    setGroupAdmin: async (gid, uid, enable) => {
      calls.push({ kind: 'setGroupAdmin', gid: String(gid), uid: String(uid), enable });
      return { ok: true };
    },
    setGroupCard: async (gid, uid, card) => {
      calls.push({ kind: 'setGroupCard', gid: String(gid), uid: String(uid), card });
      return { ok: true };
    },
    setGroupSpecialTitle: async (gid, uid, title, dur) => {
      calls.push({ kind: 'setGroupSpecialTitle', gid: String(gid), uid: String(uid), title, dur });
      return { ok: true };
    },
    setGroupName: async (gid, name) => {
      calls.push({ kind: 'setGroupName', gid: String(gid), name });
      return { ok: true };
    },
    setGroupWholeBan: async (gid, enable) => {
      calls.push({ kind: 'setGroupWholeBan', gid: String(gid), enable });
      return failIf('setGroupWholeBan') ?? { ok: true };
    },
    deleteMsg: async (mid) => {
      calls.push({ kind: 'deleteMsg', mid: String(mid) });
      return failIf('deleteMsg') ?? { ok: true };
    },
    getGroupMemberList: async (gid) => {
      calls.push({ kind: 'getGroupMemberList', gid: String(gid) });
      return opts.members ?? [{ userId: '1', role: 'member' }, { userId: '2', role: 'admin' }, { userId: '3', role: 'owner' }];
    },
    getGroupMemberInfo: async (gid, uid) => {
      calls.push({ kind: 'getGroupMemberInfo', gid: String(gid), uid: String(uid) });
      const role = opts.roles?.[String(uid)];
      return role ? { userId: String(uid), role } : undefined;
    },
    getLoginInfo: async () => opts.login ?? { userId: '3444282004', nickname: '机器人' },
  };
  return { ctx, calls };
}

function makeMsg(text, opt = {}) {
  const groupId = opt.groupId ?? '10001';
  const userId = opt.userId ?? '999';
  const ats = opt.at ?? [];
  const raw = {
    message: [
      ...ats.map((qq) => ({ type: 'at', data: { qq: String(qq) } })),
      { type: 'text', data: { text } },
    ],
  };
  return {
    id: opt.id ?? `msg-${Math.random().toString(36).slice(2, 8)}`,
    origin: 'onebot',
    kind: 'group',
    groupId,
    userId,
    senderKey: userId,
    senderIsQq: true,
    nickname: opt.nickname ?? '管理员',
    role: 'role' in opt ? opt.role : 'admin',
    text,
    raw,
    receivedAt: Date.now(),
    isSelf: false,
  };
}

const lastOf = (calls, kind) => [...calls].reverse().find((c) => c.kind === kind);
const textsOf = (calls) => calls.filter((c) => c.kind === 'sendToGroup' || c.kind === 'sendGroupMsg').map((c) => (typeof c.text === 'string' ? c.text : JSON.stringify(c.message)));

// ─────────────────────────── [1] 纯函数 ───────────────────────────

section('1 纯函数：解析与换算');
resetAll();

eq(P.cleanText('  禁言\u3000他  '), '禁言 他', 'cleanText 去首尾空白、全角空格并成一个半角（中间的分隔要留着）');
eq(P.cleanText('禁言！'), '禁言!', 'cleanText 全角标点转半角');
eq(P.stripPrefix('/禁言', ''), '禁言', '空前缀时斜杠被去掉');
eq(P.stripPrefix('！禁言', ''), '禁言', '空前缀时感叹号被去掉');
eq(P.stripPrefix('群管禁言', '群管'), '禁言', '有前缀时按前缀切');
eq(P.stripPrefix('禁言', '群管'), '禁言', '没有前缀时原样返回');

eq(P.extractAtQqs({ message: [{ type: 'at', data: { qq: '123' } }, { type: 'text', data: { text: 'x' } }] }), ['123'], '取出 @ 的 QQ 号');
eq(P.extractAtQqs({ message: [{ type: 'at', data: { qq: 'all' } }] }), [], '@全体不算人');
eq(P.extractAtQqs({ message: 'not-an-array' }), [], '非数组段不炸');
eq(P.hasAtAll({ message: [{ type: 'at', data: { qq: 'all' } }] }), true, '认出 @全体');

eq(P.parseDuration('10分钟'), 600, '10分钟 = 600 秒');
eq(P.parseDuration('10'), 600, '裸数字按分钟');
eq(P.parseDuration('5秒'), 5, '5秒 = 5 秒');
eq(P.parseDuration('1小时'), 3600, '1小时 = 3600 秒');
eq(P.parseDuration('2天'), 172800, '2天 = 172800 秒');
eq(P.parseDuration('随便'), null, '认不出返回 null');
eq(P.parseDuration('99天'), 30 * 86400, '超过 30 天被截断');

eq(P.parseModerationArgs('10分钟 广告', { message: [{ type: 'at', data: { qq: '555' } }] }), { targets: ['555'], durationSec: 600, reason: '广告' }, '@ + 时长 + 理由');
eq(P.parseModerationArgs('12345 5分钟', { message: [] }), { targets: ['12345'], durationSec: 300, reason: '' }, '裸 QQ 号不被当成时长');
eq(P.parseModerationArgs('12345', { message: [] }), { targets: ['12345'], durationSec: null, reason: '' }, '只有 QQ 号时时长为 null，由调用方定默认');

eq(P.parseOnOff('开'), true, '开 = true');
eq(P.parseOnOff('关'), false, '关 = false');
eq(P.parseOnOff('大概'), null, '认不出返回 null（不默认成关）');

eq(P.renderTemplate('欢迎 {user}，第 {count} 位', { user: '小明', count: 3 }), '欢迎 小明，第 3 位', '模板替换');
eq(P.renderTemplate('{unknown} 留着', {}), '{unknown} 留着', '未知占位符原样保留');
eq(P.fmtDuration(600), '10 分钟', '600 秒 → 10 分钟');
eq(P.fmtDuration(86400), '1 天', '86400 秒 → 1 天');
eq(P.fmtDuration(45), '45 秒', '45 秒原样');
eq(P.hourText(0), '零', '0 点 = 零');
eq(P.hourText(9), '九', '9 点 = 九');
eq(P.hourText(13), '十三', '13 点 = 十三');
eq(P.hourText(21), '二十一', '21 点 = 二十一');

// ─────────────────────────── [2] 权限 ───────────────────────────

section('2 权限：管理员才放行');
resetAll();
{
  const { ctx, calls } = makeCtx();
  const m = makeMsg('禁言 555 10分钟', { at: ['555'], role: 'member' });
  const handled = await G.plugin_onmessage(ctx, m);
  eq(handled, true, '普通成员发禁言指令也算被本插件接住');
  contains(lastOf(calls, 'sendToGroup')?.text, '只有群主或管理员', '普通成员被明确拒绝');
  eq(calls.filter((c) => c.kind === 'banMember').length, 0, '拒绝时一条动作都没发出去');
}
{
  const { ctx, calls } = makeCtx({ roles: { 777: 'admin' } });
  const m = makeMsg('禁言 555 10分钟', { at: ['555'], role: undefined, userId: '777' });
  await G.plugin_onmessage(ctx, m);
  eq(calls.filter((c) => c.kind === 'banMember').length, 1, 'role 缺失时现查成员身份，管理员放行');
}
{
  const { ctx, calls } = makeCtx();
  const m = makeMsg('禁言 555 10分钟', { at: ['555'], role: undefined, userId: '888' });
  await G.plugin_onmessage(ctx, m);
  eq(calls.filter((c) => c.kind === 'banMember').length, 0, '查不到身份一律拒绝');
}
{
  const { ctx, calls } = makeCtx({ config: { adminUsers: ['123456'] } });
  const m = makeMsg('全体禁言', { role: 'member', userId: '123456' });
  await G.plugin_onmessage(ctx, m);
  eq(calls.filter((c) => c.kind === 'setGroupWholeBan').length, 1, '配置里的额外管理员也放行');
}

// ─────────────────────────── [3] 禁言与踢人 ───────────────────────────

section('3 禁言 / 解禁 / 踢人');
resetAll();
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('禁言 10分钟 广告', { at: ['555'] }));
  const ban = lastOf(calls, 'banMember');
  eq([ban?.uid, ban?.sec], ['555', 600], '禁言 10 分钟');
  contains(lastOf(calls, 'sendToGroup')?.text, '已禁言 555', '回执确认已禁言');
  contains(lastOf(calls, 'sendToGroup')?.text, '10 分钟', '回执写的是人话时长');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('禁言', { at: ['555'] }));
  eq(lastOf(calls, 'banMember')?.sec, 600, '没写时长默认 10 分钟');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('禁言 广告', {}));
  eq(calls.filter((c) => c.kind === 'banMember').length, 0, '没有目标时不瞎禁言');
  contains(lastOf(calls, 'sendToGroup')?.text, '要禁言谁', '提示怎么指定目标');
}
{
  const { ctx, calls } = makeCtx({ failOn: 'banMember' });
  await G.plugin_onmessage(ctx, makeMsg('禁言 555 10分钟', { at: ['555'] }));
  const t = lastOf(calls, 'sendToGroup')?.text ?? '';
  contains(t, '失败', '动作失败要如实说');
  contains(t, '普通 QQ 号那条腿', '并解释为什么失败');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('解除禁言', { at: ['555'] }));
  eq(lastOf(calls, 'banMember')?.sec, 0, '解禁用 0 秒');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('全体禁言'));
  eq(lastOf(calls, 'setGroupWholeBan')?.enable, true, '全体禁言发 true');
  await G.plugin_onmessage(ctx, makeMsg('全体解禁'));
  eq(lastOf(calls, 'setGroupWholeBan')?.enable, false, '全体解禁发 false');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('踢 广告', { at: ['555'] }));
  eq(lastOf(calls, 'kickMember')?.uid, '555', '踢人带上目标');
  contains(lastOf(calls, 'sendToGroup')?.text, '广告', '回执带上理由');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('踢', {}));
  eq(calls.filter((c) => c.kind === 'kickMember').length, 0, '没目标不踢人');
}

// ─────────────────────────── [4] 管理位与其他 ───────────────────────────

section('4 设管 / 名片 / 头衔 / 改名');
resetAll();
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('设管', { at: ['555'] }));
  eq(lastOf(calls, 'setGroupAdmin')?.enable, true, '设管 true');
  await G.plugin_onmessage(ctx, makeMsg('撤管', { at: ['555'] }));
  eq(lastOf(calls, 'setGroupAdmin')?.enable, false, '撤管 false');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('名片 老王', { at: ['555'] }));
  eq(lastOf(calls, 'setGroupCard')?.card, '老王', '名片传新值');
  await G.plugin_onmessage(ctx, makeMsg('名片', { at: ['555'] }));
  eq(lastOf(calls, 'setGroupCard')?.card, '', '不跟名字就清空名片');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('头衔 卷王', { at: ['555'] }));
  const t = lastOf(calls, 'setGroupSpecialTitle');
  eq([t?.title, t?.dur], ['卷王', -1], '头衔永久（-1）');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('改名 摸鱼基地'));
  eq(lastOf(calls, 'setGroupName')?.name, '摸鱼基地', '改群名');
  await G.plugin_onmessage(ctx, makeMsg('改名'));
  eq(calls.filter((c) => c.kind === 'setGroupName').length, 1, '没给新名字不动手');
}

// ─────────────────────────── [5] 开关与状态 ───────────────────────────

section('5 开关 / 群状态 / 帮助');
resetAll();
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('开关 欢迎 关'));
  eq(G.readSettings().groups['10001']?.welcome, false, '关掉入群欢迎写进设置');
  contains(lastOf(calls, 'sendToGroup')?.text, '入群欢迎', '回执用中文名而不是键名');
}
{
  const { ctx } = makeCtx();
  resetAll();
  await G.plugin_onmessage(ctx, makeMsg('开关 刷屏'));
  eq(G.readSettings().groups['10001']?.floodCheck, false, '省略状态就是切换（默认开 → 关）');
  await G.plugin_onmessage(ctx, makeMsg('开关 刷屏'));
  eq(G.readSettings().groups['10001']?.floodCheck, true, '再切一次回到开');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('开关 鉴黄 开'));
  contains(lastOf(calls, 'sendToGroup')?.text, '外部', '需要外部服务的项打开时要说清做不到');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('开关 不存在的东西 开'));
  contains(lastOf(calls, 'sendToGroup')?.text, '没有', '未知功能名明确拒绝');
}
{
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('群状态'));
  const t = lastOf(calls, 'sendToGroup')?.text ?? '';
  contains(t, '本群功能', '群状态有标题');
  contains(t, '入群欢迎', '群状态列出功能名');
}
{
  const { ctx, calls } = makeCtx();
  const handled = await G.plugin_onmessage(ctx, makeMsg('群管帮助', { role: 'member' }));
  eq(handled, true, '帮助不需要权限');
  const t = lastOf(calls, 'sendToGroup')?.text ?? '';
  contains(t, '禁言', '帮助里写了禁言');
  contains(t, '全体禁言', '帮助里写了全体禁言');
}

// ─────────────────────────── [6] 统计与记录 ───────────────────────────

section('6 发言统计 / 消息记录');
resetAll();
{
  const { ctx, calls } = makeCtx({ config: { speakStat: true, msgLog: true } });
  await G.plugin_onmessage(ctx, makeMsg('早上好', { userId: '111', role: 'member' }));
  await G.plugin_onmessage(ctx, makeMsg('吃了吗', { userId: '111', role: 'member' }));
  await G.plugin_onmessage(ctx, makeMsg('统计'));
  const t = lastOf(calls, 'sendToGroup')?.text ?? '';
  contains(t, '111', '统计里有发言人');
  contains(t, '2 条', '统计到两条');
}
{
  const { ctx, calls } = makeCtx({ config: { msgLog: true } });
  await G.plugin_onmessage(ctx, makeMsg('第一句', { role: 'member' }));
  await G.plugin_onmessage(ctx, makeMsg('记录 5'));
  const t = lastOf(calls, 'sendToGroup')?.text ?? '';
  contains(t, '最近', '记录有标题');
  contains(t, '第一句', '记录里能看到刚才那句');
}
{
  resetAll();
  const { ctx, calls } = makeCtx({ config: { msgLog: false } });
  await G.plugin_onmessage(ctx, makeMsg('不该被记', { role: 'member' }));
  await G.plugin_onmessage(ctx, makeMsg('记录'));
  contains(lastOf(calls, 'sendToGroup')?.text, '还没有记录', '关掉消息记录就真的不记');
}

// ─────────────────────────── [7] 撤回 ───────────────────────────

section('7 快捷撤回');
resetAll();
{
  const { ctx, calls } = makeCtx({ config: { quickRecall: true } });
  const m = makeMsg('群状态', { userId: '444', role: 'member' });
  await G.plugin_onmessage(ctx, m);
  const firstId = lastOf(calls, 'sendToGroup')?.messageIdHint;
  // 机器人刚才那条回复被 noteSent 记到了 444 名下，现在他能撤
  await G.plugin_onmessage(ctx, makeMsg('撤回', { userId: '444', role: 'member' }));
  eq(calls.filter((c) => c.kind === 'deleteMsg').length, 1, '撤回真的调了 deleteMsg');
}
{
  const { ctx, calls } = makeCtx({ config: { quickRecall: false } });
  await G.plugin_onmessage(ctx, makeMsg('撤回', { userId: '444', role: 'member' }));
  contains(lastOf(calls, 'sendToGroup')?.text, '没开', '没开快捷撤回要说清');
}
{
  const { ctx, calls } = makeCtx({ config: { quickRecall: true } });
  await G.plugin_onmessage(ctx, makeMsg('撤回', { userId: '999', role: 'member' }));
  contains(lastOf(calls, 'sendToGroup')?.text, '没有可撤', '没人可撤时给明确提示');
}

// ─────────────────────────── [8] 事件 ───────────────────────────

section('8 入群 / 退群 / 被禁言');
resetAll();
{
  const { ctx, calls } = makeCtx({ config: { welcome: true, welcomeWithAt: true } });
  await G.plugin_onnotice(ctx, { kind: 'group_increase', groupId: '10001', userId: '555' });
  const sent = lastOf(calls, 'sendGroupMsg');
  ok(sent, '入群走 sendGroupMsg（@ 只能由普通 QQ 号发）');
  const segs = sent?.message;
  ok(Array.isArray(segs) && segs[0]?.type === 'at' && segs[0]?.data?.qq === '555', '@ 段指向新人');
  contains(JSON.stringify(segs), '欢迎', '欢迎语发出去了');
  contains(JSON.stringify(segs), '3', '带上当前人数（假 ctx 给 3 个成员）');
}
{
  const { ctx, calls } = makeCtx({ config: { welcome: false } });
  await G.plugin_onnotice(ctx, { kind: 'group_increase', groupId: '10001', userId: '555' });
  eq(calls.filter((c) => c.kind === 'sendGroupMsg').length, 0, '关掉欢迎就一条不发');
}
{
  const { ctx, calls } = makeCtx({ config: { welcome: true, joinPrivate: true } });
  await G.plugin_onnotice(ctx, { kind: 'group_increase', groupId: '10001', userId: '555' });
  const pm = lastOf(calls, 'sendMsg');
  eq(pm?.uid, '555', '入群私聊发给新人');
  contains(pm?.message, '群规', '私聊内容来自模板');
}
{
  const { ctx, calls } = makeCtx({ config: { leaveNotify: true, leaveBlacklist: true } });
  await G.plugin_onnotice(ctx, { kind: 'group_decrease', groupId: '10001', userId: '555' });
  contains(lastOf(calls, 'sendGroupMsg')?.message, '退出', '退群通知发出去了');
  eq(G.readSettings().groups['10001']?.blacklist, ['555'], '退群的人进黑名单');
}
{
  const { ctx, calls } = makeCtx({ config: { notifyDisabled: true } });
  await G.plugin_onnotice(ctx, { kind: 'group_ban', groupId: '10001', targetId: '3444282004', durationSec: 600 });
  contains(lastOf(calls, 'sendGroupMsg')?.message, '我被禁言', '机器人自己被禁言时提示');
}
{
  const { ctx, calls } = makeCtx({ config: { notifyDisabled: true } });
  await G.plugin_onnotice(ctx, { kind: 'group_ban', groupId: '10001', targetId: '666', durationSec: 600 });
  eq(calls.filter((c) => c.kind === 'sendGroupMsg').length, 0, '别人被禁言不归我们管');
}

// ─────────────────────────── [9] 自动动作 ───────────────────────────

section('9 违禁 / 刷屏 / 管理模式');
resetAll();
{
  const { ctx, calls } = makeCtx({ config: { bannedWords: true, blockedKeywords: ['加微信'] } });
  const m = makeMsg('想赚钱加微信私聊', { role: 'member', userId: '222' });
  const handled = await G.plugin_onmessage(ctx, m);
  eq(handled, true, '命中屏蔽词算处理过');
  eq(calls.filter((c) => c.kind === 'deleteMsg').length, 1, '命中就撤回');
  contains(lastOf(calls, 'sendToGroup')?.text, '加微信', '回执说明命中了哪个词');
}
{
  const { ctx, calls } = makeCtx({ config: { bannedWords: true, blockedKeywords: ['加微信'], muteFreeVerify: true } });
  await G.plugin_onmessage(ctx, makeMsg('加微信', { role: 'admin', userId: '111' }));
  eq(calls.filter((c) => c.kind === 'deleteMsg').length, 0, '管理员在禁言免验下不被拦');
}
{
  const { ctx, calls } = makeCtx({ config: { floodCheck: true, floodCount: 3, floodWindowSec: 10, floodMuteSec: 60 } });
  for (let i = 0; i < 3; i += 1) {
    await G.plugin_onmessage(ctx, makeMsg(`刷${i}`, { role: 'member', userId: '333' }));
  }
  const ban = calls.filter((c) => c.kind === 'banMember');
  eq(ban.length, 1, '到达阈值就禁言一次');
  eq(ban[0]?.sec, 60, '禁言时长取自配置');
  contains(textsOf(calls).join('\n'), '刷屏', '回执说明是刷屏');
}
{
  const { ctx, calls } = makeCtx({ config: { adminMode: true, floodMuteSec: 120 } });
  await G.plugin_onmessage(ctx, makeMsg('我说话', { role: 'member', userId: '444' }));
  eq(calls.filter((c) => c.kind === 'banMember').length, 1, '管理模式禁言非管理员');
  await G.plugin_onmessage(ctx, makeMsg('我也说', { role: 'admin', userId: '111' }));
  eq(calls.filter((c) => c.kind === 'banMember').length, 1, '管理员不受管理模式影响');
}

// ─────────────────────────── [10] 设置面板与 schema ───────────────────────────

section('10 设置面板 / 配置项自报');
resetAll();
{
  const { ctx } = makeCtx();
  const panel = G.plugin_settings(ctx, '10001');
  ok(Array.isArray(panel.groups) && panel.groups.length >= 3, '面板至少三组（开关/状态/降级）');
  const allItems = panel.groups.flatMap((g) => g.items);
  ok(allItems.length >= 25, `面板项数够多（${allItems.length} 项）`);
  ok(allItems.every((it) => typeof it.label === 'string' && it.label.length <= 10), '每项标签不超过 10 字（群里窄按钮）');
  ok(allItems.every((it) => typeof it.say === 'string' && it.say.length > 0), '每项都有可以手打的指令');
  const onItem = allItems.find((it) => it.label === '入群欢迎');
  eq(onItem?.say, '开关 入群欢迎 关', '开着的时候按钮写的是「改成关」');
  contains(panel.summary, '普通 QQ 号', '摘要里说清两条腿的分工');
}
{
  const { ctx } = makeCtx();
  resetAll();
  await G.plugin_onmessage(ctx, makeMsg('开关 欢迎 关'));
  const panel = G.plugin_settings(ctx, '10001');
  const off = panel.groups.flatMap((g) => g.items).find((it) => it.label === '入群欢迎');
  eq(off?.say, '开关 入群欢迎 开', '关掉后按钮写的是「改成开」');
}
{
  const schema = G.plugin_config_schema;
  ok(Array.isArray(schema) && schema.length >= 20, `schema 项数 ${schema.length}`);
  ok(schema.every((it) => it.key && it.label && it.type), '每项都有 key/label/type');
  ok(schema.every((it) => /^[\u4e00-\u9fa5]/.test(it.label)), '标签都是中文');
  ok(schema.some((it) => it.key === 'welcomeText' && it.description.includes('{user}')), '模板变量写在说明里');
}
{
  const inGroup = G.FEATURES.filter((f) => (f[3] ?? 'join') !== 'global');
  const global = G.FEATURES.filter((f) => f[3] === 'global');
  eq(inGroup.length, 28, '群内功能正好 28 项（对上目标清单）');
  eq(global.length, 5, '全局事件 5 项');
  eq(G.FEATURES.length, 33, '合计 33 项');
  ok(Object.keys(G.DEGRADED).length >= 6, '做不到的项都列进 DEGRADED 了');
  ok(
    Object.keys(G.DEGRADED).every((k) => G.FEATURES.some((f) => f[0] === k)),
    'DEGRADED 里的键都在功能表里（没有孤立的降级声明）'
  );
}

// ─────────────────────────── [11] 黑名单与全局事件 ───────────────────────────

section('11 黑名单 / 申请 / 戳一戳 / 文件 / 好友');
{
  resetAll();
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('加黑', { at: ['555'] }));
  eq(G.readSettings().groups['10001']?.blacklist, ['555'], '加黑写进名单');
  contains(lastOf(calls, 'sendToGroup')?.text, '已加入黑名单', '加黑有回执');

  await G.plugin_onmessage(ctx, makeMsg('加黑', { at: ['555'] }));
  contains(lastOf(calls, 'sendToGroup')?.text, '本来就在', '重复加黑说清楚而不是静默');

  await G.plugin_onmessage(ctx, makeMsg('名单'));
  contains(lastOf(calls, 'sendToGroup')?.text, '555', '名单里能看到人');

  await G.plugin_onmessage(ctx, makeMsg('移黑', { at: ['555'] }));
  eq(G.readSettings().groups['10001']?.blacklist, [], '移黑把名单清空');
}
{
  resetAll();
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('加黑', { at: ['666'] }));
  // 开关没开：名单只是记录，不拦人
  await G.plugin_onnotice(ctx, { kind: 'group_increase', groupId: '10001', userId: '666' });
  eq(calls.filter((c) => c.kind === 'kickMember').length, 0, '黑名单开关没开时不踢人');
}
{
  resetAll();
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('加黑', { at: ['777'] }));
  await G.plugin_onmessage(ctx, makeMsg('开关 黑白名单 开'));
  await G.plugin_onnotice(ctx, { kind: 'group_increase', groupId: '10001', userId: '777' });
  eq(calls.filter((c) => c.kind === 'kickMember').length, 1, '开关打开后进群即移出');
  contains(lastOf(calls, 'sendGroupMsg')?.message, '黑名单成员', '并说明原因');
}
{
  resetAll();
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('开关 入群申请 开'));
  await G.plugin_onrequest(ctx, { kind: 'group-apply', groupId: '10001', userId: '888', comment: '求进群' });
  const t = lastOf(calls, 'sendGroupMsg')?.message ?? '';
  contains(t, '有人申请进群', '入群申请在群里提示');
  contains(t, '求进群', '带上申请留言');
  eq(calls.filter((c) => c.kind === 'setGroupAddRequest').length, 0, 'group-admin 不自己审批（那是 admin-review 的活）');
}
{
  resetAll();
  const { ctx, calls } = makeCtx();
  await G.plugin_onrequest(ctx, { kind: 'group-apply', groupId: '10001', userId: '888' });
  eq(calls.filter((c) => c.kind === 'sendGroupMsg').length, 0, '开关关着就不打扰');
}
{
  resetAll();
  const { ctx, calls } = makeCtx({ login: { userId: '3444282004' } });
  await G.plugin_onmessage(ctx, makeMsg('开关 被戳回复 开'));
  await G.plugin_onnotice(ctx, { kind: 'notify', subType: 'poke', groupId: '10001', userId: '555', targetId: '3444282004' });
  contains(lastOf(calls, 'sendGroupMsg')?.message, '别戳了', '被戳机器人时回一句');
}
{
  resetAll();
  const { ctx, calls } = makeCtx({ login: { userId: '3444282004' } });
  await G.plugin_onmessage(ctx, makeMsg('开关 被戳回复 开'));
  await G.plugin_onnotice(ctx, { kind: 'notify', subType: 'poke', groupId: '10001', userId: '555', targetId: '666' });
  eq(calls.filter((c) => c.kind === 'sendGroupMsg').length, 0, '群友互戳不插嘴');
}
{
  resetAll();
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('开关 文件上传 开'));
  await G.plugin_onnotice(ctx, { kind: 'group_upload', groupId: '10001', userId: '555', raw: { file: { name: '群规.pdf' } } });
  const t = lastOf(calls, 'sendGroupMsg')?.message ?? '';
  contains(t, '群规.pdf', '文件上传提示带文件名');
}
{
  resetAll();
  const { ctx, calls } = makeCtx();
  await G.plugin_onmessage(ctx, makeMsg('开关 好友添加 开'));
  await G.plugin_onnotice(ctx, { kind: 'friend_add', groupId: '10001', userId: '555' });
  eq(lastOf(calls, 'sendMsg')?.uid, '555', '加好友后私聊回一句');
}

// ─────────────────────────── 汇总 ───────────────────────────

try {
  if (existsSync(SETTINGS_FILE)) unlinkSync(SETTINGS_FILE);
  if (existsSync(STATS_FILE)) unlinkSync(STATS_FILE);
} catch {
  /* 清不掉不影响结论 */
}

console.log(`\n=== 汇总 ===`);
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail > 0) {
  console.log('\n失败明细：');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exitCode = 1;
} else {
  console.log('全部断言通过');
}
