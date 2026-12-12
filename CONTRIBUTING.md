# 投稿

**投稿只需要改 `index.json` 的一个数组元素。** 不要把插件代码贴进本仓库，不要提 zip，不要新开 `plugins/` 目录——这个仓库不托管代码。

## 一、先把你的插件放在自己的仓库里

要求见 [docs/plugin-structure.md](docs/plugin-structure.md)，最低限度是：

```
（你的仓库）
└── plugins/word-filter/       ← 这个目录就是 path 要填的东西
    ├── plugin.json            ← 必填 name / version / description
    ├── index.mjs              ← 入口
    └── README.md
```

`plugin.json` 里的 `name` 必须与目录名一致，比如目录叫 `word-filter`，`name` 就得是 `word-filter`。

**打好 tag。** 建议每次发版打一个 `v0.1.0` 这样的 tag，然后把它填进 `ref`。这样以后你继续在主分支上改代码，老索引指向的内容不会跟着变。

## 二、加一条索引

Fork 本仓库，在 `index.json` 的 `plugins` 数组里加一条：

```json
{
  "id": "word-filter",
  "title": "违禁词过滤",
  "author": "你的名字",
  "version": "0.1.0",
  "summary": "一句话说清它干什么",
  "repo": "https://github.com/你/你的仓库",
  "ref": "v0.1.0",
  "path": "plugins/word-filter",
  "entry": "index.mjs",
  "tags": ["群管理"],
  "minFramework": "0.1.0"
}
```

必填：`id` `title` `author` `version` `summary` `repo`。其余可选，字段含义见 [docs/index-format.md](docs/index-format.md)。

## 三、本地跑一遍

```bash
npm test
```

它会检查：字段齐不齐、`id` 格式、`version` 是不是语义化版本、`id` 有没有撞、`repo` 有没有指向市场自己、条目有没有按 `id` 排序。排序不用手动调整，跑 `npm run index` 会自动排好并刷新 `updated`。

## 四、提 PR

标题写 `收录：<插件名>`。PR 模板里要勾三项确认：代码在你的仓库里、`ref` 指向已存在的 tag、你同意别人按 MIT 或你声明的许可证使用。

## 什么会被拒

| 情况 | 原因 |
|---|---|
| `repo` 指向本市场仓库 | 市场不托管代码，装下来只有清单 |
| 条目带了 `plugins/` 下的文件 | 同上 |
| `version` 与作者仓库 `plugin.json` 不一致 | 客户端会拒绝安装，索引等于假的 |
| `ref` 是个不存在的分支或 tag | 装的时候 404 |
| `path` 用绝对路径或含 `..` | 会指到仓库外面去 |
| 一个 PR 塞十几个插件 | 拆开提，一个插件一个 PR，方便逐个看 |
| 插件里没有 `plugin.json` | 框架读不到元信息 |

## 更新版本

改自己仓库的代码 → 打新 tag → 回来把 `index.json` 里那条的 `version` 与 `ref` 一起改掉 → 提 PR。

`ref` 填的是分支（比如 `main`）的话，改完代码不用动索引，但也没人知道你发了新版——所以还是建议用 tag。

## 下架

自己提 PR 删掉那条，或者开 issue 说明。作者本人要求下架的，维护者直接执行，不问原因。

## 审阅与 verified

维护者会看代码，通过后把 `verified` 改成 `true`。看什么见 [docs/review-guide.md](docs/review-guide.md)。

`verified` 只代表「有人看过」，不是安全保证。
