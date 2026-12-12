# 清单格式（qqh-market-v2）

`index.json` 顶层：

| 字段 | 必填 | 说明 |
|---|---|---|
| `format` | 是 | 固定 `qqh-market-v2`。v1 是「代码托管在市场仓库」的旧格式，已废弃 |
| `store` | 是 | 市场名，展示用，≤60 字 |
| `notice` | 否 | 给用户的提醒，≤600 字，客户端原样显示 |
| `updated` | 否 | `YYYY-MM-DD`，由 `npm run index` 自动写 |
| `plugins` | 是 | 条目数组，按 `id` 升序 |

## 条目字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 插件标识，`^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$`，全库唯一，必须等于插件目录名与 `plugin.json` 的 `name` |
| `title` | 是 | 中文名，≤40 |
| `author` | 是 | 作者署名或 GitHub 用户名，≤60 |
| `version` | 是 | 语义化版本，必须与作者仓库 `plugin.json` 一致 |
| `summary` | 是 | 一句话，≤120，列表里显示 |
| `description` | 否 | 详细说明，≤500，详情页显示 |
| `tags` | 否 | 分类标签，≤6 个，每个 ≤12 字 |
| `minFramework` | 否 | 最低框架版本 `x.y.z`，框架低于它时跳过并提示升级 |
| `repo` | 是 | 插件所在仓库地址，`https://` 或 `git@` 开头，**不能指向市场仓库** |
| `ref` | 否 | 分支 / tag / 提交 SHA，只允许 `A-Za-z0-9._/-`。省略 = 仓库默认分支 |
| `path` | 否 | 插件目录在仓库里的相对路径，如 `plugins/word-filter`。省略 = 仓库根目录就是插件目录 |
| `entry` | 否 | 入口文件名，只能是单段文件名，默认 `index.mjs` |
| `license` | 否 | 许可证标识，如 `MIT`，≤30 |
| `homepage` | 否 | 主页或文档地址，`https://` 开头 |
| `verified` | 否 | 维护者审阅后置 `true`，默认 `false` |

未知字段一律报错。这不是洁癖——字段写错了不报错，就意味着它在客户端被静默忽略，作者却以为生效了。

## 为什么推荐 `ref` 用 tag

同一个插件，两种写法：

```json
{ "repo": "https://github.com/me/plugins", "ref": "main",  "path": "plugins/word-filter" }
{ "repo": "https://github.com/me/plugins", "ref": "v0.1.0", "path": "plugins/word-filter" }
```

第一种，作者明天往 `main` 推一版有 bug 的代码，所有用户下次安装就会拿到那版，而索引里的 `version` 还写着 `0.1.0`——错位了也没人发现。

第二种，索引指向的那份代码永久不变。要发新版就换 `ref` 和 `version`，一次改动对应一次审阅。

## path 与 entry 的边界

- `path` 只能是仓库内的相对路径，不能以 `/` 开头，不能含 `..`
- `entry` 只能是文件名，不能带目录
- 两者的组合决定最终读取的文件：`<repo>/<path>/<entry>`

这些限制不是为了防谁，是为了避免「装错文件」这种很难查的问题——路径越界在 Windows 上表现是找不到文件，在别的系统上可能真的读到仓库外面的东西。
