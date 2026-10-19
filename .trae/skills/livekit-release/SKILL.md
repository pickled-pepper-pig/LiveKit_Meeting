---
name: "livekit-release"
description: "确定并推进思澜智能会议(livekit_meeting)的版本号并发版。当用户要求发布/部署/上线到服务器、更新版本号、打 tag, 或说「发到服务器」「发布」「发版」时必须先读本 skill, 据提交历史定出正确的 semver 再执行。"
---

# livekit 发版流程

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
| 只有 `fix` / `perf` / `refactor` / `docs` / `chore` / `test` / `style` 等 | PATCH | 2.2.0 → 2.2.1 |

升位后**低位归零**（MINOR 升位则 PATCH=0；MAJOR 升位则 MINOR=PATCH=0）。

### 什么才算 `feat`（MINOR）—— 判定标准，别凭感觉

只有**用户能感知到的新能力 / 新行为**才升 MINOR。判据一句话：
**"以前做不到、现在能做到"** 或 **"行为规则变了"**。

| 属于 `feat`（MINOR） | 不属于（PATCH） |
|---|---|
| 新增一个功能（全屏观看、共享抢占、导出纪要） | 把已有按钮**做得更醒目 / 加文字 / 换图标 / 调间距** |
| 新增一个接口 / 参数 / 配置项 | 改文案、改样式、改配色 |
| 已有功能的**行为规则**改变（如"同一时刻只允许一人共享"） | 修 bug（画面裁切、状态不同步、报错） |
| 新增一种视图 / 模式 / 布局 | 重构、注释、日志、依赖升级 |

> ⚠️ **最容易踩的误判：把 UI 微调写成 `feat`。**
> 本项目真实踩过：`feat(frontend): 全屏观看按钮改为常显带文字` 其实只是让已有按钮更醒目，
> 属 PATCH，却升成了 MINOR（2.4.0 → 2.5.0）。
> 判据：**如果这个功能本身之前就已经存在，改的只是它"长什么样"或"好不好找"，就是 PATCH。**

> ⚠️ **第二种误判：连续几次都升 MINOR，于是习惯性接着升。**
> 看到"最近几次都是 2.3.0 / 2.4.0 / 2.5.0"就默认这次也是 MINOR —— 这是把结果当规则。
> 每次都**从提交内容重新判**，该 PATCH 就 PATCH。PATCH 位长期为 0 本身不是问题，
> 但如果**连续多次都判成 MINOR**，回头检查一遍是不是把打磨/修复当成了新功能。

> 拿不准时：**宁小勿大**。先按 PATCH，只有当确实新增了用户能感知的能力时才升 MINOR。
> 版本号偏小只是不够"好看"；偏大则会让"这次升级有多大"对外失真。

### 提交前缀与升位要一致

前缀是升位的**依据**，别写错：UI 打磨用 `fix(...)` 或 `style(...)`，不要写 `feat(...)`。
若已经写成 `feat` 才发现是打磨，改前缀或按上表重新判位 —— 别让前缀牵着版本号走。

## 当前基线

- 基线版本：**2.2.0**（首次引入版本号时定的，见下"为什么是 2.2.0"）
- 对应 tag：`v2.2.0`

### 已发布版本（下次从这里往后推，别重写历史）

| tag | 升位 | 内容 | 前缀对不对 |
|---|---|---|---|
| v2.2.1 | PATCH | 版本号来源改 `frontend/version.json`（修上次发版失败） | ✓ |
| v2.2.2 | PATCH | 共享画面下沿被工具条压住 | ✓ |
| v2.2.3 | PATCH | 共享画面只露上半截（video 替换元素尺寸） | ✓ |
| v2.3.0 | MINOR | 新增全屏观看、焦点跟随最新共享者 | ✓ |
| v2.4.0 | MINOR | 行为规则变更：同一时刻只允许一人共享 | ✓ |
| v2.5.0 | ~~MINOR~~ | 全屏按钮改醒目+加文字 —— **实为 UI 打磨，应 PATCH** | ✗ 前缀误写 feat |
| v2.5.1 | PATCH | 共享画面文字发糊：脱离 SDK 默认编码参数 | ✓ |
| v2.6.0 | MINOR | 新增门户身份票兑换：消费 `?ticket=` + `/api/portal-identity` | ✓ |
| v2.7.0 | MINOR | 兑换端点新增来源白名单校验（行为规则变更） | ✓ |
| v2.8.0 | MINOR | 纪要管理平台化、附件直传签名、兑票会话 BFF | ✓ |
| v2.9.0 | MINOR | 录音分享链路、入会准入收紧与邀请凭证、MiSans 全站字体 | ✓ |
| v2.10.0 | MINOR | 兑换支持多入口号 `PORTAL_APP_KEYS`（换号缓冲）+ 修带票首屏匿名态 | ✓ |
| v2.11.0 | MINOR | 旧入会卡片/历史审计界面退役、邀请链接改由平台开会页承接（**行为规则变更**，虽前缀写 refactor）；全站页面外底统一为中性灰 + 嵌入态隐藏问答卡 | ✓ |

> v2.5.0 升多了，但按硬性约束**不重写已推版本**，保留。它的教训已写进上面的判定标准。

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
   注意两点：
   - 看的是**提交的语义**，不是文件改了多少行；
   - 前缀只是线索，**要按"什么才算 feat"那张表逐条复核** —— 前缀写成 `feat` 但实际是
     UI 打磨/修复的，按 PATCH 算（本项目已经这样误升过一次，见 v2.5.0）。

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

6. **部署到服务器**（现网在 **`192.168.65.86:/home/livekit-meeting`**，2026-10-09 从 192.0.3.56
   整体迁来；命令细节与这几条硬约束（含镜像名旧拼写、必须 `--force-recreate`）见
   `docs/服务器更新流程.md` §0）：
   ```bash
   # .86 无外网、无 git：不能 git pull、不能 --build。
   # 正确姿势 = 本机/能联网的机器构建 → docker save | ssh load → 在 .86 上 recreate。
   rsync -a frontend/dist root@192.168.65.86:/home/livekit-meeting/frontend/   # 或整份改动文件
   ssh root@192.168.65.86 'cd /home/livekit-meeting/infra/app && docker compose up -d plain-frontend'
   #                          ^ 必须 cd 进 compose 目录：v2.27.1 从仓库根 -f 执行不加载 .env
   ```

   > ⚠ **发后端/token-service 时代码改动"上去了但没生效"的三个静默坑（v2.10.0 一次全中）：**
   >
   > 1. **本机是 arm64，`.86` 是 x86_64。** 构建必须
   >    `DOCKER_DEFAULT_PLATFORM=linux/amd64 docker compose build <服务>`；
   >    默认构建出的 arm64 镜像 load 上去会 `exec format error`。
   > 2. **同 tag 换镜像，`up -d` 不会重建容器。** 镜像内容变了但 tag 还是 `:local`
   >    → compose 认为无需变动 → 容器里跑的仍是旧代码，且一切"健康"。
   >    **发布必须写 `docker compose up -d --force-recreate <服务>`。**
   > 3. **服务器上 compose 里的镜像名是旧拼写 `livikit-meeting/*`**（改名提交 `2394af6`
   >    没同步到 `.86`）。本机 load 的是 `livekit-meeting/*` → 服务器按旧名找镜像，
   >    找到的是迁移时那份老镜像 → 又是静默跑旧代码。
   >    要么 load 后补 `docker tag livekit-meeting/X:local livikit-meeting/X:local`，
   >    要么 rsync 服务器上的 `infra/app/docker-compose.yml`（后者顺带修好其它漂移）。
   >
   > 因此**验证不许看容器 `healthy`**（旧镜像也 healthy）。硬核对二选一：
   > ```bash
   > # a) 直接查运行中容器里的源码有没有本次的新符号
   > ssh root@192.168.65.86 'docker exec livikit-app-token-service-1 grep -c PORTAL_APP_KEYS /app/backend/token-service/src/index.js'
   > # b) 比对镜像 ID：docker inspect <容器> --format '{{.Image}}' 与 load 输出的 sha256
   > ```
   >
   > 注意服务器上的**容器名/compose 项目名也还是旧拼写** `livikit-app-*`
   > （`livikit-app-token-service-1`、`livikit-app-plain-frontend-1`），别按 `lm-*` 猜。

7. **验证版本号真的生效**（必做，别只看容器 healthy）：
   ```bash
   # 产物里应能找到新版本号字符串（入口 = 门户 nginx 的 9444）
   curl -sk https://192.168.65.86:9444/assets/$(curl -sk https://192.168.65.86:9444/ \
     | grep -oE 'index-[^"]*\.js' | head -1) | grep -o 'v2\.3\.0'
   ```
   或直接看页面右下角的 `v2.3.0`。

   > ⚠ **验证命令必须打到服务器，别用本机 `localhost:18080`。**
   > 开发机上通常也跑着一套同名栈（`infra/app/docker-compose.yml` + `scripts/start-all.sh`），
   > 它的 18080 与服务器互不相干。用本机端口判"服务器发上去没有"，会得到完全相反的结论
   > （实测踩过：本机查到 `active:false` 以为会议散了，其实那是本机的 LiveKit）。
   > 正确写法：`ssh root@192.168.65.86 'curl -s http://localhost:18180/ ...'`
   > （plain-frontend 在 .86 上发布到宿主 **18180**；容器内仍是 18080）。
   > 更硬的核对是**比对产物 hash**：服务器上的 `index-*.js` 应与本地 `npm run build` 的一致。

8. **发版前确认没有在跑的会议**（重启 plain-frontend 的代价）：
   `plain-frontend` 同时代理 `/ws` → gateway，重启会掐断**链路A 的转写 WS**，正在说的话会丢
   几秒且补不回来。媒体通话本身不受影响（WebRTC 直连 LiveKit）。
   - 影响量级：客户端有退避重连 `[1s, 2s, 4s, 8s]`，且重连时带完整注册帧，**会自动恢复**；
   - 判"有没有人在开会"要用**服务器**的 `GET /api/room-status?room=xxx`（它查的是真实 SFU），
     并看网关 `[gate]` 日志最后一条的时间距现在多久 —— 别说"应该散了吧"。
   - 构建可以先做（`docker compose build` 不动运行中的容器），只把最后那一下 `up -d` 留到空档。

## 硬性约束

- **不猜版本号**：永远从上表规则 + 提交历史推出来；推不出来就先看 `git describe --tags`。
- **只改一处**：`frontend/version.json`。别在 App.jsx、README、后端 package.json 里各写一份。
- **tag 与 version 一致**，且都推 `gitlab`（`origin` 是 GitHub 备份，服务器拉不到）。
- 版本号 commit 用 `chore(release):` 前缀 —— 它本身不该触发升位（否则每次发版又推高一位）。
- 已经推出去的版本号**不重写**，发错了就再发一个更高版本。
