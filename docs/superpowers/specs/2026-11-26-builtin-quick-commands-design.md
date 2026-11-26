# QuickShell — 内置快捷命令设计

- 日期：2026-11-26
- 状态：已交付（2026-11-26）
- 关联：`docs/superpowers/specs/2026-11-26-quick-commands-design.md`

## 1. 目标

在现有快捷命令浮层中加入一组开箱即用的内置命令，同时保留用户自己的命令：

- 顶部浮层分为“内置 / 我的”两个页签。
- 内置命令由应用提供、只读，不能编辑或删除。
- 内置命令可以复制成用户命令，副本进入“我的”，之后可自由编辑。
- 两个页签都按分类展示，使用分类 chips 筛选。
- 内置命令随应用版本更新；用户副本不受影响。

## 2. 非目标

- 编辑、删除、隐藏或停用内置命令。
- 后端内置表、分组管理实体、导入导出、云同步。
- 内置命令的使用频率排序、收藏、手动排序。
- 占位符自动替换或变量输入框。

## 3. 已确认的决定

- 共存方式：“内置 / 我的”两个页签，各自带分类 chips。
- 分组模型：沿用分类文本 + chips；不新增分组表。
- 复制交互：打开“新建快捷命令”弹框并预填，用户确认后保存到“我的”。
- 带 `<...>` 占位符的内置命令禁用“执行”，提示先填入并替换占位符。

## 4. 实现方式

**选择 A：前端静态目录。**

- 新建 `src/snippets/builtin-snippets.ts`，导出只读的 `BUILTIN_SNIPPETS`。
- 内置命令不写入 SQLite，不参与 `last_used_at` 排序；列表按目录声明顺序展示。
- 复制调用现有 `SnippetStore.create`，生成普通用户片段。
- 不修改数据库 schema。

**未选 B：后端种子化内置命令。** 需要迁移、启动时 upsert、版本更新和只读约束，
而当前内置命令既不需要持久化，也不需要按使用时间排序，收益不足。

## 5. 内置命令目录（首批 13 条）

按分类声明顺序展示：

**Docker**

1. Docker 日志：`docker logs -t -f --tail 10 <容器名>`（需替换占位符）
2. 容器状态：`docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"`
3. Compose 日志：`docker compose logs -t -f --tail 100`
4. 资源占用：`docker stats --no-stream`

**日志**

5. 跟踪文件：`tail -f -n 100 <文件路径>`（需替换占位符）
6. systemd 服务：`journalctl -u <服务名> -f -n 100`（需替换占位符）
7. 搜索关键字：`grep -n --color=auto "<关键字>" <文件路径>`（需替换占位符）

**系统**

8. 磁盘占用：`df -h`
9. 目录大小：`du -sh * | sort -h`
10. 内存：`free -h`
11. CPU 进程：`ps aux --sort=-%cpu | head -15`

**网络**

12. 监听端口：`ss -tulnp`
13. 连通性：`ping -c 4 <主机>`（需替换占位符）

## 6. 数据与类型

```ts
export interface BuiltinSnippet {
  id: string;            // 稳定 id，例如 builtin-docker-logs
  name: string;
  command: string;       // 单行
  category: string;      // Docker / 日志 / 系统 / 网络
  description: string;
  requiresInput: boolean; // 命令含 <...>，必须替换后才能执行
}
```

约束：

- id 唯一且稳定；名称、命令、分类非空；命令单行。
- `requiresInput === command.includes("<")`，由目录测试保证。
- 分类顺序按数组首次出现顺序，不按字母排序。

## 7. 浮层交互

### 7.1 页签

- 头部标题下方增加分段页签：`内置` / `我的`，默认 `内置`。
- 页签使用 `role="tablist"` / `role="tab"` / `aria-selected`，支持左右方向键切换。
- 每个页签独立记住搜索词和分类筛选；切换回来不丢状态。
- 头部数量显示当前页签的条目数。
- 复制保存成功后自动切到“我的”，并清空“我的”的搜索和分类，确保副本可见。

### 7.2 内置页签

- 分类 chips：`全部` + 内置分类（Docker / 日志 / 系统 / 网络）。
- 卡片标题旁显示“内置”徽标。
- 操作：`填入`、`执行`、`复制`；没有编辑/删除。
- `requiresInput` 的卡片禁用“执行”，title 提示“先填入并替换占位符后再执行”。
- 空状态（搜索无结果）：`没有匹配的内置命令`。

### 7.3 我的页签

- 保持现状：分类 chips、搜索、`填入 / 执行 / 编辑 / 删除`。
- 空状态：`还没有自己的快捷命令`，副文案提示可从“内置”复制或点右上角 + 新建。
- 搜索无结果：`没有匹配的快捷命令`。

### 7.4 复制

- 点击内置卡片的“复制”打开新建弹框：
  - 标题：`复制为我的快捷命令`
  - 名称：`${name}（副本）`
  - 分类、命令、说明：原样预填
- 保存调用 `SnippetStore.create`；失败时弹框保持打开并显示错误。
- 取消不产生任何数据。
- 复制动作只在内置页签提供；副本进入“我的”后通过编辑维护，不提供再次复制。

### 7.5 插入与执行

- 内置和用户命令共用现有发送逻辑：卡片点击只填入，播放按钮才回车执行。
- 内置命令不调用 `mark_snippet_used`（它们不在数据库里），避免无意义的 IPC 失败。
- 用户命令保持最佳努力记录最后使用时间。

## 8. 视觉

- 页签使用现有 segmented/chip 风格，不新增颜色语义。
- “内置”徽标为小号描边标签，位于名称右侧、分类标签左侧。
- 内置卡片操作区与用户卡片一致：图标按钮、hover/focus 显示。
- 浮层宽度、位置和 z-index 不变。

## 9. 代码边界

- Create：`src/snippets/builtin-snippets.ts`、`src/snippets/builtin-snippets.test.ts`。
- Modify：`src/snippets/snippet-popover.ts`、`src/snippets/snippet-popover.test.ts`、
  `src/snippets/send-snippet.ts`、`send-snippet.test.ts`（区分来源）、
  `src/main.ts`（仅来源判断）、`src/styles/views/snippets.css`、`docs/ROADMAP.md`。
- 不改：数据库 schema、Tauri 命令、`SnippetStore` 的持久化行为。

## 10. 测试

- 目录测试：id 唯一、字段非空、命令单行、分类有序、`requiresInput` 与 `<` 一致。
- 浮层测试：
  - 默认“内置”页；页签切换、数量、每页签独立的搜索/分类状态。
  - 内置卡片有“内置”徽标，无编辑/删除，有复制。
  - `requiresInput` 的执行按钮禁用；普通内置命令可执行。
  - 复制弹框预填正确；保存后进入“我的”并显示副本；取消不创建。
  - 用户页签原有插入/执行/编辑/删除行为不回归。
  - 内置命令插入/执行不触发 `markUsed`；用户命令仍触发。
  - 图标 id 均可解析到 sprite。
- 全量门禁：前端测试、`tsc`、样式检查、生产构建、Rust fmt/clippy/test。

## 11. 验收

- 打开浮层默认看到 13 条内置命令，按 4 个分类筛选。
- 内置命令不能编辑/删除；复制后副本可在“我的”中编辑、删除、执行。
- 占位符命令不会因误点执行而报错。
- 重启应用后内置列表仍随版本提供，用户副本持久化不变。
- 不出现数据库迁移或既有用户数据变化。
