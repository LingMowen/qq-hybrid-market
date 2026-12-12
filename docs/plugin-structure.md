# 插件目录结构（在作者自己的仓库里）

市场不存代码，所以这份规范是给**作者仓库**用的。

```
plugins/word-filter/
├── plugin.json      元信息（框架读它）
├── index.mjs        入口（导出钩子函数）
├── README.md        说明（给人看）
└── dry-run.mjs      可选：离线自测脚本
```

## plugin.json

```json
{
  "name": "word-filter",
  "displayName": "违禁词过滤",
  "version": "0.1.0",
  "description": "群消息命中违禁词就按档位警告、撤回、禁言或踢出",
  "entry": "index.mjs",
  "author": "LingMowen",
  "defaults": {
    "警告词": "",
    "禁止动作": "撤回+警告"
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 是 | 插件 id，必须等于目录名，必须与索引条目的 `id` 一致 |
| `version` | 是 | 语义化版本，**改代码就要动它**，否则已安装的用户不会更新 |
| `description` | 是 | 一句话说明，≤500 |
| `displayName` | 否 | 中文名；旧的 `plugin` 字段作用相同，两者都写时 `displayName` 优先 |
| `entry` | 否 | 入口文件，默认 `index.mjs` |
| `author` | 否 | 作者署名，纯展示 |
| `defaults` | 否 | 默认配置。键名建议用中文，设置中心里直接拿来当按钮文字 |

Schema 见 [../schema/plugin.schema.json](../schema/plugin.schema.json)。

## 入口文件

用 ESM（`.mjs` 或 `type: module`），导出框架约定的钩子：

```js
export async function plugin_init(ctx) { /* 启动一次 */ }
export async function plugin_onmessage(ctx, msg) { /* 每条消息 */ }
export async function plugin_oninteraction(ctx, ev) { /* 按钮点击 */ }
export async function plugin_settings(ctx, groupId) { /* 群内设置面板 */ }
export async function plugin_config_schema() { /* 设置项中文名与类型 */ }
export async function plugin_cleanup(ctx) { /* 卸载时 */ }
```

不需要哪个就不导出哪个。

## 三条硬要求

1. **不要在这里放 `node_modules`。** 框架不给插件装依赖，需要依赖就自己内联，或者改用市场里别的插件。
2. **不要读插件目录以外的文件。** 那是用户的机器，不是你的沙箱。
3. **写清楚它要什么权限。** 要撤消息、禁言、踢人，就在 README 里写明，别让用户在群里才发现。
