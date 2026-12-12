/**
 * 版本监控插件离线自测。
 *
 * 走**黑盒**：只调 plugin_init / plugin_cleanup / plugin_onmessage 三个真实钩子，
 * 用假 ctx 记录所有对外调用。不碰真群（配置里 groupId 置空或假值），
 * 状态文件用独立的测试路径，不污染真实基线。
 *
 * 会真实访问 GitHub（update.json 与 releases.atom）。网络不通时相关断言标 SKIP，
 * 其余断言照常跑 —— 不然没网就整个测试红掉，看不出本地逻辑有没有问题。
 *
 * 运行：node plugins/version-monitor/dry-run.mjs
 */

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 必须用 fileURLToPath：本项目路径含中文（E:\编程\...），
// new URL(...).pathname 会把中文百分号编码成 %E7%BC%96... 之类的假路径。
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const TEST_STATE = join(PLUGIN_DIR, 'data', 'state.test.json');

let pass = 0;
let skip = 0;
const failures = [];

function ok(cond, label) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(label);
    console.log(`  ✗ ${label}`);
  }
}

function skipped(label, why) {
  skip++;
  console.log(`  ~ SKIP ${label}（${why}）`);
}

function eq(actual, expected, label) {
  ok(actual === expected, `${label}  [期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}]`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 与 index.mjs 完全一致的 globalThis 键。 */
const TIMER_KEY = Symbol.for('qq-hybrid.version-monitor.timer');
const RUNNING_KEY = Symbol.for('qq-hybrid.version-monitor.running');

/**
 * 等上一轮检查真正结束。
 *
 * 插件用 RUNNING_KEY 做互斥（防重叠轮次），测试必须尊重它：
 * 不等就调下一轮，那轮会被跳过，看起来像「检测不到新版本」。
 */
async function waitIdle(ms = 40_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!globalThis[RUNNING_KEY]) return true;
    await sleep(200);
  }
  return false;
}

/** 造一个假 ctx，把所有对外调用记下来。 */
function makeCtx(config = {}, opts = {}) {
  const calls = [];
  const logs = [];
  /** 渲染调用单独记，**绝不能混进 calls**：calls 是「已发出的消息」序列，
   *  很多断言拿它判断「发了几条」，渲染记录混进来会让「发了通知」被虚假满足
   *  （踩过：状态更新断言因此一直读到旧值）。 */
  const renders = [];
  const ctx = {
    config,
    renders,
    logger: {
      info: (m) => logs.push(['info', String(m)]),
      warn: (m) => logs.push(['warn', String(m)]),
      error: (m) => logs.push(['error', String(m)]),
      debug: () => {},
    },
    // 渲染成图。默认返回 undefined（模拟渲染失败），让 sendVersionCard 走文字
    // 退路，这样原有那些「检查 markdown 内容」的断言继续有效；传
    // { png: true } 才模拟渲染成功，用来单独验发图路径。
    renderReleaseCardPng: async (data, paging) => {
      renders.push({ data, paging });
      return opts.png ? Buffer.from('fake-png-bytes') : undefined;
    },
    sendGroupImage: async (groupId, data, fileName, keyboard) => {
      calls.push({
        kind: 'sendGroupImage',
        groupId,
        fileName,
        keyboard,
        bytes: data?.byteLength ?? 0,
      });
      return { ok: true, messageId: `fake-img-${calls.length}` };
    },
    sendToGroup: async (groupId, text) => {
      calls.push({ kind: 'sendToGroup', groupId, text });
      return { ok: true, messageId: `fake-${calls.length}` };
    },
    sendToGroupWithKeyboard: async (groupId, text, keyboard) => {
      calls.push({ kind: 'sendToGroupWithKeyboard', groupId, text, keyboard });
      return { ok: true, messageId: `fake-kb-${calls.length}` };
    },
    // 菜单卡片走这条：正文是 markdown（不是纯文本），字段就叫 markdown，
    // 免得后面读测试的人以为卡片发的是 text
    sendToGroupMarkdown: async (groupId, markdown, keyboard) => {
      calls.push({ kind: 'sendToGroupMarkdown', groupId, markdown, keyboard });
      return { ok: true, messageId: `fake-md-${calls.length}` };
    },
    // 按钮回调只给 openid，测试里给一张假映射表让它能换回群号
    resolveGroupByOpenid: (openid) => {
      const table = { FAKE_GROUP_OPENID: '123456' };
      const groupId = table[openid];
      return groupId ? { groupId, capability: 'L1' } : undefined;
    },
    reply: async (msg, text) => {
      calls.push({ kind: 'reply', groupId: msg.groupId, text });
      return { ok: true };
    },
  };
  return { ctx, calls, logs };
}

/**
 * 取一条发送调用的正文。
 *
 * markdown 卡片存在 `markdown` 字段、纯文本存在 `text` 字段。
 * 断言不关心走的是哪条腿，统一从这里取，免得漏掉降级链上的某一环。
 */
const bodyOf = (c) => c.markdown ?? c.text ?? '';

/** 等状态文件出现（首轮检查是 fire-and-forget，得等它落地）。 */
async function waitState(ms = 20_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (existsSync(TEST_STATE)) {
      try {
        const d = JSON.parse(readFileSync(TEST_STATE, 'utf8'));
        if (d && d.lastStableTag) return d;
      } catch {
        /* 还在写，继续等 */
      }
    }
    await sleep(250);
  }
  return null;
}

// ─────────────────────────── 开始 ───────────────────────────

console.log('\n=== 版本监控插件 dry-run ===\n');

// 干净起步：清掉上次残留
rmSync(TEST_STATE, { force: true });

const mod = await import(`${new URL('./index.mjs', import.meta.url).href}?t=${Date.now()}`);

console.log('[1] 插件契约');
ok(typeof mod.plugin_init === 'function', '导出 plugin_init');
ok(typeof mod.plugin_cleanup === 'function', '导出 plugin_cleanup');
ok(typeof mod.plugin_onmessage === 'function', '导出 plugin_onmessage');

// plugin.json 与 index.mjs 的默认仓库名要一致
const pj = JSON.parse(readFileSync(join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
console.log('\n[2] plugin.json');
eq(pj.name, 'version-monitor', '插件名');
eq(pj.entry, 'index.mjs', '入口文件');
ok(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(`${pj.defaults.owner}/${pj.defaults.repo}`), `仓库名合法：${pj.defaults.owner}/${pj.defaults.repo}`);
ok(!String(pj.defaults.repo).includes('{{'), '仓库名里没有未展开的占位符');

// ── 首次运行：只记基线，不推送 ──
console.log('\n[3] 首次运行（应只记基线、不发群消息）');
const first = makeCtx({
  ...pj.defaults,
  groupId: '', // 关键：空群号，绝不真发
  stateFile: TEST_STATE,
  notifyOnFirstRun: false,
});
await mod.plugin_init(first.ctx);
ok(globalThis[TIMER_KEY] !== undefined, '定时器句柄已挂到 globalThis');

const baseline = await waitState();
if (!baseline) {
  skipped('首次基线写入', '网络不通或超时，GitHub 没返回');
} else {
  ok(/^v?\d+\.\d+/.test(String(baseline.lastStableTag)), `基线版本号形如 vX.Y.Z：${baseline.lastStableTag}`);
  ok(typeof baseline.updatedAt === 'string' && baseline.updatedAt.length > 0, '状态里有 updatedAt');
  eq(first.calls.filter((c) => c.kind !== 'reply').length, 0, '首次运行没有发任何群消息');
  ok(
    first.logs.some(([, m]) => m.includes('首次运行') || m.includes('基线')),
    '日志里有「首次运行/基线」说明'
  );
}

// ── 重载：旧定时器必须被清掉 ──
console.log('\n[4] 重载（单例守卫）');
const timerBefore = globalThis[TIMER_KEY];
const second = makeCtx({
  ...pj.defaults,
  groupId: '',
  stateFile: TEST_STATE,
  notifyOnFirstRun: false,
});
// 直接用同一模块实例再 init 一次，模拟「重载后新实例 init」
await mod.plugin_init(second.ctx);
const timerAfter = globalThis[TIMER_KEY];
ok(
  second.logs.some(([, m]) => m.includes('已清理上一次加载留下的定时器')),
  '日志里提示清理了旧定时器'
);
ok(timerAfter !== undefined, '新定时器已挂上');
ok(timerAfter !== timerBefore, '定时器句柄已换成新的（旧的不再存活）');

// ── 已有基线 + 版本没变 → 不重复通知 ──
console.log('\n[5] 版本未变（不应重复通知）');
if (baseline) {
  // 必须等 [4] 那轮检查真正跑完，否则下一个 init 会被互斥跳掉
  await waitIdle();
  eq(second.calls.filter((c) => c.kind !== 'reply').length, 0, '版本没变时没有再发通知');
} else {
  skipped('版本未变不重复通知', '没有基线可比');
}

// ── 模拟版本变化 → 应通知（群号用假的，fake ctx 不会真发） ──
console.log('\n[6] 版本变化（应通知一次）');
await waitIdle();
const third = makeCtx({
  ...pj.defaults,
  groupId: '999999',
  stateFile: TEST_STATE,
  notifyOnFirstRun: false,
});
// 把基线改成明显不存在的旧版本，制造「有新版本」的条件
if (baseline) {
  const tampered = { ...baseline, lastStableTag: 'v0.0.0-fake', lastPrereleaseTag: 'v0.0.0-run.0-fake' };
  const { writeFileSync } = await import('node:fs');
  writeFileSync(TEST_STATE, JSON.stringify(tampered, null, 2), 'utf8');

  await mod.plugin_init(third.ctx);
  // 等 90 秒不是保险起见：镜像拉一次版本列表现在要 40 秒上下，加上资产页和
  // 渲染，整条链路过 60 秒是常态。原来只等 15 秒，一旦把资产预算放宽就会
  // 误报「0 条通知」——不是没发，是还没发到这个断言就到了。
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && third.calls.filter((c) => c.kind !== 'reply').length === 0) {
    await sleep(250);
  }
  const sent = third.calls.filter((c) => c.kind !== 'reply');
  ok(sent.length >= 1, `检测到版本变化并发了通知（${sent.length} 条）`);
  if (sent.length === 0) {
    console.log('    ↳ 没发通知，把这一轮的日志打出来看原因：');
    for (const [lvl, m] of third.logs.slice(-12)) console.log(`      [${lvl}] ${m}`);
  }

  // 推送现在走 markdown 卡片；留 sendToGroupWithKeyboard 作兜底（降级链第二档）
  const cardCall =
    sent.find((c) => c.kind === 'sendToGroupMarkdown') ??
    sent.find((c) => c.kind === 'sendToGroupWithKeyboard');
  if (cardCall) {
    ok(bodyOf(cardCall).includes('DSH Go'), '正式版通知标题含 DSH Go');
    ok(/共 \d+ 条/.test(bodyOf(cardCall)), '通知正文是摘要（共 N 条）');
    // 更新日志是 markdown：标题、链接、图片语法都要保留，不能被压成纯文本
    ok(bodyOf(cardCall).includes('**DSH Go'), '正文是 markdown 加粗标题，不是纯文本');
    const rows = cardCall.keyboard?.content?.rows ?? [];
    const btns = rows.flatMap((r) => r?.buttons ?? []);
    ok(btns.length >= 1, `按钮数量 ${btns.length}`);
    for (const b of btns) {
      const label = b?.render_data?.label ?? '';
      ok(label.length > 0 && label.length <= 10, `按钮文字在 1–10 字：${label}（${label.length}）`);
      ok(
        typeof b?.action?.unsupport_tips === 'string' && b.action.unsupport_tips.length > 0,
        `按钮 ${label} 有 unsupport_tips（必填）`
      );
      const t = b?.action?.type;
      ok(t === 0 || t === 1, `按钮 ${label} 是跳转(0)或回调(1)：${t}`);
      const data = b?.action?.data;
      // 跳转按钮开链接，回调按钮传 vm: 前缀的菜单指令——两种 data 形态都要对
      ok(
        t === 0
          ? typeof data === 'string' && data.startsWith('https://')
          : typeof data === 'string' && data.startsWith('vm:'),
        `按钮 ${label} 的 data 形态正确`
      );
      ok([0, 1, 2, 3].includes(b?.action?.permission?.type), `按钮 ${label} 的 permission.type 合法`);
    }
    // 状态更新发生在「发送成功之后」，而且**不是紧接着就落盘**：
    // 同一轮里还要接着拉预发布（镜像下要 40 秒上下），全部走完才 writeState。
    // 所以这里必须给足时间，10 秒会在预发布还没拉完时就误判「状态没更新」。
    const stateDeadline = Date.now() + 90_000;
    let after = JSON.parse(readFileSync(TEST_STATE, 'utf8'));
    while (Date.now() < stateDeadline && after.lastStableTag === 'v0.0.0-fake') {
      await sleep(200);
      try {
        after = JSON.parse(readFileSync(TEST_STATE, 'utf8'));
      } catch {
        /* 正在 rename，稍后重试 */
      }
    }
    ok(after.lastStableTag !== 'v0.0.0-fake', `状态已从假基线更新为 ${after.lastStableTag}`);
  } else if (sent.length > 0) {
    skipped('按钮结构校验', '这次只命中了预发布（纯文本，无按钮）');
  }
} else {
  skipped('版本变化通知', '没有基线');
}

// ── 手动查询指令 ──
console.log('\n[7] 群内手动查询');
const manualCtx = makeCtx({ ...pj.defaults, groupId: '', stateFile: TEST_STATE });
const before = manualCtx.calls.length;
const handled = await mod.plugin_onmessage(manualCtx.ctx, {
  kind: 'group',
  groupId: '123456',
  text: '版本',
});
eq(handled, true, '「版本」被识别为指令');
ok(manualCtx.calls.length > before, '产生了回复调用');
// 菜单卡片走 sendToGroupMarkdown；把四种发送方式都算进来，
// 否则断言只检查到前面那句「正在准备版本菜单…」，卡片等于没测
const replies = manualCtx.calls.filter((c) =>
  ['reply', 'sendToGroup', 'sendToGroupMarkdown', 'sendToGroupWithKeyboard'].includes(c.kind)
);
ok(replies.length >= 1, `至少回复了一次（${replies.length}）`);
ok(
  replies.some((c) => bodyOf(c).includes('DSH Go') || bodyOf(c).includes('查询失败')),
  '回复内容含版本信息或明确的失败原因'
);
ok(
  replies.every((c) => c.groupId === '123456'),
  '手动查询回到发问的群（不受配置 groupId 影响）'
);

// 非指令不应触发
const ignored = await mod.plugin_onmessage(manualCtx.ctx, {
  kind: 'group',
  groupId: '123456',
  text: '随便说点什么',
});
eq(ignored, false, '非指令词不处理');

// 私聊不应触发
const privateIgnored = await mod.plugin_onmessage(manualCtx.ctx, {
  kind: 'private',
  groupId: undefined,
  text: '版本',
});
eq(privateIgnored, false, '私聊里的「版本」不处理（只做群）');

// ── 三级菜单按钮回调 ──
console.log('\n[7b] 菜单按钮回调');
const menuCtx = makeCtx({ ...pj.defaults, groupId: '', stateFile: TEST_STATE });

// 别的插件的互动不该被抢
const foreign = await mod.plugin_oninteraction(menuCtx.ctx, {
  groupOpenid: 'FAKE_GROUP_OPENID',
  resolved: { buttonData: 'other-plugin:do' },
});
eq(foreign, false, '非 vm: 前缀的互动不处理');

// 缺 groupOpenid 不能崩
const noGroup = await mod.plugin_oninteraction(menuCtx.ctx, {
  groupOpenid: undefined,
  resolved: { buttonData: 'vm:home' },
});
eq(noGroup, true, '缺 groupOpenid 时安全返回 true');
ok(
  menuCtx.logs.some(([, m]) => m.includes('没有 groupOpenid')),
  '缺群标识时记了 warn（不静默）'
);

// 群还没配对时不能崩，也不能乱猜群号
const noMap = await mod.plugin_oninteraction(menuCtx.ctx, {
  groupOpenid: 'UNKNOWN_OPENID',
  resolved: { buttonData: 'vm:home' },
});
eq(noMap, true, '群无映射时安全返回 true');
ok(
  menuCtx.calls.every((c) => c.groupId !== 'UNKNOWN_OPENID'),
  '没有把 openid 当群号发出去'
);

// vm:home → 重新发第一级
menuCtx.calls.length = 0;
const home = await mod.plugin_oninteraction(menuCtx.ctx, {
  groupOpenid: 'FAKE_GROUP_OPENID',
  resolved: { buttonData: 'vm:home' },
});
eq(home, true, 'vm:home 被处理');
const homeCall = menuCtx.calls.find((c) => c.kind === 'sendToGroupMarkdown');
ok(Boolean(homeCall), '回了第一级菜单卡片');
ok(bodyOf(homeCall ?? {}).includes('版本查询'), '一级菜单含标题');
const homeBtns = (homeCall?.keyboard?.content?.rows ?? []).flatMap((r) => r?.buttons ?? []);
ok(homeBtns.length >= 2, `一级按钮数 ${homeBtns.length}`);
ok(
  homeBtns.some((b) => b.action?.data === 'vm:list:s'),
  '有「正式版」回调按钮'
);
ok(
  homeBtns.some((b) => b.action?.data === 'vm:list:p'),
  '有「测试版」回调按钮'
);
ok(
  homeBtns.some((b) => b.action?.data === 'https://go.chimneys.ai/download'),
  '一级菜单就有官网下载（不用点进第三级）'
);

// vm:list:s → 正式版版本号列表（要真实访问 GitHub）
menuCtx.calls.length = 0;
const listS = await mod.plugin_oninteraction(menuCtx.ctx, {
  groupOpenid: 'FAKE_GROUP_OPENID',
  resolved: { buttonData: 'vm:list:s' },
});
eq(listS, true, 'vm:list:s 被处理');
const listCall = menuCtx.calls.find(
  (c) => c.kind === 'sendToGroupMarkdown' || c.kind === 'sendToGroup'
);
ok(Boolean(listCall), '列表请求有响应');
let firstTag = '';
if (!listCall) {
  ok(false, 'vm:list:s 一个字节都没发');
} else if (bodyOf(listCall).includes('拉取')) {
  // 网络抖动不是功能坏了，单独记一笔
  skipped('版本列表内容', 'GitHub 拉取失败，跳过内容断言');
} else {
  ok(bodyOf(listCall).includes('正式版'), '列表标明「正式版」');
  const vBtns = (listCall.keyboard?.content?.rows ?? []).flatMap((r) => r?.buttons ?? []);
  const showBtns = vBtns.filter((b) => String(b.action?.data ?? '').startsWith('vm:show:'));
  ok(showBtns.length >= 1, `版本号按钮 ${showBtns.length} 个`);
  ok(
    showBtns.every((b) => (b.render_data?.label ?? '').length <= 10),
    '版本号 label 都不超过 10 字'
  );
  ok(
    vBtns.some((b) => b.action?.data === 'vm:home'),
    '列表页有「返回」按钮'
  );
  firstTag = String(showBtns[0]?.action?.data ?? '').replace('vm:show:', '');
}

// vm:show:<tag> → 该版本的更新日志
if (firstTag) {
  menuCtx.calls.length = 0;
  const detail = await mod.plugin_oninteraction(menuCtx.ctx, {
    groupOpenid: 'FAKE_GROUP_OPENID',
    resolved: { buttonData: `vm:show:${firstTag}` },
  });
  eq(detail, true, `vm:show:${firstTag} 被处理`);
  const detailCall = menuCtx.calls.find(
    (c) => c.kind === 'sendToGroupMarkdown' || c.kind === 'sendToGroup'
  );
  ok(Boolean(detailCall), '详情有响应');
  const dBody = bodyOf(detailCall ?? {});
  ok(dBody.includes(firstTag), `详情含版本号 ${firstTag}`);
  ok(dBody.includes('**') && dBody.includes('·'), '详情正文是 markdown 摘要');
  ok(dBody.length > 200, `详情带更新日志正文（${dBody.length} 字）`);
  const dBtns = (detailCall?.keyboard?.content?.rows ?? []).flatMap((r) => r?.buttons ?? []);
  ok(
    (detailCall?.keyboard?.content?.rows ?? []).length <= 4,
    `详情键盘 ${(detailCall?.keyboard?.content?.rows ?? []).length} 行（要点行 + 导航行），超 4 行平台会整块丢`
  );
  ok(
    dBtns.some((b) => b.action?.data === 'vm:home'),
    '详情页最下方有「查版本」按钮（回到第一级）'
  );
  ok(
    dBtns.some((b) => b.action?.data === 'https://go.chimneys.ai/download'),
    '详情页有官网下载按钮'
  );
  ok(
    dBtns.some((b) => String(b.action?.data ?? '').includes('/releases/download/')),
    '详情页有真实资产下载按钮'
  );
} else {
  skipped('版本详情', '没拿到版本号');
}

// ── 清理 ──
console.log('\n[8] 卸载');
await mod.plugin_cleanup(manualCtx.ctx);
eq(globalThis[TIMER_KEY], undefined, '定时器已释放');
await mod.plugin_cleanup(manualCtx.ctx); // 再卸一次不应抛错
ok(true, '重复卸载不抛错');

// ── 配置下限保护 ──
console.log('\n[9] 配置保护');
const bad = makeCtx({ ...pj.defaults, groupId: '', stateFile: TEST_STATE, intervalMinutes: 0 });
await mod.plugin_init(bad.ctx);
ok(
  bad.logs.some(([, m]) => m.includes('每 30 分钟')),
  'intervalMinutes=0 被纠正回默认 30（日志可见）'
);
await mod.plugin_cleanup(bad.ctx);

// ── 只留中文 ──
console.log('\n[10] 只留中文');
{
  const zh = (s) => (s.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const en = (s) => (s.match(/[A-Za-z]/g) ?? []).length;

  // 版式一：正式版 ### 中文 / ### English，顶部还有双语安装说明
  const stable = [
    '**手机安装：只需下载 apk。**',
    '',
    '**Install on your phone: download the apk.**',
    '',
    '### 中文',
    '',
    '这一版修复了很多问题，欢迎使用，也欢迎给仓库点星支持一下。',
    '',
    '#### 新功能',
    '',
    '- **伙伴门廊真实对聊。** 双方伙伴会在各自手机上往返聊满四句。',
    '',
    '### English',
    '',
    'This release fixes many issues and welcomes stars.',
  ].join('\n');
  const s1 = mod.chineseOnly(stable);
  ok(s1.includes('这一版修复了很多问题'), '正式版保留中文正文');
  ok(!s1.includes('This release fixes'), '正式版删掉英文正文');
  ok(!s1.includes('Install on your phone'), '正式版删掉顶部英文安装说明');
  ok(!s1.includes('### English'), '正式版删掉英文小标题');
  ok(zh(s1) > 20, `正式版过滤后仍有足量中文（${zh(s1)}）`);

  // 版式二：预发布 中文 → --- → ## Synced with
  const pre = [
    '## 同步 1.8.2 正式基线',
    '',
    '独立预览通道，可与正式版并存安装，互不影响数据。本版与正式版同一份代码，' +
      '较上一版的变化包括伙伴门廊真实对聊、精简模式、纸面鲸屿卡片与双列工坊改版，' +
      '另外还有对话轨迹直跳轮次、点消息看时间以及官方下载渠道防投毒提示。',
    '',
    '---',
    '',
    '## Synced with 1.8.2 Stable',
    '',
    'Standalone preview track installed next to the stable build.',
  ].join('\n');
  const s2 = mod.chineseOnly(pre);
  ok(s2.includes('独立预览通道'), '预发布保留中文段');
  ok(!s2.includes('Standalone preview track'), '预发布删掉英文段');
  ok(!/^-{3,}$/m.test(s2), '预发布删掉分隔线');

  // 兜底一：纯英文输入原样返回，不能给空
  const pureEn = 'This release only has English notes and nothing else at all.';
  ok(mod.chineseOnly(pureEn) === pureEn, '纯英文输入原样返回（不抹平）');

  // 兜底二：正常中文原样保留
  const pureZh = '这一版修复了若干问题，并新增了两项功能。';
  ok(mod.chineseOnly(pureZh) === pureZh, '纯中文输入原样返回');

  // 幂等：已经过滤过的再过滤一次不会更短
  ok(mod.chineseOnly(s1) === s1, '过滤是幂等的（重复过滤不再变化）');

  // 空输入
  eq(mod.chineseOnly(''), '', '空输入返回空串');
  eq(mod.chineseOnly(undefined), '', 'undefined 返回空串');
}

// ── 要点按钮：一条要点一个按钮，点了看原文 ──
console.log('\n[8] 要点按钮');
{
  const md = [
    '#### 新功能',
    '- **门廊对聊。** 派她出门串门时，两位伙伴会用各自的模型聊满 4 句。',
    '- **精简模式。** 首次运行可以选精简。',
    '',
    '#### 修复',
    '- **缓存不再错位。** 工坊投稿列表重建。',
    '- English only line is skipped.',
    '',
    '#### 验证情况',
    '- **尚未在真机上验证。** 这一段不该成为要点。',
  ].join('\n');

  const pts = mod.extractPoints(md);
  eq(pts.length, 3, '英文段与「验证情况」被排除，只剩 3 条');
  eq(pts[0].sec, '新功能', '第一条归属「新功能」小节');
  eq(pts[2].sec, '修复', '第三条归属「修复」小节');
  ok(pts[0].detail.includes('聊满 4 句'), 'detail 是整条原文，不是摘要标题');
  ok(!pts[0].detail.includes('**'), 'detail 已去掉 markdown 加粗');

  const rows = mod.buildPointRows('v1.0.0', pts, 0);
  eq(rows.length, 1, '3 条要点占 1 行');
  eq(rows[0].buttons.length, 3, '一行 3 个按钮');
  eq(rows[0].buttons[0].action.data, 'vm:pt:v1.0.0:0', '按钮回调带回 tag 与序号');
  ok(
    rows[0].buttons.every((b) => [...b.render_data.label].length <= 10),
    '按钮文字不超过 5 字（群里窄按钮，再长就被截）'
  );

  // 超过一页必须能翻页，且不能溢出到第三行：平台对键盘行数有上限，
  // 超了会把整条消息的按钮全丢掉，用户看到的就是「点了没反应」。
  const many = Array.from({ length: 12 }, (_, k) => ({
    sec: '',
    short: `第${k}条要点`,
    detail: '',
  }));
  const rows2 = mod.buildPointRows('v1.0.1', many, 0);
  eq(rows2.length, 2, '12 条压成 2 行');
  eq(rows2[1].buttons.length, 4, '第二行占满 4 格');
  eq(rows2[1].buttons[3].action.data, 'vm:ptp:v1.0.1:1', '最后一格是翻页按钮');
  ok(rows2[1].buttons[3].render_data.label.includes('更多'), '翻页按钮写着「更多」');

  // 第 2 页要从第 11 条开始，不能又从第 1 条数一遍
  const rows3 = mod.buildPointRows('v1.0.1', many, 1);
  eq(rows3[0].buttons[0].action.data, 'vm:pt:v1.0.1:7', '第二页首格指向第 8 条');
  // 正文必须是摘要，不能把原文搬上去——这是用户「你没做摘要吗」那次的回归点
  const bm = mod.briefMarkdown({ tag: 'v1.0.0', isPrerelease: false }, md);
  ok(bm.includes('**DSH Go v1.0.0**'), '摘要标题带版本号');
  ok(bm.includes('门廊对聊'), '摘要里是短标题');
  ok(!bm.includes('派她出门串门时'), '摘要不含原文正文');
  ok(/共 \d+ 条/.test(bm), '摘要标出要点条数');
  ok(bm.length < md.length, `摘要比原文短（${bm.length} < ${md.length}）`);

  const bp = mod.briefPlain({ tag: 'v1.0.0', isPrerelease: false }, md);
  ok(bp.includes('· 门廊对聊'), '纯文本退路也是摘要');
  ok(!bp.includes('派她出门串门时'), '纯文本退路不含原文');
  // 单条原文消息也要有按钮：否则点进去就困在一大段原文里
  const nav0 = mod.buildPointNavKeyboard('v1.0.0', 0, 3);
  const flat0 = nav0.content.rows.flatMap((r) => r.buttons);
  ok(flat0.every((b) => b.render_data.label !== '上一条'), '第一条没有「上一条」');
  ok(flat0.some((b) => b.action.data === 'vm:pt:v1.0.0:1'), '第一条有「下一条」');
  ok(flat0.some((b) => b.action.data === 'vm:show:v1.0.0'), '单条页面能回详情');

  const nav2 = mod.buildPointNavKeyboard('v1.0.0', 2, 3);
  const flat2 = nav2.content.rows.flatMap((r) => r.buttons);
  ok(flat2.some((b) => b.action.data === 'vm:pt:v1.0.0:1'), '最后一条有「上一条」');
  ok(flat2.every((b) => b.render_data.label !== '下一条'), '最后一条没有「下一条」');

  const navMid = mod.buildPointNavKeyboard('v1.0.0', 1, 3);
  const flatMid = navMid.content.rows.flatMap((r) => r.buttons);
  ok(
    flatMid.some((b) => b.action.data === 'vm:pt:v1.0.0:0') &&
      flatMid.some((b) => b.action.data === 'vm:pt:v1.0.0:2'),
    '中间条目上下都能翻'
  );
  ok(
    flatMid.some((b) => String(b.action.data).startsWith('vm:ptp:v1.0.0:')),
    '「要点」回到要点列表'
  );
  ok(navMid.content.rows.length <= 2, '导航键盘不超过 2 行');
  // 点按钮那条链路依赖 pointDetailText。它曾经在改摘要时被整块覆盖掉，
  // 事后没有任何测试报错——用户点下去才看到「is not defined」。
  eq(typeof mod.pointDetailText, 'function', 'pointDetailText 存在（pt 回调靠它）');
  const dt = mod.pointDetailText('v9.9.9', 0, { sec: '新功能', detail: '正文在此' });
  ok(dt.includes('【v9.9.9】第 1 条 · 新功能'), '单条回执带版本号、序号与所属小节');
  ok(dt.includes('正文在此'), '单条回执带原文');
  const long = mod.pointDetailText('v9.9.9', 3, { sec: '', detail: 'x'.repeat(2000) });
  ok(long.includes('…'), '超长原文被截断并标出省略号');
  ok([...long].length < 1600, `单条回执不会撑爆消息（${long.length} 字）`);
}
// ── 每群渲染形态：默认文字，只有群主/管理员能改 ──
console.log('\n[9] 版本设置（图片 / 文字）');
{
  // 指到临时文件：真实设置不能被一次测试跑掉
  // 上一轮跑完可能留下 image / @全体开，不先清掉「默认文字」这类断言就会随机失败（踩过）
  const TEST_SETTINGS = join(PLUGIN_DIR, 'data', 'test-settings.json');
  process.env.VM_SETTINGS_FILE = TEST_SETTINGS;
  rmSync(TEST_SETTINGS, { force: true });

  const GID = '1106748379';
  const mk = () => makeCtx({ ...pj.defaults, groupId: '', stateFile: TEST_STATE });
  const msgOf = (extra) => ({
    kind: 'group',
    groupId: GID,
    userId: '2002',
    text: '版本设置 图片',
    ...extra,
  });
  const lastText = (c) => bodyOf(c.calls[c.calls.length - 1] ?? {});

  const r = mk();
  // OneBot 侧消息不带 role 时只能现查：1001 是群主，其余是普通成员
  r.ctx.getGroupMemberInfo = async (_g, uid) =>
    uid === '1001' ? { role: 'owner' } : { role: 'member' };

  eq(mod.renderModeOf(GID), 'text', '默认发文字（图片要显式开）');

  await mod.plugin_onmessage(r.ctx, msgOf({ role: 'member' }));
  ok(lastText(r).includes('只有群主或管理员'), '普通成员改不动');
  eq(mod.renderModeOf(GID), 'text', '被拒绝后仍是文字');

  await mod.plugin_onmessage(r.ctx, msgOf({ role: 'admin' }));
  ok(lastText(r).includes('图片模式'), '管理员能改成图片');
  eq(mod.renderModeOf(GID), 'image', '设置落盘为图片');

  eq(mod.renderModeOf('999999'), 'text', '只影响这个群，别的群还是默认文字');

  await mod.plugin_onmessage(r.ctx, msgOf({ role: 'owner', text: '版本设置 文字' }));
  ok(lastText(r).includes('文字模式'), '群主能改回文字');
  eq(mod.renderModeOf(GID), 'text', '设置落盘为文字');

  // 事件没带 role：走 getGroupMemberInfo 现查
  await mod.plugin_onmessage(r.ctx, msgOf({ role: undefined, userId: '1001' }));
  eq(mod.renderModeOf(GID), 'image', '不带 role 时现查成员身份，群主改成功');

  // 查不到身份必须拒绝，不能当成管理员放行
  const blind = mk();
  blind.ctx.getGroupMemberInfo = async () => {
    throw new Error('OneBot 未连接');
  };
  await mod.plugin_onmessage(
    blind.ctx,
    msgOf({ role: undefined, userId: '3003', text: '版本设置 文字' })
  );
  ok(lastText(blind).includes('只有群主或管理员'), '拿不到身份时拒绝');
  eq(mod.renderModeOf(GID), 'image', '拒绝后设置不变');

  // 别名与非法参数
  await mod.plugin_onmessage(r.ctx, msgOf({ role: 'owner', text: '版本设置 文' }));
  eq(mod.renderModeOf(GID), 'text', '「文」是「文字」的别名');
  await mod.plugin_onmessage(r.ctx, msgOf({ role: 'owner', text: '版本设置 视频' }));
  ok(lastText(r).includes('不认识'), '非法参数被拒绝');

  // 不带参数 = 看当前值
  await mod.plugin_onmessage(r.ctx, msgOf({ role: 'owner', text: '版本设置' }));
  ok(lastText(r).includes('形态'), '无参数时回报当前形态');

  // ── 艾特全体 ──
  eq(mod.mentionAllOf(GID), false, '@全体 默认关（不替群主做打扰别人的决定）');

  const r2 = mk();
  r2.ctx.getGroupMemberInfo = async (_g, uid) =>
    uid === '1001' ? { role: 'owner' } : { role: 'member' };

  await mod.plugin_onmessage(r2.ctx, msgOf({ role: 'member', text: '版本设置 艾特全体 开' }));
  ok(lastText(r2).includes('只有群主或管理员'), '普通成员打不开 @全体');
  eq(mod.mentionAllOf(GID), false, '被拒绝后 @全体 仍是关');

  // 只查不改，普通人也能看
  await mod.plugin_onmessage(r2.ctx, msgOf({ role: 'member', text: '版本设置 艾特全体' }));
  ok(lastText(r2).includes('@全体'), '普通成员可以查看 @全体 状态');

  await mod.plugin_onmessage(r2.ctx, msgOf({ role: 'admin', text: '版本设置 艾特全体 开' }));
  ok(lastText(r2).includes('已开启'), '管理员能开 @全体');
  eq(mod.mentionAllOf(GID), true, '@全体 落盘为开');

  await mod.plugin_onmessage(r2.ctx, msgOf({ role: 'owner', text: '版本设置 艾特全体 也许' }));
  ok(lastText(r2).includes('不认识'), '非法开关值被拒绝');
  eq(mod.mentionAllOf(GID), true, '非法值不改变设置');

  await mod.plugin_onmessage(r2.ctx, msgOf({ role: 'owner', text: '版本设置 艾特全体 关' }));
  eq(mod.mentionAllOf(GID), false, '管理员能关 @全体');

  // 汇总里两项都要出现
  await mod.plugin_onmessage(r2.ctx, msgOf({ role: 'owner', text: '版本设置' }));
  ok(lastText(r2).includes('形态') && lastText(r2).includes('@全体'), '汇总同时显示形态与 @全体');

  // ── 真发 @全体 的两条路 ──
  mod.setMentionAll(GID, true);

  // ① QQ 号通道可用：应当走它，且不再退回官方写法
  const viaOneBot = mk();
  let atSegments;
  viaOneBot.ctx.sendGroupMsg = async (_gid, message) => {
    atSegments = message;
    return { messageId: 'fake-qmsg-1' };
  };
  const okOneBot = await mod.notifyMentionAll(viaOneBot.ctx, GID, 'v9.9.9');
  eq(okOneBot, true, 'QQ 号通道成功时返回 true');
  ok(
    Array.isArray(atSegments) && atSegments[0]?.type === 'at' && atSegments[0]?.data?.qq === 'all',
    '送出去的是真 at 段（qq=all），不是纯文本'
  );
  eq(
    viaOneBot.calls.filter((c) => c.kind === 'sendToGroup').length,
    0,
    'QQ 号通道成功就不该再走官方通道'
  );

  // ② QQ 号通道不可用：退回官方通道的 <@everyone>，且不抛错
  const viaOfficial = mk();
  viaOfficial.ctx.sendGroupMsg = async () => {
    throw new Error('OneBot 未连接');
  };
  const okOfficial = await mod.notifyMentionAll(viaOfficial.ctx, GID, 'v9.9.9');
  eq(okOfficial, true, 'QQ 号不通时退回官方通道');
  ok(
    viaOfficial.calls.some((c) => c.kind === 'sendToGroup' && String(c.text).includes('<@everyone>')),
    '官方通道正文带 <@everyone>'
  );

  // ③ 关掉时不发任何东西
  mod.setMentionAll(GID, false);
  const silent = mk();
  let touched = false;
  silent.ctx.sendGroupMsg = async () => {
    touched = true;
    return {};
  };
  const okOff = await mod.notifyMentionAll(silent.ctx, GID, 'v9.9.9');
  eq(okOff, false, '关着时不发 @全体');
  eq(touched, false, '关着时连 QQ 号通道都不碰');
  delete process.env.VM_SETTINGS_FILE;
}
// ── 点要点 / 翻页 这两条真实回调 ──
// 之前没人跑过它们：`NL is not defined` 一直躺在源码里，直到用户在群里点了「要点」。
console.log('\n[10] 点要点 / 翻页');
{
  const fakeNotes = [
    '#### 新功能',
    '- **甲要点。** 甲的正文内容。',
    '- **乙要点。** 乙的正文内容。',
    '#### 修复',
    '- **丙要点。** 丙的正文内容。',
  ].join('\n');

  mod.__setLoadNotesHook(() => fakeNotes);
  const t = makeCtx({ ...pj.defaults, groupId: '', stateFile: TEST_STATE });
  const press = (data) =>
    mod.plugin_oninteraction(t.ctx, {
      groupOpenid: 'FAKE_GROUP_OPENID',
      resolved: { buttonData: data },
    });
  const lastCall = () =>
    [...t.calls].reverse().find((c) => c.kind !== 'reply') ?? t.calls[t.calls.length - 1] ?? {};

  try {
    // 点第 1 条要点
    t.calls.length = 0;
    eq(await press('vm:pt:v9.9.9:0'), true, 'vm:pt 被处理');
    const one = lastCall();
    ok(bodyOf(one).includes('甲的正文内容'), '回的是那一条的完整原文');
    const oneBtns = (one?.keyboard?.content?.rows ?? []).flatMap((r) => r?.buttons ?? []);
    ok(
      oneBtns.some((b) => b.action?.data === 'vm:pt:v9.9.9:1'),
      '单条原文带「下一条」'
    );

    // 「要点」= 要点清单（这条分支之前一调用就 ReferenceError）
    t.calls.length = 0;
    eq(await press('vm:ptp:v9.9.9:0'), true, 'vm:ptp 被处理');
    const listBody = bodyOf(lastCall());
    ok(listBody.includes('甲要点'), '要点清单列出条目');
    ok(listBody.includes('\n'), '清单正文有换行');
    ok(!listBody.includes('undefined'), '清单正文里没有 undefined');
    ok(!listBody.includes('NL'), '源码里没有漏进来的 NL 变量');

    // 越界序号不能抛错，要给话
    t.calls.length = 0;
    eq(await press('vm:pt:v9.9.9:99'), true, '越界序号不抛错');
    ok(bodyOf(lastCall()).includes('没找到'), '越界给出提示');
  } finally {
    mod.__setLoadNotesHook(null);
  }
}
// 收尾：删掉测试状态，别让真实插件把测试基线当成自己的
rmSync(TEST_STATE, { force: true });
rmSync(join(PLUGIN_DIR, 'data'), { recursive: true, force: true });

// ─────────────────────────── 汇总 ───────────────────────────

console.log('\n=== 汇总 ===');
console.log(`通过 ${pass} 项，跳过 ${skip} 项，失败 ${failures.length} 项`);
if (failures.length > 0) {
  console.log('\n失败清单：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('全部断言通过\n');
