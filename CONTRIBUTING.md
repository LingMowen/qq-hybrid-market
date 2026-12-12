# 投稿指南

想把插件放进这个市场，走 Pull Request。全流程大约十分钟，卡住的地方基本都是字段写错，本地跑一遍校验脚本就知道。

---

## 一、准备目录

在你的 fork 里新建两级目录，第一级必须是**你的 GitHub 用户名**（不是昵称、不是组织名）：

```
plugins/<你的GitHub用户名>/<插件名>/
```

插件名用小写字母、数字和连字符，2–40 位，不能以连字符开头或结尾。比如 `LingMowen/group-admin`。

> 为什么第一级写死用户名：这样两个人都写 `weather` 也不会撞，而且一眼能看出谁提交的。CI 会检查 PR 作者和这个目录名是否一致，防止有人往别人名下塞插件。

目录里至少要有三个文件：

| 文件 | 必须 | 作用 |
| --- | --- | --- |
| `plugin.json` | 是 | 框架读的元信息，`name` 必须等于目录名 |
| `index.mjs` | 是 | 入口，导出钩子函数 |
| `README.md` | 是 | 给别人看的：指令、配置、权限 |
| `market.json` | 建议 | 市场的补充信息：标签、最低框架版本 |
| `dry-run.mjs` | 建议 | 自己的离线测试脚本 |

不要放：`.env`、任何 `.pem/.key/.p12`、`node_modules`、构建产物。

---

## 二、写 plugin.json

```json
{
  "name": "group-admin",
  "displayName": "群聊管理",
  "version": "0.1.0",
  "description": "禁言、撤回、刷屏检测、关键词拦截、群发与统计。",
  "entry": "index.mjs",
  "author": "你的名字或组织",
  "defaults": {
    "禁言默认时长": 10
  }
}
```

- `name` **必须**等于目录名，否则 CI 直接失败
- `version` 必须是语义化版本（`0.1.0`，不是 `v0.1`）
- `description` 写一句话讲清它干什么，市场列表里显示的就是这一句
- `defaults` 是这个插件的默认配置，用户那边可以用「设置中心」覆盖

字段细节见 [schema/plugin.schema.json](../schema/plugin.schema.json)。

---

## 三、写 market.json（建议）

```json
{
  "tags": ["群管理", "禁言"],
  "minFramework": "0.2.0"
}
```

- `tags`：2–5 个，方便筛选。中文词优先
- `minFramework`：最低要求的框架版本。用了新版接口就如实写，否则别人装上去会报错
- `verified`：**不要自己写**。这是维护者审核后标记的，PR 里写了也会被改掉

---

## 四、本地先跑三条命令

```bash
node scripts/gen-index.mjs   # 把你的插件登记进 index.json
node scripts/validate.mjs    # 校验
node scripts/scan.mjs        # 扫危险写法
```

`gen-index.mjs` 会改写 `index.json`，**这个文件要一起提交**——CI 会检查它和 `plugins/` 目录是否一致，不一致说明你没重新生成。

`scan.mjs` 出现警告不是失败，但每一条都要在 PR 描述里解释一句。

---

## 五、提 PR

1. 从 `master` 拉一个新分支，别直接在 `master` 上改
2. 只动两处：**你自己的插件目录** + `index.json`
3. 不要动别人的插件、不要动 `scripts/`、`schema/`、`.github/`——这些是市场基础设施，改了会让所有 PR 冲突
4. 按模板把 PR 描述填完

PR 模板里必须回答的几个问题：

- 插件做什么、怎么用（指令列表）
- 你在什么环境下测过
- 用了哪些需要说明的能力（执行命令 / 访问网络 / 删文件 / 读环境变量）
- 有没有依赖外部服务，挂了会影响什么

**PR 描述写不清或者与实际代码不符，会被直接关掉**，不解释。

---

## 六、CI 会检查什么

每个 PR 自动跑，全绿才进人工审核：

| 检查 | 说明 |
| --- | --- |
| JSON 合法 | `index.json`、`plugin.json`、`market.json` |
| 索引与目录一致 | 漏登记、多登记、代码改了没重新生成，都会报 |
| 字段合法 | id / author 命名、语义化版本、path 与 author 对应 |
| **有序** | `index.plugins` 必须按 id 升序，方便看 diff |
| 必填文件 | `plugin.json`、入口文件、`README.md` |
| 指纹一致 | 索引里的 `sha256` 要等于当前目录内容 |
| 危险写法 | `eval`、远程加载执行、读凭据文件 = 直接失败 |

---

## 七、人工审核看什么

1. **代码能不能读**：混淆、超长单行、base64 载荷 → 退回
2. **拿数据干什么**：读了什么、发到哪去
3. **权限申请得对不对**：一个报时插件要管理员权限就不合理
4. **失败时怎么办**：网络挂了、权限不够，是不是静默失败
5. **README 和代码是否一致**：写的指令和实际能用的对不对得上

完整清单见 [docs/review-guide.md](../docs/review-guide.md)。

---

## 八、更新已收录的插件

同一个流程：改你目录里的代码 → 改 `plugin.json` 的 `version` → 跑 `gen-index.mjs` → 提 PR。

**版本号要动**：同一版本号换内容，别人装过的不会更新，还会因为 fingerprint 变化被 CI 拦下来。

---

## 九、被拒的常见原因

- `plugin.json` 的 `name` 和目录名不一致
- 用了 `v1.0` 这种版本号
- 没有 `README.md`，或者只有一句「一个插件」
- 索引没重新生成，CI 报「代码已改动但索引没更新」
- 插件目录名不是你自己的 GitHub 用户名
- 代码里有 `eval`，或者把 token 拼进 URL 发到第三方
- 一个 PR 里塞了三个不相关的插件（拆开提，好审也好回滚）
