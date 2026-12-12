# qq-hybrid 插件市场

**这里只有一份清单，没有插件代码。**

每条记录用 `repo` / `ref` / `path` 指向插件**在作者自己仓库里**的位置。客户端读清单，然后去那个仓库把插件取下来。市场不复制、不镜像、不打包任何人的代码。

这样一来：

- 作者改代码、发新版，在自己仓库里完成，市场只在需要时改一行版本号
- 市场仓库不会因为收录上百个插件而膨胀成几十 MB
- 谁写的代码就在谁的仓库里，责任清楚，不会变成「市场替别人的代码背书」

## 清单长什么样

```json
{
  "format": "qqh-market-v2",
  "store": "qq-hybrid 插件市场",
  "plugins": [
    {
      "id": "word-filter",
      "title": "违禁词过滤",
      "author": "LingMowen",
      "version": "0.1.0",
      "summary": "群消息命中违禁词就按档位警告、撤回、禁言或踢出",
      "repo": "https://github.com/example/qq-hybrid-plugins",
      "ref": "v0.1.0",
      "path": "plugins/word-filter",
      "entry": "index.mjs",
      "tags": ["群管理", "违禁词"],
      "minFramework": "0.1.0",
      "verified": true
    }
  ]
}
```

字段逐个解释见 [docs/index-format.md](docs/index-format.md)。

## 客户端怎么装

1. 读 `index.json`，拿到条目的 `repo` / `ref` / `path`
2. 按 `ref` 取那份代码（分支、tag 或提交 SHA；不写就是默认分支）
3. 从 `path` 那个子目录里读 `plugin.json`，确认 `name` 等于条目的 `id`、`version` 等于条目的 `version`
4. 复制到框架的 `plugins/` 下

**推荐作者用版本 tag 当 `ref`。** 填分支的话，作者今天推一版新代码，昨天装的人明天重装就换内容了；填 tag，索引指向的那份代码永远不变。

## 投稿

**只提 PR，PR 只改 `index.json`。** 不接收代码、不接收 zip。步骤见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 本地校验

```bash
npm test        # 校验字段、唯一性、排序，以及 repo 有没有指向市场自己
npm run index   # 自动按 id 排序并刷新 updated 日期
```

## 目录

```
index.json              唯一的清单
schema/market.schema.json  清单的 JSON Schema
schema/plugin.schema.json  作者仓库里 plugin.json 的 Schema
docs/                   格式说明、插件结构、审阅清单
scripts/                校验脚本（只有校验，没有打包）
policy.json             准入限制（文件大小、标签数等）
```

## 这是不是「安全认证」

不是。`verified: true` 只表示**有人看过那份代码**，不表示它安全、不表示作者可信、更不表示出问题有人负责。插件是能在你机器上以你的权限执行的代码——装之前自己看一眼源码。
