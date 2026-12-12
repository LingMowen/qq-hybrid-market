# 插件目录结构与钩子

## 目录

```
plugins/<作者>/<插件名>/
├── plugin.json    元信息（框架读）
├── market.json    市场补充信息（可选）
├── index.mjs      入口，导出钩子
├── README.md      给人看
├── dry-run.mjs    自己的离线测试（可选但强烈建议）
└── ...            其余文件随便放，都是你的
```

插件是普通的 ES 模块，**零依赖**：不要 `node_modules`，不要 `import` 任何没装的东西——市场装到别人机器上时不会跑 `npm install`。

---

## plugin.json

最小可用：

```json
{
  "name": "my-plugin",
  "version": "0.1.0",
  "description": "一句话说明它干什么。"
}
```

`name` 必须等于目录名。完整字段见 [schema/plugin.schema.json](../schema/plugin.schema.json)。

---

## 钩子

入口文件按需导出下面这些函数，导出几个都行：

| 钩子 | 签名 | 什么时候被调 |
| --- | --- | --- |
| `plugin_init` | `(ctx) => void \| Promise<void>` | 插件加载时，一次 |
| `plugin_cleanup` | `(ctx) => void \| Promise<void>` | 卸载/热重载前，一次 |
| `plugin_onmessage` | `(ctx, msg) => boolean \| void` | 每条消息 |
| `plugin_onnotice` | `(ctx, notice) => boolean \| void` | 通知：进出群、禁言、撤回等 |
| `plugin_onrequest` | `(ctx, req) => boolean \| void` | 申请：加群、邀请、加好友 |
| `plugin_oninteraction` | `(ctx, interaction) => boolean \| void` | 用户点按钮 / 用快捷菜单 |
| `plugin_onevent` | `(ctx, {type, data}) => void` | 其他事件 |
| `plugin_settings` | `(ctx, groupId?) => PluginSettings` | 设置中心要渲染这个插件的面板时 |
| `plugin_config_schema` | — （导出一个数组） | 设置中心读配置项说明时 |

### 返回值决定要不要「短路」

`plugin_onmessage` / `plugin_onrequest` / `plugin_oninteraction` / `plugin_onnotice` 返回 `true` 表示**这条我处理了**，框架不再交给后面的插件。

这条规则不是形式主义：`auto-approve` 和 `admin-review` 都会碰入群申请，如果不短路，「自动同意」放行之后「自动审核」还会再处理一次，第二次必然因为 flag 已失效而报错。

### 互动事件不要自己回执

官方只给 3 秒回执窗口，而框架在把事件交给你**之前**就回执完了。插件里再回执一次会报错，也没意义。

群聊场景里拿不到 QQ 号，只有 `groupMemberOpenid`；要定位到具体的人用 `await ctx.resolveUser(openid)`。

---

## 数据放哪

插件目录会被热重载整个重新加载，**不要往自己目录里写运行时数据**。统一写到框架的 `data/` 下：

```js
const STATE = '../../data/my-plugin-state.json';
```

这是框架约定，扫描器对 `../../data/` 开头的路径不报警；越出 `data/` 的上层路径才需要解释。

---

## 配置项怎么声明

两件事分开：

1. **默认值** 写在 `plugin.json` 的 `defaults` 里——框架加载时用它补全缺失配置
2. **面向用户的说明** 用 `plugin_config_schema` 导出——设置中心据此渲染中文标签、开关和说明

```js
export const plugin_config_schema = [
  { key: '禁言默认时长', type: 'number', label: '禁言默认时长（分钟）', min: 1, max: 43200 },
  { key: '开启刷屏检测', type: 'boolean', label: '刷屏检测' },
];
```

不声明 schema 也能跑，只是设置中心里会显示成原始的英文键名——对使用者很不友好，所以建议都写。

---

## 一个最小的插件

```js
// index.mjs
export function plugin_init(ctx) {
  ctx.logger.info('hello 已加载');
}

export async function plugin_onmessage(ctx, msg) {
  if (msg.text?.trim() !== 'hello') return false;
  await ctx.reply(msg, '你好');
  return true;
}
```

---

## 自测

`dry-run.mjs` 不连真群，自己造一个假的 `ctx` 把钩子跑一遍：

```js
const calls = [];
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  config: { /* 你的默认配置 */ },
  reply: async (_m, text) => calls.push({ kind: 'reply', text }),
};
await plugin_onmessage(ctx, { groupId: '1', userId: '2', text: 'hello' });
if (calls[0]?.text !== '你好') throw new Error('回复不对');
```

本仓库里七个插件都带 `dry-run.mjs`，可以照抄结构。
