/**
 * 设置中心的离线自检：不连群、不连框架，用假 ctx 把整条按钮链跑一遍。
 *
 * 跑法：node plugins/settings-center/dry-run.mjs
 */

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as mod from './index.mjs';

/** 插件根目录（plugins/ 的上一层），用来扫「每个插件都适配了没有」。 */
const PLUGIN_DIR_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, label) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${label}`);
  } else {
    fail++;
    failures.push(label);
    console.log(`  ✗ ${label}`);
  }
}

function eq(actual, expected, label) {
  ok(
    actual === expected,
    `${label}  [期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}]`
  );
}

function contains(text, needle, label) {
  ok(String(text ?? '').includes(needle), `${label}（找不到「${needle}」）`);
}

function bodyOf(call) {
  return call?.markdown ?? call?.text ?? '';
}

/** 造一个假 ctx：记录所有发出的东西，配置存在内存里。 */
function makeCtx(overrides = {}) {
  const calls = [];
  const store = {
    'version-monitor': {
      id: 'version-monitor',
      name: '版本监控',
      version: '0.4.0',
      description: '盯着上游发布，有新版就通知',
      enabled: true,
      defaults: { prerelease: true, intervalMinutes: 30 },
      config: { prerelease: true, intervalMinutes: 30, stateFile: 'data/state.json' },
      // 插件自报的配置说明：设置面板据此把英文键渲染成中文
      schema: [
        {
          key: 'prerelease',
          type: 'boolean',
          label: '测试版',
          default: true,
          reactive: true,
          description: '打开后连预发布版一起通知',
        },
        {
          key: 'intervalMinutes',
          type: 'number',
          label: '检查间隔',
          default: 30,
          description: '多久看一次上游',
        },
      ],
    },
    'demo-commands': {
      id: 'demo-commands',
      name: '指令示例',
      version: '0.1.0',
      description: '演示怎么写插件',
      enabled: true,
      defaults: { menuTitle: '可用指令' },
      config: { menuTitle: '可用指令' },
    },
  };

  const ctx = {
    name: '设置中心',
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    config: { adminOnly: false },
    calls,

    listPlugins: () => Object.values(store).map((p) => ({ ...p, config: { ...p.config } })),
    getPluginConfig: (id) => (store[id] ? { ...store[id].config } : undefined),
    setPluginConfig: async (id, patch) => {
      if (!store[id]) return { ok: false, error: '没有这个插件' };
      for (const [k, v] of Object.entries(patch)) store[id].config[k] = v;
      return { ok: true, reloaded: true };
    },

    resolveGroupByOpenid: () => ({ groupId: '1106748379', capability: 'L1' }),
    resolveUser: (openid) => (openid === 'U_OWNER' ? { userId: '1001' } : { userId: '2002' }),
    getGroupMemberInfo: async (_gid, uid) =>
      uid === '1001' ? { role: 'owner' } : { role: 'member' },

    // 版本监控自己报的设置菜单：形态文字、@全体关
    getPluginSettings: async (id, groupId) => {
      if (id !== 'version-monitor') return undefined;
      calls.push({ kind: 'getPluginSettings', id, groupId });
      return {
        summary: '盯着上游发布，有新版就通知',
        groups: [
          {
            name: '发送形态',
            items: [
              { label: '图片', say: '版本设置 图片', active: false },
              { label: '文字', say: '版本设置 文字', active: true },
            ],
          },
          {
            name: '新版本 @全体',
            items: [
              { label: '开', say: '版本设置 艾特全体 开', active: false },
              { label: '关', say: '版本设置 艾特全体 关', active: true },
            ],
          },
        ],
      };
    },

    // 转发指令：记下来，等价于「用户在群里发了那句话」
    runPluginCommand: async (id, msg) => {
      calls.push({
        kind: 'runPluginCommand',
        id,
        text: msg?.text,
        userId: msg?.userId,
        role: msg?.role,
        groupId: msg?.groupId,
      });
      return true;
    },

    sendToGroupMarkdown: async (groupId, markdown, keyboard) => {
      calls.push({ kind: 'sendToGroupMarkdown', groupId, markdown, keyboard });
      return { ok: true, messageId: `m${calls.length}` };
    },
    sendToGroupWithKeyboard: async (groupId, text, keyboard) => {
      calls.push({ kind: 'sendToGroupWithKeyboard', groupId, text, keyboard });
      return { ok: true, messageId: `m${calls.length}` };
    },
    sendToGroup: async (groupId, text) => {
      calls.push({ kind: 'sendToGroup', groupId, text });
      return { ok: true, messageId: `m${calls.length}` };
    },
  };

  return Object.assign(ctx, overrides);
}

const flatButtons = (call) =>
  (call?.keyboard?.content?.rows ?? []).flatMap((r) => r?.buttons ?? []);

const press = (ctx, data, extra = {}) =>
  mod.plugin_oninteraction(ctx, {
    groupOpenid: 'FAKE_GROUP_OPENID',
    resolved: { buttonData: data },
    ...extra,
  });

const msgOf = (text) => ({ kind: 'group', groupId: '1106748379', userId: '2002', text });

/* ─────────────────────────── 测试 ─────────────────────────── */

console.log('\n[1] 指令入口');
{
  const ctx = makeCtx();
  eq(await mod.plugin_onmessage(ctx, msgOf('随便说点什么')), false, '普通聊天不抢');
  eq(await mod.plugin_onmessage(ctx, msgOf('设置')), true, '「设置」被处理');
  const home = ctx.calls.at(-1);
  eq(home.kind, 'sendToGroupMarkdown', '首页走卡片');
  const btns = flatButtons(home);
  eq(btns.length, 2, '每个插件一格');
  ok(
    btns.every((b) => [...b.render_data.label].length <= 5),
    '插件按钮文字不超过 5 字'
  );
  ok(
    btns.some((b) => b.action.data === 'sc:p:version-monitor'),
    '按钮指向对应插件'
  );

  const ctx2 = makeCtx();
  await mod.plugin_onmessage(ctx2, msgOf('机器人设置'));
  eq(ctx2.calls.at(-1).kind, 'sendToGroupMarkdown', '「机器人设置」同样可用');
  const ctx3 = makeCtx();
  await mod.plugin_onmessage(ctx3, msgOf('/插件设置'));
  eq(ctx3.calls.at(-1).kind, 'sendToGroupMarkdown', '/插件设置 同样可用');
}

console.log('\n[2] 插件面板');
{
  const ctx = makeCtx();
  eq(await press(ctx, 'sc:p:version-monitor'), true, '打开面板被处理');
  const panel = ctx.calls.at(-1);
  contains(bodyOf(panel), '版本监控', '面板标题是插件名');
  // 简略版只有中文：英文键、数字一律不上这一页
  ok(!bodyOf(panel).includes('prerelease ='), '简略版不出现英文键');
  ok(!bodyOf(panel).includes('intervalMinutes ='), '简略版不摊开数字项');
  ok(JSON.stringify(panel.keyboard ?? {}).includes('完整'), '简略版挂了「完整」入口');

  eq(await press(ctx, 'sc:f:version-monitor'), true, '完整版能打开');
  const full = ctx.calls.at(-1);
  contains(bodyOf(full), '测试版 = 开', '完整版用中文标签显示布尔当前值');
  contains(bodyOf(full), '检查间隔 = 30', '完整版用中文标签列出数字项');
  ok(JSON.stringify(full.keyboard ?? {}).includes('简略'), '完整版能回到简略');

  const btns = flatButtons(full);
  ok(
    btns.some((b) => b.action.data === 'sc:t:version-monitor:prerelease'),
    '布尔项挂可点按钮'
  );
  ok(
    btns.some((b) => b.action.data === 'sc:home'),
    '面板能返回列表'
  );
  ok(
    !btns.some((b) => String(b.action.data).includes('intervalMinutes')),
    '数字项不给按钮（改不了就别装能改）'
  );
  ok(
    (panel.keyboard?.content?.rows ?? []).length <= 5,
    `键盘行数 ${(panel.keyboard?.content?.rows ?? []).length} 不超过 5`
  );

  const ctx2 = makeCtx();
  await press(ctx2, 'sc:p:不存在的插件');
  contains(bodyOf(ctx2.calls.at(-1)), '找不到插件', '未知插件给出提示');
}

console.log('\n[3] 改开关的权限');
{
  const ctx = makeCtx();
  // 2002 是普通成员
  await press(ctx, 'sc:t:version-monitor:prerelease', { userId: '2002' });
  const deny = ctx.calls.filter((c) => c.kind === 'sendToGroup').at(-1);
  contains(bodyOf(deny), '只有群主或管理员', '普通成员改不动');
  eq(ctx.getPluginConfig('version-monitor').prerelease, true, '被拒绝后值没变');

  // 1001 是群主
  await press(ctx, 'sc:t:version-monitor:prerelease', { userId: '1001' });
  eq(ctx.getPluginConfig('version-monitor').prerelease, false, '群主改成功');
  const said = ctx.calls.filter((c) => c.kind === 'sendToGroup').at(-1);
  contains(bodyOf(said), '改成「关」', '回执说明改成了什么');
  contains(bodyOf(said), '立刻生效', '回执说明已重载');

  const last = ctx.calls.at(-1);
  eq(last.kind, 'sendToGroupMarkdown', '改完自动重发面板');
  contains(bodyOf(last), '测试版 = 关', '重发的面板是新值');
}

console.log('\n[4] 官方侧只给 openid 时的权限判定');
{
  const ctx = makeCtx();
  await press(ctx, 'sc:t:version-monitor:prerelease', { userOpenid: 'U_OWNER' });
  eq(ctx.getPluginConfig('version-monitor').prerelease, false, 'openid 换成 QQ 号后能判出群主');
}

console.log('\n[5] 失败路径');
{
  // 框架没给注册表
  const bare = makeCtx();
  delete bare.listPlugins;
  await mod.plugin_onmessage(bare, msgOf('设置'));
  contains(bodyOf(bare.calls.at(-1)), '读不到插件列表', '没有注册表时说明原因');

  // 没有 setPluginConfig
  const noSet = makeCtx();
  delete noSet.setPluginConfig;
  await press(noSet, 'sc:t:version-monitor:prerelease', { userId: '1001' });
  contains(
    bodyOf(noSet.calls.filter((c) => c.kind === 'sendToGroup').at(-1)),
    '还不支持在群里改配置',
    '缺少写接口时如实说'
  );

  // 写盘失败
  const broken = makeCtx({
    setPluginConfig: async () => ({ ok: false, error: '写 config.json 失败：EACCES' }),
  });
  await press(broken, 'sc:t:version-monitor:prerelease', { userId: '1001' });
  contains(
    bodyOf(broken.calls.filter((c) => c.kind === 'sendToGroup').at(-1)),
    'EACCES',
    '写盘失败把原因带出来'
  );

  // 按钮数据残缺
  const bad = makeCtx();
  await press(bad, 'sc:t:version-monitor');
  contains(
    bodyOf(bad.calls.filter((c) => c.kind === 'sendToGroup').at(-1)),
    '数据不完整',
    '缺 key 的按钮给出提示'
  );
}


console.log('\n[7] 功能设置（插件自报的菜单）');
{
  const ctx = makeCtx();
  await press(ctx, 'sc:p:version-monitor');
  const panel = ctx.calls.filter((c) => c.kind === 'sendToGroupMarkdown').at(-1);

  ok(!bodyOf(panel).includes('●') && !bodyOf(panel).includes('○'), '简略版不画圆圈');
  contains(bodyOf(panel), '发送形态', '按插件声明的分组展示');
  contains(bodyOf(panel), '@全体', '第二组也在这一页');

  const btns = flatButtons(panel);
  ok(
    btns.some((b) => b.action.data === 'sc:run:version-monitor:0:0'),
    '功能项按钮指向具体那一项'
  );
  const activeBtn = btns.find((b) => b.action.data === 'sc:run:version-monitor:0:1');
  eq(activeBtn?.render_data.style, 4, '生效项的按钮画成蓝底白字');
  const idleBtn = btns.find((b) => b.action.data === 'sc:run:version-monitor:0:0');
  eq(idleBtn?.render_data.style, 1, '未生效项是线框');
  ok(
    btns.every((b) => [...b.render_data.label].length <= 5),
    '功能按钮文字都不超过 5 字'
  );
  ok(
    (panel.keyboard?.content?.rows ?? []).length <= 5,
    `键盘 ${(panel.keyboard?.content?.rows ?? []).length} 行不超过 5`
  );
  ok(
    flatButtons(panel).some((b) => b.action.data === 'sc:home'),
    '功能面板也能退回列表'
  );

  // 点「图片」→ 应该以操作者身份转发「版本设置 图片」
  const ctx2 = makeCtx();
  await press(ctx2, 'sc:run:version-monitor:0:0', { userId: '1001' });
  const fwd = ctx2.calls.find((c) => c.kind === 'runPluginCommand');
  ok(Boolean(fwd), '点功能项会转发指令');
  eq(fwd?.text, '版本设置 图片', '转发的是那一项对应的指令');
  eq(fwd?.id, 'version-monitor', '转发给对的插件');
  eq(fwd?.userId, '1001', '转发时带上操作者的 QQ 号');
  eq(fwd?.groupId, '1106748379', '转发时带上群号');
  ok(
    ctx2.calls.at(-1).kind === 'sendToGroupMarkdown',
    '执行完刷新面板'
  );

  // 普通成员点不动
  const ctx3 = makeCtx();
  await press(ctx3, 'sc:run:version-monitor:0:0', { userId: '2002' });
  contains(
    bodyOf(ctx3.calls.filter((c) => c.kind === 'sendToGroup').at(-1)),
    '只有群主或管理员',
    '普通成员点功能项被拒'
  );
  ok(
    !ctx3.calls.some((c) => c.kind === 'runPluginCommand'),
    '被拒时一条指令都不转发'
  );

  // 项已失效
  const ctx4 = makeCtx();
  await press(ctx4, 'sc:run:version-monitor:9:9', { userId: '1001' });
  contains(
    bodyOf(ctx4.calls.filter((c) => c.kind === 'sendToGroup').at(-1)),
    '这一项已经变了',
    '功能项索引失效时给出提示'
  );

  // 没导出 plugin_settings 的插件
  const ctx5 = makeCtx();
  await press(ctx5, 'sc:p:demo-commands');
  const p5 = ctx5.calls.filter((c) => c.kind === 'sendToGroupMarkdown').at(-1);
  ok(Boolean(p5), '没有设置菜单的插件也能打开面板');
  ok(!bodyOf(p5).includes('menuTitle'), '主面板不摊开它的 config');
  await press(ctx5, 'sc:c:demo-commands');
  const c5 = ctx5.calls.filter((c) => c.kind === 'sendToGroupMarkdown').at(-1);
  contains(bodyOf(c5), 'menuTitle', '全览页里仍然展示它的 config');
  contains(bodyOf(p5), '没有可设置的项', '并说明为什么看不到功能项');

  // 转发被目标插件拒收
  const ctx6 = makeCtx({ runPluginCommand: async () => false });
  await press(ctx6, 'sc:run:version-monitor:0:0', { userId: '1001' });
  contains(
    bodyOf(ctx6.calls.filter((c) => c.kind === 'sendToGroup').at(-1)),
    '没接',
    '目标插件不接这条指令时如实说'
  );
}

console.log('\n[6] 不抢别人的按钮');
{
  const ctx = makeCtx();
  eq(await press(ctx, 'vm:home'), false, '别的命名空间不处理');
  eq(await press(ctx, 'sc:unknown'), true, '自己的未知指令吃掉但不报错');
  ok(ctx.calls.length === 0, '未知指令不发消息');
}

/* ─────────────────────────── 汇总 ─────────────────────────── */

// ── 每个插件都得给自己报一份设置清单 ──
// 这是「其他插件也适配」的常驻守护：新加插件如果忘了写 plugin_settings，
// 它面板里就只剩 config 开关，功能项永远点不出来，而且**不会报任何错**。
console.log('\n[10] 每个插件都适配了设置清单');
{
  const dirs = readdirSync(join(PLUGIN_DIR_ROOT, 'plugins'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== 'node_modules')
    .map((d) => d.name)
    .sort();
  ok(dirs.length >= 6, `扫到 ${dirs.length} 个插件目录`);
  for (const id of dirs) {
    const entry = join(PLUGIN_DIR_ROOT, 'plugins', id, 'index.mjs');
    if (!existsSync(entry)) {
      ok(false, `${id} 有 index.mjs`);
      continue;
    }
    const m = await import(`${pathToFileURL(entry).href}?t=${Date.now()}`);
    if (typeof m.plugin_settings !== 'function') {
      ok(false, `${id} 导出了 plugin_settings`);
      continue;
    }
    let r;
    try {
      r = m.plugin_settings({ config: {} }, '1106748379');
    } catch (e) {
      ok(false, `${id} plugin_settings 不抛错（${e.message}）`);
      continue;
    }
    const groups = Array.isArray(r?.groups) ? r.groups : [];
    const items = groups.flatMap((g) => (Array.isArray(g?.items) ? g.items : []));
    ok(groups.length > 0 && items.length > 0, `${id} 报了 ${groups.length} 组 / ${items.length} 项`);
    const badLabel = items.filter((it) => !it?.label || [...String(it.label)].length > 5);
    const badSay = items.filter((it) => typeof it?.say !== 'string' || !it.say.trim());
    ok(badLabel.length === 0, `${id} 按钮文字都在 5 字内${badLabel.length ? `（${badLabel.map((b) => b.label).join('、')}）` : ''}`);
    ok(badSay.length === 0, `${id} 每项都写了可转发的指令${badSay.length ? `（${badSay.map((b) => b.label).join('、')}）` : ''}`);
  }
}

// ─────────────────── [12] 插件自报的布尔开关 ───────────────────
{
  const c = makeCtx();
  await press(c, 'sc:p:version-monitor');
  const panel = c.calls.filter((x) => x.kind === 'sendToGroupMarkdown').at(-1);
  const body = bodyOf(panel);
  contains(body, '开关', '简略版有「开关」一组');
  contains(body, '测试版 开', '布尔项用中文标签 + 当前状态');
  ok(!body.includes('prerelease'), '简略版不露英文键');
  ok(!body.includes('intervalMinutes'), '简略版也不露数字项的英文键');

  const btns = (panel.keyboard?.content?.rows ?? []).flatMap((r) => r.buttons ?? []);
  ok(
    btns.some((b) => b.action?.data === 'sc:t:version-monitor:prerelease'),
    '开关项画成了可点按钮'
  );

  // 点一下：走既有的 toggleConfig，改完重开面板应当是「关」
  await press(c, 'sc:t:version-monitor:prerelease', { userId: '1001' });
  await press(c, 'sc:p:version-monitor');
  const after = c.calls.filter((x) => x.kind === 'sendToGroupMarkdown').at(-1);
  contains(bodyOf(after), '测试版 关', '点完开关状态跟着变');

  // 完整版：非布尔项同样走中文标签，英文键只作为兜底
  await press(c, 'sc:f:version-monitor');
  const fullp = c.calls.filter((x) => x.kind === 'sendToGroupMarkdown').at(-1);
  contains(bodyOf(fullp), '检查间隔 = 30', '完整版用中文标签列出数字项');
  contains(bodyOf(fullp), '多久看一次上游', '完整版带上这一项的说明');
}

// ─────────────────── [13] 没有按钮的那条腿 ───────────────────
{
  const c = makeCtx({ canSendKeyboard: () => false });
  await press(c, 'sc:p:version-monitor');
  const last = c.calls.filter((x) => x.kind === 'sendToGroup').at(-1);
  ok(Boolean(last), '没有按钮能力时改发纯文本');
  const body = last?.text ?? '';
  contains(body, '发「版本设置 图片」', '功能项给出可手打的指令');
  contains(body, '设置 关 version-monitor prerelease', '开关项给出可手打的改法');
  contains(body, '本群没有按钮', '并说清为什么长这样');
  ok(!c.calls.some((x) => x.kind === 'sendToGroupMarkdown'), '不再尝试发带按钮的卡片');

  // 手打改配置：普通成员被拒，管理员成功
  const c2 = makeCtx();
  const gid = '1106748379';
  await mod.plugin_onmessage(c2, {
    text: '设置 关 version-monitor prerelease',
    groupId: gid,
    userId: '2002',
    role: 'member',
  });
  contains(
    c2.calls.filter((x) => x.kind === 'sendToGroup').at(-1)?.text ?? '',
    '只有群主或管理员',
    '普通成员手打改配置被拒'
  );

  await mod.plugin_onmessage(c2, {
    text: '设置 关 version-monitor prerelease',
    groupId: gid,
    userId: '1001',
    role: 'owner',
  });
  const okmsg = c2.calls.filter((x) => x.kind === 'sendToGroup').at(-1)?.text ?? '';
  contains(okmsg, '已改', '管理员手打改配置成功');
  contains(okmsg, '测试版 = 关', '回执用中文标签，不露英文键');

  // 不存在的键 / 不存在的插件都要说清楚
  await mod.plugin_onmessage(c2, {
    text: '设置 开 version-monitor 不存在的键',
    groupId: gid,
    userId: '1001',
    role: 'owner',
  });
  contains(
    c2.calls.filter((x) => x.kind === 'sendToGroup').at(-1)?.text ?? '',
    '没有配置项',
    '键写错时明确指出来'
  );
}

console.log('\n[12] 可选值（select）配置');
{
  // 造一个只有 select 项的假插件：group-admin 的「刷屏禁言时长」就是这个形状
  const store = { muteSec: 300 };
  const schema = [
    {
      key: 'muteSec',
      type: 'select',
      label: '禁言时长',
      description: '刷屏触发后禁多久',
      options: [
        { label: '1分钟', value: 60 },
        { label: '5分钟', value: 300 },
        { label: '1小时', value: 3600 },
      ],
    },
  ];
  const mk = () =>
    makeCtx({
      listPlugins: () => [
        { id: 'select-demo', name: '改时长', version: '0.1.0', enabled: true, config: { ...store }, schema },
      ],
      getPluginConfig: () => ({ ...store }),
      setPluginConfig: async (id, patch) => {
        Object.assign(store, patch);
        return { ok: true, reloaded: true };
      },
    });

  // 简略版：写中文标签与当前值，按钮上直接是当前值
  const ctx = mk();
  await press(ctx, 'sc:p:select-demo', { userId: '1001', role: 'owner' });
  const brief = bodyOf(ctx.calls.filter((c) => c.kind === 'sendToGroupMarkdown').at(-1));
  contains(brief, '禁言时长', '面板写的是中文标签');
  contains(brief, '5分钟', '面板显示当前值');
  ok(!brief.includes('muteSec'), '不把英文键名甩给用户');
  const selBtn = flatButtons(ctx.calls.at(-1)).find((b) => b.action.data === 'sc:s:select-demo:muteSec');
  ok(Boolean(selBtn), '有可选值按钮');
  eq(selBtn.render_data.label, '5分钟', '按钮上直接写当前值');
  ok([...selBtn.render_data.label].length <= 5, '按钮文字不超过 5 字');

  // 点一下：300 → 3600（下一个）
  const r = await press(ctx, 'sc:s:select-demo:muteSec', { userId: '1001', role: 'owner' });
  eq(r, true, 'select 按钮被处理');
  eq(store.muteSec, 3600, '切到下一个值');
  contains(
    ctx.calls.filter((c) => c.kind === 'sendToGroup').at(-1)?.text ?? '',
    '禁言时长 改成「1小时」',
    '回执说清改成了什么（用中文值）'
  );

  // 上一步已是最后一个（3600），再点就转回第一个（转圈，点错了继续点就行）
  const ctx2 = mk();
  await press(ctx2, 'sc:s:select-demo:muteSec', { userId: '1001', role: 'owner' });
  eq(store.muteSec, 60, '最后一个再点回到第一个');

  // 权限：普通成员点了不生效
  const before = store.muteSec;
  const ctx3 = mk();
  await press(ctx3, 'sc:s:select-demo:muteSec', { userId: '2002', role: 'member' });
  eq(store.muteSec, before, '普通成员改不动');
  contains(
    ctx3.calls.filter((c) => c.kind === 'sendToGroup').at(-1)?.text ?? '',
    '只有群主或管理员',
    '并且说清原因'
  );

  // 未知键：说清楚，不静默
  const ctx4 = mk();
  await press(ctx4, 'sc:s:select-demo:不存在的键', { userId: '1001', role: 'owner' });
  contains(
    ctx4.calls.filter((c) => c.kind === 'sendToGroup').at(-1)?.text ?? '',
    '没有可切换的值',
    '键写错时明确指出来'
  );

  // 完整版：可选值行排在最前（不然会被布尔项挤出按钮预算）
  // 先把值摆回 300，否则断言会跟着上面几次点击一起漂
  store.muteSec = 300;
  const ctx5 = mk();
  await press(ctx5, 'sc:f:select-demo', { userId: '1001', role: 'owner' });
  const fullRows = ctx5.calls.at(-1)?.keyboard?.content?.rows ?? [];
  eq(fullRows[0]?.buttons?.[0]?.action?.data, 'sc:s:select-demo:muteSec', '完整版第一行就是可选值');
  contains(bodyOf(ctx5.calls.at(-1)), '禁言时长 = 5分钟', '完整版也写中文值');
}

console.log('\n[13] 多选（multi-select）与说明（text / html）');
{
  const store = { notifyKinds: ['签到'] };
  const schema = [
    {
      key: 'notifyKinds',
      type: 'multi-select',
      label: '自动播报',
      description: '勾哪些就播哪些',
      options: [
        { label: '签到', value: '签到' },
        { label: '报时', value: '报时' },
        { label: '续火', value: '续火' },
      ],
    },
    { key: 'note', type: 'text', label: '说明', value: '这些开关只影响本群' },
    { key: 'tip', type: 'html', label: '提示', value: '<b>点一下</b>就生效<br/>不用重启' },
  ];
  const mk = () =>
    makeCtx({
      listPlugins: () => [
        { id: 'multi-demo', name: '多选演示', version: '0.1.0', enabled: true, config: { ...store }, schema },
      ],
      getPluginConfig: () => ({ ...store }),
      setPluginConfig: async (id, patch) => {
        Object.assign(store, patch);
        return { ok: true, reloaded: true };
      },
    });

  const ctx = mk();
  await press(ctx, 'sc:p:multi-demo', { userId: '1001', role: 'owner' });
  const panel = bodyOf(ctx.calls.at(-1));
  contains(panel, '可多选', '有多选分组');
  contains(panel, '签到', '正文列出当前选中的值');

  // 选中项画成蓝底白字（style 4），未选中的是蓝线框（style 1）
  const btns = flatButtons(ctx.calls.at(-1)).filter((b) => b.action.data.startsWith('sc:m:multi-demo:notifyKinds:'));
  eq(btns.length, 3, '每个可选项一个按钮');
  const on = btns.find((b) => b.action.data.endsWith(':0'));
  const off = btns.find((b) => b.action.data.endsWith(':1'));
  eq(on.render_data.style, 4, '已选中的画成蓝底白字');
  eq(off.render_data.style, 1, '没选中的是线框');

  // 点未选中的 → 加入
  await press(ctx, 'sc:m:multi-demo:notifyKinds:1', { userId: '1001', role: 'owner' });
  eq(JSON.stringify(store.notifyKinds), '["签到","报时"]', '点一下就加进数组');

  // 再点同一个 → 移除
  await press(ctx, 'sc:m:multi-demo:notifyKinds:0', { userId: '1001', role: 'owner' });
  eq(JSON.stringify(store.notifyKinds), '["报时"]', '再点一下就从数组里去掉');
  contains(
    ctx.calls.filter((c) => c.kind === 'sendToGroup').at(-1)?.text ?? '',
    '自动播报 现在是：报时',
    '回执说清现在选了什么'
  );

  // 说明类（text / html）出现在正文，html 的标签被去掉
  contains(panel, '这些开关只影响本群', 'text 项照实显示');
  contains(panel, '点一下就生效', 'html 项保留了文字');
  ok(!panel.includes('<b>'), 'html 标签不原样丢给用户');
}

console.log('\n=== 汇总 ===');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail > 0) {
  console.log('\n失败清单：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('全部断言通过\n');
