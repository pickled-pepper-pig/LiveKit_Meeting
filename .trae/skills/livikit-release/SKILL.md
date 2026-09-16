---
name: "livikit-release"
description: "确定并推进思澜智能会议(livikit_meeting)的版本号并发版。当用户要求发布/部署/上线到服务器、更新版本号、打 tag, 或说「发到服务器」「发布」「发版」时必须先读本 skill, 据提交历史定出正确的 semver 再执行。"
---

# livikit 发版流程

本项目的版本号**必须有依据、可追溯**，不允许随手取。每次发版都按下面的规则从提交历史
推导出下一个版本号，写进唯一来源文件，打 tag，再部署。

## 版本号的唯一来源

`frontend/version.json` 的 `version` 字段 —— **只此一处**，不要在别处再写版本号：

```json
{ "version": "2.2.0" }
```

- 前端页面右下角常显的 `v2.2.0` 就是它（[App.jsx](../../../frontend/src/App.jsx) 里
  `import { version as APP_VERSION } from "../version.json"`，vite 构建期内联）。
- `version.json` 的 `version` 与 git tag `v<version>` 必须一致。

> **为什么不用 `frontend/package.json` 的 version**：`infra/app/Dockerfile.app` 在
> **装依赖之前**就 `COPY frontend/package.json`，改它会让 `npm ci` 那层缓存失效 ——
> 于是**每次发版都要重新联网拉全部依赖**，而服务器容器内访问 npm registry 常超时
> （实测两次 `exit code: 146 / ETIMEDOUT`，发版直接失败）。
> `version.json` 落在 `COPY frontend/`（在 `npm ci` 之后）里，改它不触发重装依赖。

> 为什么不用 commit hash：hash 无法表达"这次改动有多大"，也不便对外沟通。
> 为什么不用后端各服务的 package.json：那四个恒为 `0.1.0`，不随发布变动，不参与发版。

## 版本号规则：Semantic Versioning + Conventional Commits

格式 `MAJOR.MINOR.PATCH`。**从上一个 tag 到 HEAD 之间的提交**决定升哪一位：

| 提交情况 | 升位 | 例 |
|---|---|---|
| 有破坏性变更（`BREAKING CHANGE:` 页脚，或类型后加 `!` 如 `feat!:`) | MAJOR | 2.2.0 → 3.0.0 |
| 无破坏性变更，但含至少一个 `feat` | MINOR | 2.2.0 → 2.3.0 |
| 只有 `fix` / `perf` / `refactor` / `docs` / `chore` / `test` 等 | PATCH | 2.2.0 → 2.2.1 |

升位后**低位归零**（MINOR 升位则 PATCH=0；MAJOR 升位则 MINOR=PATCH=0）。

## 当前基线

- 基线版本：**2.2.0**（首次引入版本号时定的，见下"为什么是 2.2.0"）
- 对应 tag：`v2.2.0`

### 为什么基线是 2.2.0（历史依据，勿擅自改动）

引入版本号时，仓库**没有任何 tag，提交信息里也没有版本号**，`package.json` 统一是 `0.1.0`
（从未对外发布过，不能作为基线）。故按项目实际演进定基线：

- 2026-09-02 首个提交自述「企业智能会议系统 POC 初始版本（Phase 0 + Phase 1-A~1-E 已验证
  链路）」—— 这是 **1.0.0**：核心链路跑通、具备可用形态。
- 此后 Phase 1 收尾（稳定性与自愈）等实质演进 —— 累积为 **1.x**。
- 上线生产（`dify.silan.com:18443`）跑真实会议，会议+转写+问答+纪要+录制全部闭环、
  并加入 ASR 说话人归属自适应等能力 —— 视为 **2.x**。
- 取 **2.2.0** 作为"引入版本号这一刻"的基线，与用户确认过。

## 执行步骤

1. **看上一个发版点**
   ```bash
   git fetch --tags
   git describe --tags --abbrev=0        # 上一个 tag，如 v2.2.0
   git log --oneline <tag>..HEAD         # 本次要发布的提交
   ```
   若没有任何 tag（首次），基线即上表的 `2.2.0`。

2. **按上表判定升位**，从提交前缀统计：
   ```bash
   git log --pretty=%s <tag>..HEAD | sed -E 's/^([a-z]+)(\(.*\))?!?:.*/\1/' | sort | uniq -c
   # 破坏性变更另查：git log --pretty=%B <tag>..HEAD | grep -E 'BREAKING CHANGE'
   ```
   注意：看的是**提交的语义**，不是文件改了多少行。

3. **写入唯一来源**：改 `frontend/version.json` 的 `version` 为新版本号。

4. **提交**（版本号单独一个 commit，便于回溯）：
   ```bash
   git add frontend/version.json
   git commit -m "chore(release): v2.3.0"
   ```

5. **打 tag 并推送**（tag 名必须与 version 完全一致，带 `v` 前缀）：
   ```bash
   git tag v2.3.0
   git push gitlab main           # 代码
   git push gitlab v2.3.0         # 标签（服务器据此可查发布点）
   ```

6. **部署到服务器**（详细命令与验证见 `docs/服务器更新流程.md`）：
   ```bash
   # 服务器拉取后重建受影响服务；不确定就全量 scripts/deploy.sh
   ssh root@192.0.3.56 'cd /home/livekit-meeting && git pull && \
     docker compose -f infra/app/docker-compose.yml up -d --build plain-frontend'
   ```

7. **验证版本号真的生效**（必做，别只看容器 healthy）：
   ```bash
   # 产物里应能找到新版本号字符串
   curl -sk https://dify.silan.com:18443/assets/$(curl -sk https://dify.silan.com:18443/ \
     | grep -oE 'index-[^"]*\.js' | head -1) | grep -o 'v2\.3\.0'
   ```
   或直接看页面右下角的 `v2.3.0`。

## 硬性约束

- **不猜版本号**：永远从上表规则 + 提交历史推出来；推不出来就先看 `git describe --tags`。
- **只改一处**：`frontend/version.json`。别在 App.jsx、README、后端 package.json 里各写一份。
- **tag 与 version 一致**，且都推 `gitlab`（`origin` 是 GitHub 备份，服务器拉不到）。
- 版本号 commit 用 `chore(release):` 前缀 —— 它本身不该触发升位（否则每次发版又推高一位）。
- 已经推出去的版本号**不重写**，发错了就再发一个更高版本。
