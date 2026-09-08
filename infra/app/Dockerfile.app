# livikit_meeting - 五个 Node 服务的统一镜像
#
# ── 为什么是一个 Dockerfile 而不是五个 ────────────────────────────────
# token-service / audio-gateway / egress-ctl 除了入口与依赖清单之外没有任何差异；
# plain-frontend 与 wss-proxy 连自己的 package.json 都没有(宿主机上用 NODE_PATH 借用
# audio-gateway 的 ws)。五个近似重复的 Dockerfile 会把「换一次基础镜像」变成改五处。
# 参数化(SVC_DIR / DEPS_FROM / ENTRY)之后，六个部署目标共用这一份。
#
# 由 infra/app/docker-compose.yml 按服务传参。直接构建形如：
#   docker build -f infra/app/Dockerfile.app \
#     --build-arg SVC_DIR=backend/audio-gateway \
#     --build-arg ENTRY=src/index.js -t livikit/gateway .
#
# ── 构建上下文必须是仓库根 ────────────────────────────────────────────
# 源码里有大量跨目录引用：三个后端服务都 `import "../../../shared/shutdown.mjs"`，
# token-service 读仓库根的 resources/semiconductor_vocab.txt，plain-frontend 托管
# ../../frontend/dist。以单个服务目录做上下文会直接 ERR_MODULE_NOT_FOUND。
# 上下文体积由仓库根的 .dockerignore 控制(node_modules / dist / .env 全部排除)。
#
# ── /app 刻意是仓库布局的镜像 ─────────────────────────────────────────
# 上面那些相对路径的层级是按「仓库根」算的：backend/<svc>/src 上溯三级正好是仓库根。
# 若把服务拍扁到 /app/svc，../../../shared 就会解析成根目录下的 /shared —— 构建能过、
# 启动即 ERR_MODULE_NOT_FOUND。所以这里原样保留 backend/、shared/、resources/、
# frontend/、infra/ 的相对位置，不做任何"整理"。改动任何一层的深度都属于破坏性改动。
#
# ── 为什么不 COPY node_modules ─────────────────────────────────────────
# 宿主机依赖里有 darwin 的原生二进制(egress-ctl 的 @livekit/rtc-ffi-bindings 是 napi
# 编译的 .node)。拷进 linux 镜像会在运行时加载到错误平台的产物，症状是启动即崩，
# 比构建期报错难查得多。镜像内一律按 package-lock.json 重新 npm ci。
#
# ── .env 一律不进镜像 ─────────────────────────────────────────────────
# 配置全部由 compose 的 env_file/environment 注入：密钥不会烧进镜像层(docker history
# 翻不出来)，换配置也不必重新构建。各服务的 loadDotenv() 找不到文件时静默跳过。
#
# ── 基础镜像/npm 源为什么是 ARG ───────────────────────────────────────
# 本机所在网络直连 registry-1.docker.io 会超时(实测)，只有镜像源可用。故基础镜像与
# npm registry 都由 infra/app/.env 注入；默认值保持上游规范名，换一台能直连的机器时
# 无需改仓库。

ARG NODE_BASE=node:22-alpine

# ===================== 阶段 1: 前端构建 =====================
# dist 是 plain-frontend 唯一要托管的东西。不在这里构建的话，部署就得先在宿主机跑一遍
# npm run build —— 那意味着镜像不再是自足的交付物。
# vite.config.js 的 build 不读证书(server.https 只服务 dev)，而 mkcert 证书是
# gitignore 的：clean checkout 里"在容器里构建"反而是唯一稳定可行的路径。
FROM ${NODE_BASE} AS web-build

ARG NPM_REGISTRY

WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi \
 && npm ci --no-audit --no-fund

COPY frontend/ ./
RUN npm run build

# ===================== 阶段 2: 运行时 =====================
FROM ${NODE_BASE}

# SVC_DIR: 服务在仓库内的相对目录(也是容器内的工作目录，与宿主机 start-all.sh 一致)
# DEPS_FROM: 依赖清单来自哪个包(两个代理脚本没有自己的 package.json)
# ENTRY: 相对 SVC_DIR 的入口文件
ARG SVC_DIR
ARG DEPS_FROM
ARG ENTRY
ARG NPM_REGISTRY

RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi

# 先只拷依赖清单：改业务代码不会让这一层失效，重新构建只剩秒级
WORKDIR /app/${DEPS_FROM}
COPY ${DEPS_FROM}/package.json ${DEPS_FROM}/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# 跨目录引用的三个目标 + 服务自身源码，全部按仓库原样落位
COPY shared/ /app/shared/
COPY resources/ /app/resources/
COPY backend/ /app/backend/
COPY infra/livekit/plain-frontend.cjs infra/livekit/wss-proxy.cjs /app/infra/livekit/

# 前端产物(只有 plain-frontend 读得到；其余服务多带 1MB 静态文件，不值得为此分支)
COPY --from=web-build /app/frontend/dist /app/frontend/dist

# 两个代理脚本没有 node_modules，软链到借来的那份依赖上。
# node 从 /app/infra/livekit 向上找到 /app/infra/livekit/node_modules，
# 语义与宿主机的 NODE_PATH 等价，但少一个需要记环境变量。
RUN case "${SVC_DIR}" in \
      infra/livekit) \
        ln -s "/app/${DEPS_FROM}/node_modules" /app/infra/livekit/node_modules ;; \
    esac \
 && test -f "/app/${SVC_DIR}/${ENTRY}"   # 入口写错留在构建期失败，别等启动

# 健康探针(alpine 里没有 curl/wget，故自带一个 node 脚本；见该文件注释)
COPY infra/app/healthcheck.mjs /healthcheck.mjs

# 非 root：容器被攻破时写不进镜像层、也改不了自己的代码。
# uid 固定 1000，与其它服务共享卷时的权限预期一致。
USER node

# EXPOSE 仅作文档用途：容器间通信走服务名 DNS，不需要发布端口
EXPOSE 18890 18882 18889 18080 18443

# ARG 不能用在运行期指令里(容器里没有 ARG)，所以把两个构建参数转成 ENV 带给入口脚本。
ENV SVC_DIR=${SVC_DIR} ENTRY=${ENTRY} NODE_ENV=production

# --chmod 而不是依赖宿主机文件位: 别人 clone 下来不必保留可执行位也能构建
COPY --chmod=755 infra/app/entrypoint.sh /entrypoint.sh

# 入口脚本 exec node 让信号直达(见该文件注释)。ENTRYPOINT 而非 CMD:
# 六个服务共用这一份镜像，入口不该在运行期被改错。
ENTRYPOINT ["/entrypoint.sh"]
