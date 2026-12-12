/**
 * 指令示例插件。
 *
 * 演示本框架插件的写法，以及一个关键区别：
 * 收到消息不等于把消息复读出去——消息是指令的输入，回的是指令的结果。
 *
 * 试法：
 *   在群里发「菜单」        → 回一张指令表
 *   在群里发「1」/「2」/「3」 → 执行对应指令并回结果
 *   发其它内容            → 本插件不感兴趣，交回框架（不会回复）
 */

/** 插件上下文用到的部分，写成注释便于对照文档。 */
export async function plugin_init(ctx) {
  ctx.logger.info(`已就绪，菜单标题「${ctx.config.menuTitle ?? '可用指令'}」`);
}

export async function plugin_onmessage(ctx, msg) {
  // 只处理群消息
  if (msg.kind !== 'group' || !msg.groupId) return false;

  const text = (msg.text ?? '').trim();
  if (!text) return false;

  // ① 菜单
  if (text === '菜单' || text === '指令' || text === 'help') {
    await ctx.reply(
      msg,
      [
        `【${ctx.config.menuTitle ?? '可用指令'}】`,
        '',
        '1  查看当前群信息',
        '2  查看发送能力（是否已配对）',
        '3  报时',
        '4  看群成员的真实 QQ 号（前 10 个）',
        '',
        '直接发数字即可。',
      ].join('\n')
    );
    return true;
  }

  // ② 数字指令
  if (/^[1-9]$/.test(text)) {
    let reply;
    switch (text) {
      case '1':
        reply = [
          '当前群信息',
          `群号：${msg.groupId}`,
          // senderIsQq 为 false 时只有 openid：此时说「你的 QQ」是假的，
          // 用户会以为自己号有问题。分开写清楚。
          msg.senderIsQq
            ? `你的 QQ：${msg.senderKey}`
            : `你的标识（openid）：${msg.senderKey || '未知'}`,
          msg.senderIsQq ? '' : '（QQ 号那条通道离线，暂时只能拿到 openid）',
          `你的昵称：${msg.nickname ?? '未知'}`,
          msg.role ? `群身份：${msg.role}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        break;

      case '2': {
        const info = ctx.resolveGroup(msg.groupId);
        reply = info
          ? ['发送能力', `已配对：是`, `档位：${info.capability}`, '结论：可以直接发群消息'].join('\n')
          : ['发送能力', '已配对：否', '结论：这个群还没学习到 openid，暂时发不出去'].join('\n');
        break;
      }

      case '3': {
        const now = new Date();
        reply = `现在是 ${now.getHours().toString().padStart(2, '0')}:${now
          .getMinutes()
          .toString()
          .padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}`;
        break;
      }

      // 这一条是给「openid 换不出 QQ 号」这个死结留的活口：
      // 官方全线只有 openid，成员接口还在内邀，只有真实账号能拿到 QQ 号。
      case '4': {
        const members = await ctx.getGroupMemberList(msg.groupId);
        if (!members.length) {
          reply = '没拿到成员列表（可能是机器人不在这个群，或协议端没给权限）';
          break;
        }
        const owners = members.filter((m) => m.role === 'owner').length;
        const admins = members.filter((m) => m.role === 'admin').length;
        const preview = members
          .slice(0, 10)
          .map((m, i) => `${i + 1}. ${m.card || m.nickname}（${m.userId}）${m.role === 'member' ? '' : ` · ${m.role === 'owner' ? '群主' : '管理'}`}`)
          .join('\n');
        reply = [
          `群成员：共 ${members.length} 人`,
          `群主 ${owners} · 管理 ${admins} · 普通 ${members.length - owners - admins}`,
          '',
          preview,
          members.length > 10 ? `\n……还有 ${members.length - 10} 人` : '',
        ]
          .filter((s) => s !== '')
          .join('\n');
        break;
      }

      default:
        reply = `指令 ${text} 还没实现`;
    }

    const ack = await ctx.reply(msg, reply);
    if (!ack.ok) {
      ctx.logger.warn(`回复失败：${ack.error}`);
    }
    return true;
  }

  // ③ 不认识的，交回框架
  return false;
}

// ─────────────────────────── 设置中心（plugin_settings） ───────────────────────────

/** 给「设置中心」用的功能清单：本站只有一条入口指令。 */
export function plugin_settings() {
  return {
    summary: '框架的示例插件：收到菜单或数字就回一条内容，不是复读原文',
    groups: [
      {
        name: '示例指令',
        items: [{ label: '菜单', say: '菜单' }],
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
  { key: 'menuTitle', type: 'string', label: '菜单标题', default: '可用指令', reactive: true,
    description: '发「菜单」时那张卡片的标题' },
];
