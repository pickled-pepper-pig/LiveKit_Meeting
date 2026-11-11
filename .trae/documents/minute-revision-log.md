# 纪要修改留痕（修改记录）

## Context

纪要详情页的四个内容块——**会议背景、纪要正文、关键词、附件**——当前被修改后只有 `Meet_Minute` 行上最后一个 `UpdatedBy/UpdatedAt`（且附件删除连这也没有），没有任何「谁、何时、从什么改成什么」的历史。用户要求把每次修改记下来、可查阅。

现状核实（已读源码确认）：
- 四个字段的写入口高度收敛：背景/正文/关键词全走 gateway `PUT /minute/:code` → [sqlServerStore.js](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js) 的 `updateMinuteContent`（3869-3912）；AI 回写走 `finishMinuteGen`（3985-4031，CASE 条件更新，带人工稿保护）；附件走 `addAttachment`（5272-5307）/`deleteAttachment`（5344-5364）。
- 现有 `Meet_AuditLog` 的 Detail 仅 NVARCHAR(1024)，装不下 from→to，且已有注释先例（247-254 行）明确「内容不进审计表」→ 需**新表**。
- 建表模式：`buildDDL` 数组（85 行起）启动时幂等执行，无需 migration 目录。

## 方案

### 1. 新表 `Meet_MinuteRevision`（sqlServerStore.js buildDDL，Meet_MinuteQa 条目之后）

```sql
IF OBJECT_ID(N'dbo.${pfx}MinuteRevision', N'U') IS NULL
CREATE TABLE dbo.${pfx}MinuteRevision (
  Id BIGINT IDENTITY(1,1) CONSTRAINT PK_MinuteRevision PRIMARY KEY,
  MinuteId BIGINT NOT NULL CONSTRAINT FK_MRev_Minute REFERENCES dbo.Meet_Minute(Id),
  Field NVARCHAR(32) NOT NULL,     -- background|content|keywords|attachment
  [Action] NVARCHAR(16) NOT NULL,  -- update|add|remove
  OldValue NVARCHAR(MAX) NULL,
  NewValue NVARCHAR(MAX) NULL,
  Actor NVARCHAR(128) NULL,
  CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_MRev_Created DEFAULT SYSUTCDATETIME());
```
附 `IX_MRev_Minute_Created (MinuteId, CreatedAt DESC)`。**不做 365 天清理**（与会议内容同生命周期，别并进审计清理清单）。

### 2. 写侧（都在 sqlServerStore.js，原子取旧值不用先 SELECT）

- `updateMinuteContent`：现有 `OUTPUT inserted.Code, inserted.ContentRev`（3906 行）改为 `OUTPUT INTO @rev` 表变量（收 deleted/inserted 的 Background、Content、Keywords），**同一 batch** 内 `INSERT INTO MinuteRevision ... SELECT FROM @rev WHERE deleted.X <> inserted.X`，只记实际变化的字段。Actor 取 `e.updatedBy`（token-service 已恒传 actor.viewer）。超长 Old/NewValue 截 50000 字符加省略标记。
- `finishMinuteGen`：同样扩 OUTPUT INTO @rev（deleted/inserted 的 Content、Keywords），仅当 `applied`（人工稿保护未命中）且值有变化时各插一条，**Actor=N'AI 自动生成'**——AI 初稿因此成为历史的第一条，之后主持人改成什么一目了然。
- `addAttachment`：登记后同 batch 插 `attachment/add`，NewValue=文件名，Actor=Uploader。
- `deleteAttachment`：签名加 `by` 参数，插 `attachment/remove`，OldValue=文件名，Actor=by。
- 新增 `listMinuteRevisions(code)`：按 MinuteId 倒序，限 200 行。

### 3. 路由

- gateway `src/index.js`：`GET /minute/:code/revisions`（放 minuteMatch 附近，1547）；`DELETE /attachments/:id`（1808-1813）读 `?by=` 传给 store。
- token-service `src/index.js`：薄壳 `GET /api/platform/minutes/:code/revisions`，权限复用详情同款 `requireReadable`（6899）；DELETE 附件转发（6488）追加 `?by=actor.viewer`。**PUT 分支已有的 minute.update 审计保留不动**（审计答"动作是否发生"，Revision 答"内容从什么改成什么"）。

### 4. 前端

- `platform/api.js`：加 `getMinuteRevisions(code)`（getMinute 旁，181 行）。
- `MinuteDetailPage.jsx`：
  - `TABS`（61-67 行，已核实）尾加 `{ k: "revisions", n: "修改记录" }`；
  - `panes` 对象（2625 起）加 `revisions: <RevisionsTab code={m.code} />`；
  - 新组件 `RevisionsTab`（放 QaTab 附近）：拉取后按行渲染 `时间(fmtYMDHM) | 操作人 | 字段中文名 | 动作`；字段映射 background→会议背景、content→纪要正文、keywords→关键词、attachment→附件；三个内容字段的旧值/新值放 `<details>` 折叠（`white-space:pre-wrap`），附件行只显文件名；空态「尚无修改记录」。展示权限与正文同权（页面级 masked/denied 已挡）。

## 验证

1. 本机 `docker compose -f infra/app/docker-compose.yml up -d --build gateway plain-frontend`（plain-frontend 需重建烧新包，见项目规则第 2 条），确认建表成功。
2. 改背景/关键词/正文各一次 → 查 `Meet_MinuteRevision` 有旧新值、`?tab=revisions` 页签可见；值未变的保存**不**产生新行。
3. 上传/删除附件 → 各一条，Actor 正确。
4. 对 AI 稿重新生成 → content/keywords 各一条、Actor=AI 自动生成；对人工稿重新生成 → 不落行（人工稿保护）。
5. 只读授权者访问 `/revisions` 应 403；右下角版本号核对非旧包。

## 风险与边界

- 正文可达数 MB：Old/NewValue 入库截 50000 字符；列表限 200 行；前端折叠展示。
- 不改成「先 SELECT 后 UPDATE」（两语句有 TOCTOU），统一 OUTPUT INTO 表变量同 batch 完成。
- 并发编辑安全：OUTPUT 方案在行锁内原子取旧值，不引入新竞态（contentRev 前端预检机制不动）。
