# 个人导航首页

一个带账号登录、快捷搜索、导航链接管理和自定义背景的个人首页。

> 重要：当前版本重建了服务端目录和 SQLite 初始化逻辑。旧版 `data/my-home.sqlite` 没有自动迁移保证；首次启动如果检测不到新 schema 版本，会重建应用表。升级前请先备份 `data/`，从旧版升级时也建议备份旧的 `uploads/`。

## 功能

- 账号密码登录，使用服务端 httpOnly session 保持登录状态
- 通行密钥登录。登录页可直接使用通行密钥；密码登录成功后，浏览器若支持会静默提议保存一把。已登录后可在账户弹窗里创建、重命名和删除通行密钥
- 链接新增、编辑、删除和拖拽排序
- 自定义搜索引擎，支持 `{query}` 搜索词模板
- 布局列数和编辑模式持久化保存
- 背景图片支持上传文件或填写图片链接
- SQLite 保存用户设置和链接数据
- 上传的背景图片保存到服务器 `data/uploads/backgrounds/`，数据库只保存图片路径
- 邮箱入口使用默认图标；其他链接图标统一由服务器获取
- 链接和搜索引擎列表会带上图标缓存状态；打开页面或保存链接时服务端入队抓取，抓完通过 SSE 通知前端
- 已就绪的图标由 `/icon-cache/` 静态直出，不走登录态 API
- 自动 favicon 抓取由服务端完成，带登录鉴权、协议/凭据校验、重定向次数、响应大小和文件类型限制

## 运行方式

这个项目现在需要通过 Node 服务访问，不能再直接双击打开 `index.html`。

1. 安装 Node.js

需要 Node.js 22.5 或更新版本。当前实现使用 Node 自带的 `node:sqlite`，不需要额外编译 SQLite 原生依赖。

2. 安装依赖

```bash
npm install
```

3. 创建环境变量

```bash
cp .env.example .env
```

然后按需编辑 `.env`：

```bash
SESSION_COOKIE_SECURE=false
HOST=127.0.0.1
PORT=3000
DATABASE_PATH=./data/my-home.sqlite
TRUST_PROXY=false
LOGIN_MAX_FAILED_ATTEMPTS=5
LOGIN_WINDOW_MS=900000
LOGIN_LOCKOUT_MS=900000
ICON_FETCH_TIMEOUT_MS=5000
ICON_MAX_REDIRECTS=3
ICON_MAX_CANDIDATES=12
ICON_FETCH_CONCURRENCY=8
ICON_FETCH_LOG=false
ICON_SSE_HEARTBEAT_MS=15000
ICON_SSE_MAX_CONNECTIONS=32
ICON_SSE_MAX_CONNECTIONS_PER_SESSION=4
#ICON_FETCH_PROXY=http://127.0.0.1:7890
```

管理员账号不再写在 `.env` 里。首次访问服务时，登录页会引导创建管理员账号；后续可以在账户弹窗里修改账号和密码，也可以在那里管理通行密钥。

通行密钥只在安全上下文里可用：生产环境用 `https://`，本机开发用 `http://localhost`。用 IP 地址打开站点时，浏览器会拒绝通行密钥。服务默认把 RP ID 和 origin 取自浏览器正在访问的主机名。如果 Nginx 对外域名和 Node 进程看到的 Host 不一致，在 `.env` 里固定对外地址：

```bash
WEBAUTHN_RP_ID=home.example.com
WEBAUTHN_ORIGIN=https://home.example.com
```

`WEBAUTHN_RP_ID` 只写域名，不带协议和端口。`WEBAUTHN_ORIGIN` 要和浏览器地址栏里的协议、主机、端口完全一致。

`SESSION_SECRET` 可以不填；服务端会自动生成并保存到 SQLite 的 `schema_meta.session_secret`。如需使用外部密钥管理，可手动设置 `SESSION_SECRET`，启动时会同步写入数据库。旧版 `data/session-secret` 如果存在，会在首次启动时导入数据库。

如果 Google、X 等站点无法直连，给服务端图标抓取配置代理。配置了代理后，HTML 发现和图标下载都会**同时走直连和代理**，谁先拿到可用结果用谁，不再等直连超时再回退。同一站点的多个图标候选也会并发请求（默认 8 路，可用 `ICON_FETCH_CONCURRENCY` 调整），先成功的候选胜出。解析图标时会先把网址归到主域名根路径，例如 `search.bilibili.com` 先尝试 `bilibili.com`；主域名失败后再尝试 `www.` 主域名。最后兜底还会用用户保存的**完整地址**（包含路径）去请求该页面，提取 HTML 里的图标声明（适用于某些只在具体页面声明 favicon 的站点）。图标来源优先使用 HTML 里声明的 favicon；如果 HTML 没有声明图标，只兜底尝试同源 `/favicon.ico`，不会请求 manifest 或其他常规猜测路径。`ICON_FETCH_PROXY` 会同时用于 HTTP/HTTPS 图标请求；也兼容 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`。`ICON_FETCH_NO_PROXY` 或 `NO_PROXY` 可指定不走代理的地址，默认已绕过 localhost 和常见内网网段。Docker 部署时，代理地址必须是容器内可访问的地址。

需要排查图标获取时，可设置 `ICON_FETCH_LOG=true`。服务端会向标准输出打印 `[icon-fetch] https://example.com/ | direct | request:start phase=html` 这类抓取日志；第一段是目标网址，第二段是直连/代理，第三段是处理事件和参数。代理请求会显示 `proxy=...`。`request:connect:fail` 表示连接失败（代理/网络/DNS 等没有拿到响应），`request:timeout` 表示请求超过超时时间，`request:access:fail` 表示访问失败（拿到 HTTP 响应但状态不可用），并会尽量带上 `durationMs`、`timeoutMs`、`errorCode`、`errorCause`。HTML 页面获取会显示 `html:fetch:success/fail`，图标链接解析会显示 `html:parse:success/fail`。代理请求会至少等待 10 秒；如果需要更久，可调大 `ICON_FETCH_TIMEOUT_MS`。在支持颜色的终端中，URL、请求、成功、失败和回退状态会用不同颜色区分。

### 使用 Nginx 反向代理（推荐生产环境）

项目根目录提供了通用 Nginx 配置模板：

```bash
cp nginx.conf.example /etc/nginx/sites-available/my-home.conf
# 编辑后启用
ln -s /etc/nginx/sites-available/my-home.conf /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
```

**重要配置提醒**：
- 反代后面必须在 `.env` 中设置：
  ```env
  TRUST_PROXY=true
  SESSION_COOKIE_SECURE=true
  ```
- Nginx 配置中已正确传递 `X-Forwarded-For` 和 `X-Forwarded-Proto`，配合 `TRUST_PROXY=true` 可获得真实客户端 IP 和正确 HTTPS 状态。

4. 启动服务

```bash
npm start
```

运行测试：

```bash
npm test
```

5. 浏览器访问

```text
http://localhost:3000
```

## 容器运行

项目已经可以直接打包成 Docker 镜像。推荐用 `docker compose` 启动，这样 `data/` 会自动持久化到宿主目录里。镜像使用非 root 用户运行。

### 使用已发布镜像

GitHub Actions 只在推送 `v*` 版本标签时触发，直接构建一个同时支持 `linux/amd64`、`linux/arm64` 的多架构镜像并发布到 GitHub Container Registry，不运行测试任务：

```text
ghcr.io/snail-one/myhome
```

镜像标签规则：

- 推送版本标签（例如 `v1.2.3`）：生成 `1.2.3`、`1.2`、`sha-*` 和 `latest`

`latest` 只随正式版本标签更新，普通分支和 Pull Request 推送不会触发该工作流。

拉取并运行最新正式版：

```bash
docker pull ghcr.io/snail-one/myhome:latest
docker run -d \
	--name my-home \
	--env-file .env \
	-e HOST=0.0.0.0 \
	-e DATABASE_PATH=/app/data/my-home.sqlite \
	-p 3000:3000 \
	-v my-home-data:/app/data \
	ghcr.io/snail-one/myhome:latest
```

Docker 会根据宿主机自动选择 AMD64 或 ARM64 镜像。

发布使用仓库自带的 `GITHUB_TOKEN`，无需额外创建 Registry 密钥。如果需要匿名拉取镜像，请在 GitHub Packages 中把该容器包的可见性设为 Public。

Dependabot 每周一会分别检查 npm 依赖、Docker 基础镜像和 GitHub Actions，并为可用更新创建 Pull Request。

### 本地构建

1. 准备环境变量

```bash
cp .env.example .env
```

按需修改 `.env`，常用配置如下：

```bash
SESSION_COOKIE_SECURE=false
```

管理员账号会在首次访问 Web 页面时创建，不需要在 `.env` 中配置。

`SESSION_SECRET` 默认自动生成到 SQLite 数据库；如果你希望固定为外部提供的值，可以在 `.env` 中显式设置。

如果通过 HTTPS 域名和反向代理访问容器，把 `SESSION_COOKIE_SECURE=true`，并按需设置 `TRUST_PROXY=true`。如果直接用 `http://localhost:3000` 或 `http://服务器IP:3000` 访问，保持 `SESSION_COOKIE_SECURE=false`，否则浏览器不会保存登录 Cookie。

2. 构建并启动

```bash
docker compose up -d --build
```

3. 访问服务

```text
http://localhost:3000
```

4. 查看日志

```bash
docker compose logs -f
```

如果你想只构建镜像，不启动容器：

```bash
docker build -t my-home:latest .
```

在容器里运行测试：

```bash
docker compose build
docker compose run --rm my-home npm test
```

然后手动运行：

```bash
docker run -d \
	--name my-home \
	--env-file .env \
	-e HOST=0.0.0.0 \
	-e DATABASE_PATH=/app/data/my-home.sqlite \
	-p 3000:3000 \
	-v my-home-data:/app/data \
	my-home:latest
```

## 数据保存位置

- SQLite 数据库：默认 `data/my-home.sqlite`
- 背景图片文件：默认 `data/uploads/backgrounds/`，访问路径仍为 `/uploads/backgrounds/...`
- favicon 缓存：默认 `data/icon-cache-v2/`
- 自定义搜索引擎保存在 SQLite 中
- 数据库不会保存图片二进制或 base64，只保存背景图片路径、外部图片 URL 和图标版本信息

旧版默认保存在项目根目录 `uploads/backgrounds/` 的背景图片，启动时会自动复制到 `data/uploads/backgrounds/`。如果显式设置了 `UPLOADS_DIR`，则按该目录保存，不执行默认目录迁移。

## 目录结构

```text
.
├── public/
│   ├── index.html
│   ├── login.html
│   ├── style.css
│   ├── login.js
│   └── js/
│       ├── main.js
│       ├── api.js
│       ├── state.js
│       ├── icons.js
│       ├── links.js
│       ├── search.js
│       └── settings.js
├── src/server/
│   ├── app.js
│   ├── config.js
│   ├── db/
│   ├── middleware/
│   ├── routes/
│   └── services/
├── server.js
├── test/
├── package.json
├── .env.example
├── nginx.conf.example          # Nginx 反向代理通用模板
└── data/                 # 运行时生成，已忽略，包含 SQLite、图标缓存和上传背景
```

## 注意

- 第一次访问会在登录页引导创建单个管理员账号。
- 后续在账户弹窗中修改管理员账号或密码；密码只以 bcrypt 哈希形式保存。
- 当前 schema 版本不匹配时会重建应用表；升级前务必备份 `data/my-home.sqlite`。
- 旧版浏览器 `localStorage` 里的链接和背景不会自动迁移。
- 登录防爆破默认规则：15 分钟内同一 IP + 用户名失败 5 次后锁定 15 分钟。
- 生产环境请使用 HTTPS，设置强管理员密码，并把 `SESSION_COOKIE_SECURE` 设为 `true`。默认生成的 session 签名密钥保存在 SQLite 中，需要随 `data/` 一起持久化。
- 容器里如果要换端口，只改 `docker-compose.yml` 的端口映射和 `PORT` 环境变量即可。
- 使用 Nginx 反代时，务必把 `TRUST_PROXY=true` 写入 `.env`。
