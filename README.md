# qq-hybrid 插件市场

给 [qq-hybrid](../qq-hybrid) 用的插件索引仓库：一个仓库放多个插件，按作者分目录，索引由脚本生成、由 CI 校验。

目前这里的七个插件都来自同一作者。别人投稿走 Pull Request，见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

---

## 仓库怎么摆

```
qq-hybrid-market/
├── index.json                  插件索引（脚本生成，别手改）
├── policy.json                 准入规则（字段上限、检查开关）
├── plugins/
│   └── <作者>/<插件名>/        插件本体：plugin.json + index.mjs + README.md
├── schema/                     plugin.json 与 market.json 的 JSON Schema
├── scripts/
│   ├── gen-index.mjs           扫目录生成 index.json
│   ├── validate.mjs            校验索引与目录是否自洽
│   ├── scan.mjs                危险写法扫描
│   └── pack.mjs                打 zip 并算指纹
├── docs/
│   ├── index-format.md         index.json 每个字段的含义
│   ├── plugin-structure.md     插件目录里该有什么
│   └── review-guide.md         维护者审核清单
└── .github/                    CI、PR 模板、Issue 投稿表单
```

**为什么按 `<作者>/<插件名>` 分两级**：两个人各写一个叫 `weather` 的插件不会撞名，谁写的一眼能看出来，也不用给 id 加前缀。

---

## 现有的插件

| 插件 | 说明 | 标签 |
| --- | --- | --- |
| [admin-review](./plugins/LingMowen/admin-review/) | 入群申请逐条审核，带黑白名单与全文索引 | 入群审核 |
| [auto-approve](./plugins/LingMowen/auto-approve/) | 自动同意入群 / 邀请 / 好友，带屏蔽词与欢迎语 | 入群审核 |
| [demo-commands](./plugins/LingMowen/demo-commands/) | 写插件的最小示例 | 示例 |
| [group-admin](./plugins/LingMowen/group-admin/) | 禁言、撤回、刷屏检测、关键词、群发、统计 | 群管理 |
| [self-check](./plugins/LingMowen/self-check/) | 逐项自检协议端能力是否可用 | 诊断 |
| [settings-center](./plugins/LingMowen/settings-center/) | 把「能改什么」做成按钮面板 | 设置 |
| [version-monitor](./plugins/LingMowen/version-monitor/) | 订阅 GitHub Release 并推送更新卡片 | 版本监控 |

索引里的 `sha256` 是插件目录内容的指纹（按路径排序后逐文件喂进 SHA-256），不是 zip 的 hash——zip 带时间戳，同一份代码打两次值都不一样，那样没法判断「代码有没有被改」。

---

## 本地怎么用

```bash
# 生成本地插件索引（改完插件目录后执行）
node scripts/gen-index.mjs

# 校验：索引与目录是否对得上、字段是否合法、是否有序
node scripts/validate.mjs

# 扫危险写法（eval、远程加载执行、读凭据文件……）
node scripts/scan.mjs

# 打一个 zip（给不通过 git 安装的场景）
node scripts/pack.mjs plugins/LingMowen/group-admin
```

三个都没有第三方依赖，Node 18+ 直接跑。

---

## 投稿

见 [CONTRIBUTING.md](./CONTRIBUTING.md)。一句话版：fork → 在 `plugins/<你的 GitHub 用户名>/<插件名>/` 放你的插件 → 本地跑上面三条命令 → 提 PR → CI 过了等人工看代码。

---

## 收录标准（摘要）

- 插件必须能在这套框架里跑起来，作者自己测过
- 有 `README.md`，写清指令、配置项和需要的权限
- 不打包不该有的东西：密钥、`.env`、`node_modules`
- 没有 `eval` / `new Function` / 从网络加载并执行代码 / 读取用户凭据文件
- 用了 `child_process`、访问外部网络、递归删文件的，要在 PR 里说明用途

完整清单在 [docs/review-guide.md](./docs/review-guide.md)。

---

## 免责

插件是**能在你机器上执行的代码**。收录代表维护者看过源码、认为没有明显恶意行为，不代表它没有 bug，也不代表它适合你的场景。

装第三方插件前请自己看一眼它做了什么；运行中出了问题，后果由使用者承担。
