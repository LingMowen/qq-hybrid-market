/**
 * 设置中心：在群里用按钮看、改**其它插件**的功能。
 *
 * 三层，全靠按钮走：
 *   ① 发「设置」→ 列出所有已加载插件，一个插件一格
 *   ② 点插件 → 该插件的面板：**功能设置**（插件自报）+ 配置开关 + 只读项
 *   ③ 点功能项 → 把那一项对应的指令当成用户发的群消息，交回该插件处理
 *
 * 为什么功能项走「转发指令」而不是直接改配置：
 * 真实的功能开关往往不在 plugin.json 的 defaults 里（版本监控的图片/文字、
 * @全体 存在 data/ 下另一个文件），框架读配置根本看不到。让插件自己声明
 * 「点这个等于发那句话」，权限判断、回执、落盘就全部复用现成实现 ——
 * 按钮和手打指令不可能出现两套行为。
 *
 * 权限：**所有人能看，群主/管理员能改**。看不需要权限是有意的：普通人看不到
 * 当前值，就会反复问「为什么没图 / 为什么没通知」。
 */

const NS = 'sc:';
/** 一行放几个按钮。群里窄按钮，5 个字以上就被截。 */
const PER_ROW = 4;
/** 平台对键盘行数容忍度不高，超了整块不显示，所以自己先掐住。 */
const MAX_ROWS = 5;
/**
 * 每页正文最多几行按钮（剩下的那一行留给导航）。
 *
 * 为什么需要分页：一组 8 个功能项就是「标题 1 行 + 按钮 2 行」，
 * 群聊管理一个插件有 30 多项，不分页会直接顶爆 5 行上限，
 * 表现是整块键盘不显示——用户看到的就是「点了设置没反应」。
 */
const BODY_ROWS = MAX_ROWS - 1;

export async function plugin_init(ctx) {
  ctx.logger.info('设置中心已就绪：群里发「设置」列出所有插件');
}

export async function plugin_onmessage(ctx, msg) {
  const text = String(msg?.text ?? '').trim();
  // 允许带参数，让没有按钮的那条腿（真实账号 / OneBot）也能全靠手打：
  //   设置                      → 插件列表
  //   设置 版本监控              → 直接进它的面板
  //   设置 版本监控 完整         → 完整版（英文键 + 说明）
  //   设置 开 版本监控 测试版    → 改布尔
  //   设置 改 版本监控 检查间隔 60 → 改数字 / 文本
  const m = /^\/?(?:设置|机器人设置|插件设置)(?:\s+(\S+))?(?:\s+(\S+))?(?:\s+(.+))?$/.exec(text);
  if (!m) return false;

  const groupId = msg?.groupId;
  if (!groupId) return false;

  const plugins = listAll(ctx);
  if (!plugins.length) {
    await say(
      ctx,
      groupId,
      '读不到插件列表：这个框架版本还没把插件注册表交给插件（需要 listPlugins 接口）。'
    );
    return true;
  }

  const a1 = m[1];
  const a2 = m[2];
  const a3 = String(m[3] ?? '').trim();

  // ── 手打改配置 ──
  // 按钮那条腿能用时这不是主路径；但真实账号那条腿根本没有按钮，
  // 那些群里这是唯一能改设置的方式。权限判得和按钮一样严。
  if (a1 === '开' || a1 === '关' || a1 === '改') {
    const who = await checkAdmin(ctx, groupId, msg);
    if (!who.ok) {
      await say(ctx, groupId, `这条只有群主或管理员能用（${who.why ?? '查不到身份'}）。`);
      return true;
    }

    const target = plugins.find((p) => p.id === a2);
    if (!target) {
      await say(ctx, groupId, `没有插件「${a2 ?? ''}」。发「设置」看全部。`);
      return true;
    }

    const sp = a3.indexOf(' ');
    const key = sp === -1 ? a3 : a3.slice(0, sp);
    const raw = sp === -1 ? '' : a3.slice(sp + 1).trim();
    if (!key) {
      await say(ctx, groupId, `写法：「设置 开 ${target.id} 键名」，或「设置 改 ${target.id} 键名 值」。`);
      return true;
    }
    if (!(key in (target.config ?? {}))) {
      await say(ctx, groupId, `「${target.id}」没有配置项 ${key}。发「设置 ${target.id} 完整」看它有哪些。`);
      return true;
    }

    let value;
    if (a1 === '开') value = true;
    else if (a1 === '关') value = false;
    else {
      if (!raw) {
        await say(ctx, groupId, `「设置 改」后面要跟上值，例如「设置 改 ${target.id} ${key} 60」。`);
        return true;
      }
      const cur = target.config[key];
      if (typeof cur === 'number') {
        value = Number(raw);
        if (!Number.isFinite(value)) {
          await say(ctx, groupId, `${key} 要一个数字，你给的是「${raw}」。`);
          return true;
        }
      } else if (typeof cur === 'boolean') {
        value = /^(true|on|开|是|1)$/i.test(raw) ? true : /^(false|off|关|否|0)$/i.test(raw) ? false : null;
        if (value === null) {
          await say(ctx, groupId, `${key} 只有开 / 关两种，用「设置 开|关 ${target.id} ${key}」。`);
          return true;
        }
      } else {
        value = raw;
      }
    }

    const r = await ctx.setPluginConfig(target.id, { [key]: value });
    if (!r?.ok) {
      await say(ctx, groupId, `没改成：${r?.error ?? '未知原因'}`);
      return true;
    }
    const shown = typeof value === 'boolean' ? (value ? '开' : '关') : String(value);
    // 有中文标签就报中文：回执是给群里人看的，不该出现 prerelease 这种键名
    const itemLabel =
      (Array.isArray(target.schema) ? target.schema : []).find((x) => x.key === key)?.label ?? key;
    await say(
      ctx,
      groupId,
      `已改：${target.name ?? target.id} · ${itemLabel} = ${shown}${r.reloaded ? '（已生效）' : '（已存盘，重启后生效）'}`
    );
    return true;
  }

  if (a1) {
    const target = plugins.find((p) => p.id === a1 || p.name === a1);
    if (!target) {
      await say(ctx, groupId, `没有插件「${a1}」。发「设置」看全部。`);
      return true;
    }
    await sendPanel(ctx, groupId, target.id, a2 === '完整' ? 'full' : 'brief');
    return true;
  }

  await sendHome(ctx, groupId, plugins);
  return true;
}

export async function plugin_oninteraction(ctx, ev) {
  const data = ev?.resolved?.buttonData;
  if (typeof data !== 'string' || !data.startsWith(NS)) return false;

  const groupId = groupIdOf(ctx, ev);
  if (!groupId) {
    ctx.logger.warn('互动事件里解析不出群号，忽略');
    return true;
  }

  const rest = data.slice(NS.length);
  const cut = rest.indexOf(':');
  const cmd = cut === -1 ? rest : rest.slice(0, cut);
  const payload = cut === -1 ? '' : rest.slice(cut + 1);

  try {
    if (cmd === 'home') {
      await sendHome(ctx, groupId, listAll(ctx));
      return true;
    }

    if (cmd === 'p') {
      await sendPanel(ctx, groupId, payload);
      return true;
    }

    // 「完整」：英文键照实写的那一页
    if (cmd === 'f') {
      await sendPanel(ctx, groupId, payload, 'full');
      return true;
    }

    // 旧按钮（上一版推出去的）点进来也落到完整版，别让人看到「未知指令」
    if (cmd === 'c') {
      await sendPanel(ctx, groupId, payload, 'full');
      return true;
    }

    // 「m:<插件>:<键>:<序号>」切换多选里的某一项
    if (cmd === 'm') {
      const parts = payload.split(':');
      if (parts.length < 3) {
        await say(ctx, groupId, '这个按钮的数据不完整，发「设置」重新进一次。');
        return true;
      }
      const idx = parts.pop();
      const key = parts.pop();
      await toggleMulti(ctx, {
        groupId,
        ev,
        id: parts.join(':'),
        key,
        index: Number.parseInt(idx, 10),
      });
      return true;
    }

    // 「s:<插件>:<键>」切下一个可选值（select 类配置项）
    if (cmd === 's') {
      const sep = payload.lastIndexOf(':');
      if (sep <= 0) {
        await say(ctx, groupId, '这个按钮的数据不完整，发「设置」重新进一次。');
        return true;
      }
      await cycleSelect(ctx, {
        groupId,
        ev,
        id: payload.slice(0, sep),
        key: payload.slice(sep + 1),
      });
      return true;
    }

    if (cmd === 'run') {
      await runSetting(ctx, { groupId, ev, payload });
      return true;
    }

    if (cmd === 't') {
      const sep = payload.indexOf(':');
      if (sep <= 0) {
        await say(ctx, groupId, '这个按钮的数据不完整，发「设置」重新进一次。');
        return true;
      }
      await toggleConfig(ctx, {
        groupId,
        ev,
        id: payload.slice(0, sep),
        key: payload.slice(sep + 1),
      });
      return true;
    }

    ctx.logger.warn(`未知的设置中心指令：${cmd}`);
    return true;
  } catch (e) {
    ctx.logger.error(`设置中心处理异常：${e?.message ?? e}`);
    await say(ctx, groupId, `设置中心出错了：${e?.message ?? e}`);
    return true;
  }
}

/* ───────────────────────── 第一级：插件列表 ───────────────────────── */

async function sendHome(ctx, groupId, plugins) {
  if (!plugins.length) {
    await say(ctx, groupId, '现在一个插件都没加载。');
    return;
  }

  const rows = [];
  for (let i = 0; i < plugins.length; i += PER_ROW) {
    rows.push({
      buttons: plugins.slice(i, i + PER_ROW).map((p, j) =>
        btn(`p${i + j}`, clip(p.name ?? p.id, 5), `${NS}p:${p.id}`, 2)
      ),
    });
  }

  const markdown = [
    `**插件设置** · 共 ${plugins.length} 个`,
    '点按钮进某个插件的设置。功能项点一下就生效，不用重启。',
  ].join('\n');

  await sendCard(
    ctx,
    groupId,
    markdown,
    { content: { rows: rows.slice(0, MAX_ROWS) } },
    `插件设置（${plugins.length} 个）：\n` +
      plugins.map((p, i) => `${i + 1}. ${p.name ?? p.id}（${p.id}）`).join('\n') +
      '\n\n发「设置」重新打开。'
  );
}

/* ───────────────────────── 第二级：插件面板 ───────────────────────── */

/**
 * 插件面板（简略版）。
 *
 * 这一页只有中文：每项都是「中文名 + 当前状态」，能点的才放上来。
 * 英文键、模板、数字一个都不出现——那些全在完整版。
 * 用户看到一屏 9 条英文长文本会直接放弃这个功能（他说过「这么复杂」）。
 */
async function sendPanel(ctx, groupId, rawId, mode = 'brief') {
  // 页号跟在 id 后面：`p:群聊管理:2`。没有页号就是第一页（老按钮照旧能用）
  const [id, pageRaw] = String(rawId).split(':');
  const pageNo = Math.max(0, Number.parseInt(pageRaw ?? '0', 10) || 0);
  const plugin = listAll(ctx).find((p) => p.id === id);
  if (!plugin) {
    await say(ctx, groupId, `找不到插件「${id}」，可能刚被卸载了。发「设置」重新打开。`);
    return;
  }

  const settings = await settingsOf(ctx, id, groupId);
  const entries = Object.entries(plugin.config ?? {});
  const bools = entries.filter(([, v]) => typeof v === 'boolean');
  const others = entries.filter(([, v]) => typeof v !== 'boolean');

  const head = `**${plugin.name ?? plugin.id}** · \`${plugin.id}\`${plugin.version ? ` v${plugin.version}` : ''}`;
  const summary = settings?.summary || plugin.description;
  const hasConfig = entries.length > 0;

  if (mode === 'full') {
    await sendFull(ctx, groupId, id, { head, bools, others, schema: plugin.schema });
    return;
  }

  const groups = settings?.groups ?? [];
  const lines = [head];
  if (summary) lines.push(summary);

  // 插件自报的布尔开关（plugin_config_schema 里 type=boolean）
  const boolItems = (Array.isArray(plugin.schema) ? plugin.schema : []).filter(
    (it) => it && it.type === 'boolean' && !it.hidden && String(it.key) in (plugin.config ?? {})
  );

  // 下拉型配置（type=select）：点一下切到下一个可选值，不用记英文键名。
  // 只收「配置里确实存在这个键」的项——schema 声明了但 config 没这个键，
  // 说明插件用的是默认值，画出来点了也改不动（setPluginConfig 会凭空造一个键）。
  // 多选型（type=multi-select）：值是一个数组，每个可选项一个开关按钮
  const multiItems = (Array.isArray(plugin.schema) ? plugin.schema : []).filter(
    (it) =>
      it &&
      it.type === 'multi-select' &&
      !it.hidden &&
      Array.isArray(it.options) &&
      it.options.length > 0 &&
      String(it.key) in (plugin.config ?? {})
  );

  // 纯展示型（type=text / html）：只在正文里说一句，不占按钮
  const noteItems = (Array.isArray(plugin.schema) ? plugin.schema : []).filter(
    (it) => it && (it.type === 'text' || it.type === 'html') && !it.hidden
  );

  const selectItems = (Array.isArray(plugin.schema) ? plugin.schema : []).filter(
    (it) =>
      it &&
      it.type === 'select' &&
      !it.hidden &&
      Array.isArray(it.options) &&
      it.options.length > 1 &&
      String(it.key) in (plugin.config ?? {})
  );

  // 这个群发不了按钮（真实账号那条腿 / 还没配对 / L3 档）：
  // 换成一份「照着发这句」的文字清单。功能一点不少，只是要动手打字——
  // 这比发一条点不动的假按钮诚实得多。
  const canKb =
    typeof ctx.canSendKeyboard === 'function' ? ctx.canSendKeyboard(String(groupId)) : true;
  if (!canKb) {
    const plain = [`${plugin.name ?? plugin.id}（${plugin.id}）`];
    if (summary) plain.push(summary);
    if (groups.length) {
      groups.forEach((g) => {
        const items = g.items ?? [];
        if (!items.length) return;
        if (groups.length > 1) plain.push('', `【${g.name}】`);
        for (const it of items) plain.push(`· ${it.label} → 发「${it.say}」`);
      });
    }
    if (boolItems.length) {
      plain.push('', '【开关】');
      for (const it of boolItems) {
        const on = Boolean(plugin.config[it.key]);
        plain.push(
          `· ${it.label}：${on ? '开' : '关'} → 要改成${on ? '关' : '开'}就发「设置 ${on ? '关' : '开'} ${id} ${it.key}」`
        );
      }
    }
    if (selectItems.length) {
      plain.push('', '【可选值】');
      for (const it of selectItems) {
        plain.push(`· ${it.label}：${optionLabelOf(it, plugin.config[it.key])}`);
        plain.push(
          `  改成别的就发「设置 ${id} ${it.key} <值>」，可选：${it.options
            .map((o) => o.label)
            .join(' / ')}`
        );
      }
    }
    if (multiItems.length) {
      plain.push('', '【可多选】');
      for (const it of multiItems) {
        const cur = Array.isArray(plugin.config[it.key]) ? plugin.config[it.key] : [];
        plain.push(
          `· ${it.label}：${cur.length ? cur.join('、') : '（没选）'} → 要改就发「设置 ${id} ${it.key} 值1,值2」`
        );
      }
    }
    if (noteItems.length) {
      plain.push('', '【说明】');
      for (const it of noteItems) plain.push(plainTextOf(it));
    }
    if (!groups.length && !boolItems.length && !selectItems.length && !multiItems.length) {
      plain.push('', '这个插件没有可设置的项。');
    }
    if (hasConfig) plain.push('', `看全部配置项：发「设置 ${id} 完整」`);
    plain.push('', '本群没有按钮，照上面那行发就行。');
    await say(ctx, groupId, plain.join('\n'));
    return;
  }

  // ── 分页 ──
  // 先把「设置组」和「布尔开关组」拼成同样的块，再按行预算切页。
  // 这样一套渲染逻辑管两种来源，不必写两遍分页。
  // 布尔开关排在最前：它是真正落到 config.json 的配置，最常改；
  // 排在后面会被分页挤到第二页，用户点进来第一屏看不到它。
  const blocks = [];
  if (boolItems.length) blocks.push({ kind: 'bool', name: '开关', items: boolItems });
  if (selectItems.length) blocks.push({ kind: 'select', name: '可选值', items: selectItems });
  if (multiItems.length) blocks.push({ kind: 'multi', name: '可多选', items: multiItems });
  groups.forEach((g, gi) => {
    const items = g.items ?? [];
    if (items.length) blocks.push({ kind: 'settings', gi, name: g.name, items });
  });

  const pages = [];
  let curPage = { blocks: [], used: 0 };
  for (const b of blocks) {
    // 只按**按钮行**算预算：组标题是正文里的文字，不占键盘行。
    // 平台那条上限管的是 keyboard.rows，文字再长也不会让按钮消失。
    const need = Math.ceil(b.items.length / PER_ROW);
    if (curPage.blocks.length && curPage.used + need > BODY_ROWS) {
      pages.push(curPage);
      curPage = { blocks: [], used: 0 };
    }
    curPage.blocks.push(b);
    curPage.used += need;
  }
  if (curPage.blocks.length) pages.push(curPage);

  const totalPages = Math.max(1, pages.length);
  const pageIndex = Math.min(pageNo, totalPages - 1);
  const shown = pages[pageIndex] ?? { blocks: [] };

  if (totalPages > 1) lines.push('', `第 ${pageIndex + 1}/${totalPages} 页`);

  const rows = [];
  for (const b of shown.blocks) {
    lines.push('', `**${b.name}**`);
    if (b.kind === 'bool') {
      lines.push(
        b.items.map((it) => `${clip(it.label ?? it.key, 5)} ${plugin.config[it.key] ? '开' : '关'}`).join(' · ')
      );
      for (let i = 0; i < b.items.length; i += PER_ROW) {
        rows.push({
          buttons: b.items.slice(i, i + PER_ROW).map((it) => {
            const on = Boolean(plugin.config[it.key]);
            return btn(`s_${it.key}`, clip(it.label ?? it.key, 5), `${NS}t:${id}:${it.key}`, on ? 4 : 1);
          }),
        });
      }
      continue;
    }

    if (b.kind === 'multi') {
      // 多选没法用「一个按钮代表一个值」表达选中状态，所以每个可选项一个按钮，
      // 选中的画蓝底白字。点一下切换选中与否，和开关一个手感。
      for (const it of b.items) {
        const cur = Array.isArray(plugin.config[it.key]) ? plugin.config[it.key] : [];
        const picked = it.options
          .filter((o) => cur.includes(o.value))
          .map((o) => o.label)
          .join('、');
        lines.push(`${it.label}：${picked || '（没选）'}`);
        for (let i = 0; i < it.options.length; i += PER_ROW) {
          rows.push({
            buttons: it.options.slice(i, i + PER_ROW).map((o, j) => {
              const oi = i + j;
              const on = cur.includes(o.value);
              return btn(`m_${it.key}_${oi}`, clip(o.label, 5), `${NS}m:${id}:${it.key}:${oi}`, on ? 4 : 1);
            }),
          });
        }
      }
      continue;
    }

    if (b.kind === 'select') {
      lines.push(
        b.items.map((it) => `${it.label}：${optionLabelOf(it, plugin.config[it.key])}`).join(' · ')
      );
      for (let i = 0; i < b.items.length; i += PER_ROW) {
        rows.push({
          buttons: b.items.slice(i, i + PER_ROW).map((it) =>
            // 按钮上直接写当前值（「5分钟」），比写键名好认；点一下就是下一个值
            btn(
              `sel_${it.key}`,
              clip(optionLabelOf(it, plugin.config[it.key]), 5),
              `${NS}s:${id}:${it.key}`,
              1
            )
          ),
        });
      }
      continue;
    }

    // 不画 ● ○：这些是动作（点一下等于发那条指令），不是开关，
    // 圆圈只会让人问「这是什么」，反而要多解释一段。
    lines.push(b.items.map((it) => it.label).join(' · '));
    for (let i = 0; i < b.items.length; i += PER_ROW) {
      rows.push({
        buttons: b.items.slice(i, i + PER_ROW).map((it, j) => {
          const ii = i + j;
          return btn(
            `g${b.gi}_${ii}`,
            clip(it.label, 5),
            `${NS}run:${id}:${b.gi}:${ii}`,
            // 当前生效的那一项画成蓝底白字，一眼看出选的是哪个
            it.active ? 4 : 1
          );
        }),
      });
    }
  }

  if (noteItems.length) {
    lines.push('');
    for (const it of noteItems) lines.push(plainTextOf(it));
  }

  if (!blocks.length) {
    lines.push('', '这个插件没有可设置的项。');
  }

  const extra = [];
  if (pageIndex > 0) extra.push(btn('prev', '上一页', `${NS}p:${id}:${pageIndex}`, 0));
  if (pageIndex < totalPages - 1) extra.push(btn('next', '下一页', `${NS}p:${id}:${pageIndex + 2}`, 0));
  extra.push(btn('back', '返回', `${NS}home`, 0));
  if (hasConfig) extra.push(btn('fullv', '完整', `${NS}f:${id}`, 0));

  const text = lines.join('\n');
  await sendCard(ctx, groupId, text, panelKeyboard(rows, extra), text);
}

/**
 * 完整版：这个插件的全部配置，英文键照实写。
 *
 * 两版读的是同一份设置（ctx.config 已经合过默认值 + 用户覆盖），
 * 所以在这里点开关、去简略版再看，状态是通的。
 */
async function sendFull(ctx, groupId, id, { head, bools, others, schema }) {
  // 插件自报的配置说明：有就显示中文标签 + 一句解释，没有就退回原始英文键。
  // 不因为它缺失就报错——老的、只声明 defaults 的插件照样能开这一页。
  const meta = new Map((Array.isArray(schema) ? schema : []).map((it) => [String(it.key), it]));
  const labelOf = (k) => meta.get(String(k))?.label ?? String(k);
  const hintOf = (k) => {
    const d = meta.get(String(k))?.description;
    if (!d) return '';
    const chars = [...String(d)];
    return `｜${chars.length > 18 ? `${chars.slice(0, 18).join('')}…` : d}`;
  };

  const lines = [head, '', '**完整设置**（布尔项和可选值项都能直接点）'];
  const rows = [];

  if (bools.length) {
    bools.forEach(([k, v], i) => lines.push(`${i + 1}. ${labelOf(k)} = ${v ? '开' : '关'}${hintOf(k)}`));
    for (let i = 0; i < bools.length; i += PER_ROW) {
      rows.push({
        buttons: bools.slice(i, i + PER_ROW).map(([k, v], j) => {
          const no = i + j + 1;
          return btn(`b${no}`, `${no}${v ? '开' : '关'}`, `${NS}t:${id}:${k}`, v ? 3 : 0);
        }),
      });
    }
  }

  // 可选值项单独拎出来：它们是这一页里唯一「点得动」的非布尔项
  const selects = others.filter(([k]) => {
    const it = meta.get(String(k));
    return it?.type === 'select' && Array.isArray(it.options) && it.options.length > 1;
  });

  if (selects.length) {
    // 放在最前面：完整版的按钮行只有 4 行预算，放后面会被布尔项挤掉，
    // 而这项恰好是唯一能点一下改掉的数字配置。
    for (let i = selects.length - 1; i >= 0; i -= 1) {
      const [k, v] = selects[i];
      const it = meta.get(String(k));
      rows.unshift({
        buttons: [btn(`sel_${k}`, clip(optionLabelOf(it, v), 5), `${NS}s:${id}:${k}`, 1)],
      });
    }
  }

  if (others.length) {
    if (bools.length) lines.push('');
    for (const [k, v] of others) {
      const it = meta.get(String(k));
      const shown =
        it?.type === 'select' && Array.isArray(it.options) ? optionLabelOf(it, v) : oneLine(v);
      lines.push(`· ${labelOf(k)} = ${shown}${hintOf(k)}`);
    }
    lines.push('', `文字 / 数字项：在群里发指令改，或改 data/plugin-settings/${id}.json 后重启。`);
  }

  if (!bools.length && !others.length) lines.push('', '这个插件没有任何配置项。');

  const extra = [btn('briefv', '简略', `${NS}p:${id}`, 0)];
  const text = lines.join('\n');
  await sendCard(ctx, groupId, text, panelKeyboard(rows, extra), text);
}

function panelKeyboard(rows, extra = []) {
  // 次要入口（简略 / 完整）与返回键共用最后一行，不额外吃一行
  const back = { buttons: [...extra, btn('back', '返回列表', `${NS}home`, 0)] };
  // 行数优先给真正的开关，但返回键永远保留：宁可少显示一行，也不能让人退不出去
  return { content: { rows: [...rows.slice(0, MAX_ROWS - 1), back] } };
}

/** 值压成一行：换行会把它撑成两三行，一个模板就能顶满屏。 */
function oneLine(v) {
  const s = preview(v).replace(/\s+/g, ' ').trim();
  const chars = [...s];
  return chars.length > 30 ? `${chars.slice(0, 30).join('')}…` : s;
}

function plainPanel(plugin, groups, entries) {
  const out = [`插件 ${plugin.name ?? plugin.id}（${plugin.id}）`];
  for (const g of groups) {
    out.push(`\n${g.name}：${(g.items ?? []).map((i) => i.label).join('、')}`);
  }
  if (entries.length) {
    out.push('\n配置：');
    for (const [k, v] of entries) out.push(`${k} = ${preview(v)}`);
  }
  if (groups.length || entries.length) out.push('\n按钮要在 QQ 客户端里点，纯文本发不出来。');
  return out.join('\n');
}

/* ───────────────────────── 点功能项 ───────────────────────── */

async function runSetting(ctx, { groupId, ev, payload }) {
  const parts = payload.split(':');
  if (parts.length < 3) {
    await say(ctx, groupId, '这个按钮的数据不完整，发「设置」重新进一次。');
    return;
  }

  const id = parts[0];
  const gi = Number(parts[1]);
  const ii = Number(parts[2]);

  const settings = await settingsOf(ctx, id, groupId);
  const item = settings?.groups?.[gi]?.items?.[ii];
  if (!item) {
    await say(
      ctx,
      groupId,
      `这一项已经变了（插件可能刚更新过）。发「设置」重新打开 ${id} 的设置。`
    );
    return;
  }

  if (typeof ctx.runPluginCommand !== 'function') {
    await say(ctx, groupId, '这个框架版本还不支持在群里改设置（缺少 runPluginCommand）。');
    return;
  }

  // 权限由**目标插件自己**再判一次：这里先挡一道，是为了不让普通成员
  // 白点一下才被拒；真正的判据仍在那个插件的指令里。
  const who = await checkAdmin(ctx, groupId, ev);
  if (!who.ok) {
    await say(ctx, groupId, `只有群主或管理员能改设置（${who.why}）。`);
    return;
  }

  const handled = await ctx.runPluginCommand(id, commandMessage(groupId, who, item.say));
  if (!handled) {
    await say(ctx, groupId, `「${item.say}」这条指令 ${id} 没接，可能插件刚被卸载。`);
    return;
  }

  // 目标插件自己已经回过执了（比如「已切到图片模式」），这里只要把面板刷新一次
  await sendPanel(ctx, groupId, id);
}

/** 造一条「用户发的消息」，带上操作者身份，让目标插件的权限判断照常工作。 */
function commandMessage(groupId, who, text) {
  return {
    kind: 'group',
    groupId: String(groupId),
    userId: who.userId ? String(who.userId) : undefined,
    role: who.role,
    text,
    time: Date.now(),
    messageId: `sc-${Date.now()}`,
  };
}

/* ───────────────────────── 改配置开关 ───────────────────────── */

/** HTML 说明去掉标签，只留人能看到的那几个字。 */
function stripTags(html) {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/[^>]+>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

/** text / html 类 schema 项渲染成一行说明。 */
function plainTextOf(item) {
  const body = item?.type === 'html' ? stripTags(item.value ?? item.description ?? '') : String(item?.value ?? item?.description ?? '');
  const label = item?.label ? `${item.label}：` : '';
  const one = body.replace(/\s+/g, ' ').trim();
  const chars = [...one];
  return `${label}${chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : one}`;
}

/**
 * 切换多选里的某一项。
 *
 * 值必须是个数组；配置里不是数组（手写成逗号串之类）就按空数组起算，
 * 但不悄悄覆盖——先把话说清楚，再写回去。
 */
async function toggleMulti(ctx, { groupId, ev, id, key, index }) {
  const who = await checkAdmin(ctx, groupId, ev);
  if (!who.ok) {
    await say(ctx, groupId, `只有群主或管理员能改设置（${who.why}）。`);
    return;
  }

  const plugin = listAll(ctx).find((p) => p.id === id);
  const item = (Array.isArray(plugin?.schema) ? plugin.schema : []).find(
    (it) => it && it.type === 'multi-select' && String(it.key) === String(key)
  );
  const options = Array.isArray(item?.options) ? item.options : [];
  const opt = Number.isInteger(index) ? options[index] : undefined;
  if (!opt) {
    await say(ctx, groupId, `「${id}」的 ${key} 没有第 ${Number(index) + 1} 个选项。`);
    return;
  }

  if (typeof ctx.setPluginConfig !== 'function') {
    await say(ctx, groupId, '这个框架版本还不支持在群里改配置（缺少 setPluginConfig）。');
    return;
  }

  const rawCur = ctx.getPluginConfig?.(id)?.[key];
  const cur = Array.isArray(rawCur) ? [...rawCur] : [];
  const at = cur.indexOf(opt.value);
  if (at === -1) cur.push(opt.value);
  else cur.splice(at, 1);

  const r = await ctx.setPluginConfig(id, { [key]: cur });
  if (!r?.ok) {
    await say(ctx, groupId, `没改成：${r?.error ?? '未知原因'}`);
    return;
  }

  const picked = options.filter((o) => cur.includes(o.value)).map((o) => o.label);
  const tail = r.reloaded ? '插件已重载，立刻生效。' : '已存盘，重启后生效。';
  await say(
    ctx,
    groupId,
    `${item.label ?? key} 现在是：${picked.length ? picked.join('、') : '（没选）'}。${tail}`
  );
  await sendPanel(ctx, groupId, id, 'full');
}

/** select 项的当前值显示成中文（找不到就原样显示）。 */
function optionLabelOf(item, value) {
  const hit = (item?.options ?? []).find((o) => o.value === value);
  if (hit?.label) return String(hit.label);
  return value === undefined || value === null ? '未设置' : String(value);
}

/**
 * 点一下可选值按钮：切到 options 里的下一个值。
 *
 * 为什么不是「弹一个列表让人选」：可选值通常只有 4 个左右，
 * 每点一次换一个、正文立刻显示新值，比多跳一页快。
 * 转一圈会回到第一个，所以点错了继续点就行。
 */
async function cycleSelect(ctx, { groupId, ev, id, key }) {
  const who = await checkAdmin(ctx, groupId, ev);
  if (!who.ok) {
    await say(ctx, groupId, `只有群主或管理员能改设置（${who.why}）。`);
    return;
  }

  const plugin = listAll(ctx).find((p) => p.id === id);
  const item = (Array.isArray(plugin?.schema) ? plugin.schema : []).find(
    (it) => it && it.type === 'select' && String(it.key) === String(key)
  );
  const options = Array.isArray(item?.options) ? item.options : [];
  if (options.length < 2) {
    await say(ctx, groupId, `「${id}」的 ${key} 没有可切换的值。`);
    return;
  }

  if (typeof ctx.setPluginConfig !== 'function') {
    await say(ctx, groupId, '这个框架版本还不支持在群里改配置（缺少 setPluginConfig）。');
    return;
  }

  const cur = ctx.getPluginConfig?.(id)?.[key];
  const idx = options.findIndex((o) => o.value === cur);
  const next = options[(idx + 1) % options.length];

  const r = await ctx.setPluginConfig(id, { [key]: next.value });
  if (!r?.ok) {
    await say(ctx, groupId, `没改成：${r?.error ?? '未知原因'}`);
    return;
  }

  const tail = r.reloaded ? '插件已重载，立刻生效。' : '已存盘，重启后生效。';
  await say(ctx, groupId, `${item.label ?? key} 改成「${next.label ?? next.value}」。${tail}`);
  await sendPanel(ctx, groupId, id, 'full');
}

async function toggleConfig(ctx, { groupId, ev, id, key }) {
  const who = await checkAdmin(ctx, groupId, ev);
  if (!who.ok) {
    await say(ctx, groupId, `只有群主或管理员能改设置（${who.why}）。`);
    return;
  }

  const cur = ctx.getPluginConfig?.(id)?.[key];
  const next = !(cur === true);

  if (typeof ctx.setPluginConfig !== 'function') {
    await say(ctx, groupId, '这个框架版本还不支持在群里改配置（缺少 setPluginConfig）。');
    return;
  }

  const r = await ctx.setPluginConfig(id, { [key]: next });

  if (!r?.ok) {
    await say(ctx, groupId, `没改成：${r?.error ?? '未知原因'}`);
    return;
  }

  const tail = r.reloaded
    ? '插件已重载，立刻生效。'
    : r.error
    ? `${r.error}（已存盘，重启后生效）`
    : '已存盘，重启后生效。';

  await say(ctx, groupId, `已把 ${id} 的 ${key} 改成「${next ? '开' : '关'}」。${tail}`);
  // 开关在完整版上，改完就回完整版——跳回简略版会让人以为没生效
  await sendPanel(ctx, groupId, id, 'full');
}

/* ───────────────────────── 工具 ───────────────────────── */

function listAll(ctx) {
  try {
    return typeof ctx.listPlugins === 'function' ? ctx.listPlugins() : [];
  } catch (e) {
    ctx.logger.warn(`读插件列表失败：${e?.message ?? e}`);
    return [];
  }
}

async function settingsOf(ctx, id, groupId) {
  if (typeof ctx.getPluginSettings !== 'function') return undefined;
  try {
    return (await ctx.getPluginSettings(id, groupId)) ?? undefined;
  } catch (e) {
    ctx.logger.warn(`${id}: 取设置菜单失败：${e?.message ?? e}`);
    return undefined;
  }
}

function groupIdOf(ctx, ev) {
  if (ev?.groupId) return String(ev.groupId);
  const openid = ev?.groupOpenid;
  if (!openid) return undefined;
  try {
    return ctx.resolveGroupByOpenid?.(openid)?.groupId;
  } catch {
    return undefined;
  }
}

/**
 * 判权限。
 *
 * 互动事件里官方侧只给 openid，先换成 QQ 号再查群名片；
 * **查不到就拒绝** —— 不能把「查不到」当成管理员放行。
 */
async function checkAdmin(ctx, groupId, ev) {
  let userId = ev?.userId;
  if (!userId && ev?.userOpenid) {
    userId = ctx.resolveUser?.(ev.userOpenid)?.userId;
  }

  const direct = ev?.role;
  if (direct === 'owner' || direct === 'admin') return { ok: true, role: direct, userId };

  if (!userId) return { ok: false, why: '拿不到你的 QQ 号，协议端可能没连上' };

  let role;
  try {
    const m = await ctx.getGroupMemberInfo(String(groupId), String(userId));
    role = m?.role;
  } catch (e) {
    return { ok: false, why: `查群身份失败：${e?.message ?? e}` };
  }

  if (role === 'owner' || role === 'admin') return { ok: true, role, userId };
  return {
    ok: false,
    role,
    userId,
    why: role === 'member' ? '你是普通群成员' : '查不到你在群里的身份',
  };
}

function btn(id, label, data, style = 2) {
  return {
    id,
    render_data: { label, style },
    action: {
      type: 1,
      data,
      unsupport_tips: '当前 QQ 版本不支持按钮，请升级后再试',
      permission: { type: 2 },
    },
  };
}

function clip(text, n) {
  const chars = [...String(text ?? '')];
  return chars.length <= n ? chars.join('') : chars.slice(0, n).join('');
}

function preview(v) {
  let s;
  if (Array.isArray(v)) s = v.join('、');
  else if (v && typeof v === 'object') s = JSON.stringify(v);
  else if (v === '') s = '（空）';
  else s = String(v);

  const chars = [...s];
  return chars.length > 40 ? `${chars.slice(0, 40).join('')}…` : s;
}

async function sendCard(ctx, groupId, markdown, keyboard, fallbackText) {
  let ack = await ctx.sendToGroupMarkdown?.(groupId, markdown, keyboard);
  if (ack?.ok) return ack;

  if (fallbackText) {
    ack = await ctx.sendToGroupWithKeyboard?.(groupId, fallbackText, keyboard);
    if (ack?.ok) return ack;
  }
  return say(ctx, groupId, fallbackText ?? markdown);
}

async function say(ctx, groupId, text) {
  if (!groupId) {
    ctx.logger.info(`（没有群号，只记日志）${text}`);
    return { ok: false, error: 'no groupId' };
  }
  return ctx.sendToGroup(String(groupId), text);
}

// ─────────────────────────── 自己的设置清单 ───────────────────────────

/**
 * 本插件也照同一套规矩自报功能，所以「设置中心」的列表里点自己也能看到按钮。
 * 只有一条：把面板重新打开一遍（换手机、消息被刷走了都用得上）。
 */
export function plugin_settings() {
  return {
    summary: '把所有插件的设置集中成按钮，改完立刻生效',
    groups: [
      {
        name: '面板',
        items: [{ label: '重开', say: '设置' }],
      },
    ],
  };
}

// ─────────────────────── 配置项自报（供设置中心渲染） ───────────────────────
export const plugin_config_schema = [
  {
    key: 'adminOnly',
    type: 'boolean',
    label: '只给管理',
    default: false,
    reactive: true,
    description: '打开后只有群主和管理员能打开设置面板，普通成员发「设置」不理',
  },
];
