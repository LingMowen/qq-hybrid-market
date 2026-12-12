# index.json 字段说明

`index.json` 是市场对外的唯一入口：客户端只需要读这一个文件，就知道有哪些插件、在哪、装哪个版本。

**它是生成的，不要手改。** 改完 `plugins/` 目录执行：

```bash
node scripts/gen-index.mjs
```

CI 会用 `--check` 比对，手改过或忘了重新生成都会挂。

---

## 顶层

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `format` | string | 固定 `qqh-market-v1`。格式变时改这里，客户端据此判断能不能读 |
| `store` | string | 市场名，展示用 |
| `notice` | string | 免责声明，客户端可以原样展示给用户 |
| `plugins` | array | 插件条目，**按 `id` 升序** |

---

## 每个插件条目

| 字段 | 来源 | 说明 |
| --- | --- | --- |
| `id` | `plugin.json` 的 `name` | 全局唯一。两个作者同 id 会被 `gen-index` 直接拒绝 |
| `title` | `displayName` → `plugin` → `name` | 给人看的中文名 |
| `author` | 目录第一级 | 也就是投稿者的 GitHub 用户名 |
| `path` | 目录 | `plugins/<author>/<id>`，安装时按这个取文件 |
| `version` | `plugin.json` | 语义化版本。客户端据此判断「有没有新版本」 |
| `entry` | `plugin.json`（默认 `index.mjs`） | 入口文件 |
| `summary` | `market.json` 或描述第一句 | 列表里显示的一行 |
| `description` | `plugin.json` | 完整描述 |
| `tags` | `market.json` | 分类，中文优先 |
| `minFramework` | `market.json`（默认 `0.1.0`） | 低于这个版本的框架不该装它 |
| `verified` | `market.json` | 维护者审核标记，**只有维护者能改** |
| `files` | 计算 | 文件数，用于展示体积感与执行体积上限校验 |
| `bytes` | 计算 | 总字节 |
| `sha256` | 计算 | 目录内容指纹，见下 |

---

## `sha256` 到底是什么

它是**插件目录的内容指纹**：把所有文件按路径排序，逐个把「路径 + 长度 + 内容」喂进 SHA-256。

不是 zip 的 hash。原因很实际：zip 头里有时间戳，同一份代码在两台机器上打两次，hash 都不一样，那样它就没法回答「代码有没有被改过」。

这个值的用途：

1. **检测内容变化**：索引说 sha 是 A，本地算出来是 B，说明有人改了代码却没重新生成索引 → CI 失败
2. **安装后校验**：客户端装完可以重算一遍，确认拿到的内容和市场里描述的一致
3. **判断「同版本号是否被偷换」**：版本号一样但 sha 变了，是明确要拦的情况

---

## 为什么要排序

`plugins` 按 `id` 升序，是硬性要求（CI 会查）。

理由很朴素：有序的 JSON 提 PR 时 diff 只显示真正改动的那一条；无序的话，谁在末尾追加一条都能让后面所有人的位置都变，review 时根本看不出改了什么。

---

## 客户端怎么用（约定，尚未实现）

```
1. 拉 index.json
2. 过滤 minFramework <= 当前框架版本
3. 用户选中某个插件 → 拉 plugins/<author>/<id>/ 下的文件（或 dist/ 里的 zip）
4. 装到本地 plugins/<id>/
5. 重算 sha256 与索引比对，不一致就拒绝启用
```

第 5 步是这套格式里唯一真正重要的地方：**没有校验的安装等于 `curl | sh`**。
