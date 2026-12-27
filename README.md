# ACL4SSR Rule Manager

一个自托管的 ACL4SSR/subconverter 规则管理与订阅转换平台。

它的定位是：你只把本平台生成的订阅地址填到 Clash/Mihomo 客户端里，平台每次被客户端请求时都会读取最新数据库规则、最新订阅源和上游 ACL4SSR 配置，然后调用内部 subconverter 输出最终 YAML。

## 核心能力

- 多 Profile：每个 Profile 独立维护订阅源、规则、输出参数和公开订阅 token。
- 多订阅源合并：支持多个机场订阅 URL，也支持 `vmess://`、`vless://`、`ss://`、`ssr://`、`trojan://` 单条节点或批量节点粘贴。
- 自定义规则管理：支持 `DOMAIN`、`DOMAIN-SUFFIX`、`DOMAIN-KEYWORD`、`IP-CIDR`、`IP-CIDR6`、`PROCESS-NAME`、`GEOIP`、`FINAL`、`MATCH`。
- 批量导入 Clash 规则块：可以识别 `#PT`、`#AI`、`#MCP` 这类分类注释。
- 规则冲突诊断：规则页面会直接提示“异组冲突”“同策略重复”“未命中上游”等状态。
- 远程规则集同步：可拉取外部无策略组 list（例如 Anthropic/Claude），合并到指定 ACL4SSR 策略组（默认 `💬 Ai平台`），写入本地规则后继续用冲突诊断与置顶/过滤处理；同步时自动去重。
- 动态订阅转换：保留 subconverter 的 URL 订阅转换方式，本平台只负责动态生成配置和过滤版 ruleset；内置 subconverter 使用支持 AnyTLS/Hysteria2 等协议的社区分支。
- 节点过滤：可在设置页或订阅源页填写节点排除正则，例如 `官网|到期时间|剩余流量`，生成时会写入动态配置并传给 subconverter。
- 流量/到期来源指定：可指定某个机场订阅 URL 作为最终订阅响应头 `subscription-userinfo` 的来源。
- Docker Compose 部署：`rule-manager` 对外提供 Web 和订阅地址，`subconverter` 只在内部 Docker 网络访问。

在「设置 → 远程规则集」可为每一项选择仅手动、每 6 / 12 / 24 小时或每 7 天同步。新建和已有规则集默认每 24 小时更新。服务启动后及运行期间每约 15 分钟检查到期项，从上次尝试同步起计时。停用时暂停，手动同步随时可用（需启用）。拉取或解析失败会保留上次的规则，并在列表显示失败原因。

## 机场节点更新和断网回退

在「订阅源」添加机场 URL。需要临时放行的机场勾选「机场仅手动更新」，保存后先在机场网站打开更新开关，再点该机场的「获取节点」。看到节点数和缓存时间后可以关闭开关。路由器更新、后台定时任务和「刷新用量」都会跳过对该手动源的外部请求。

普通机场默认自动更新。首次订阅等待节点校验，成功后 1 小时内复用缓存。缓存到期后的首次请求先使用原节点，同时后台刷新，新节点下次请求生效。失败后 15 分钟内不自动重试。点击「获取节点」可立即重试。后台每 15 分钟检查一次，距上次尝试满 24 小时的自动源会补刷。「刷新用量」只查自动机场的元信息，页面顶部「刷新」重读后台数据。

机场拒绝访问、超时、返回登录页、空列表，或转换失败时，该机场继续使用上次成功的缓存。首次获取失败的源会跳过，其他可用源继续输出。所有源均无可用数据时，订阅接口返回错误。标准 Clash/ClashR 请求还保留最近一次成功生成的完整配置；相同目标和本地配置下转换失败可直接回退。附带其他转换参数的请求仍有逐机场节点缓存。缓存仅保存节点配置，机场实际撤销节点凭据后需重新获取。

旧数据库随容器启动补列，已有机场默认为自动更新。替换源地址或类型会清除该源旧缓存。Compose 内部回访使用 `SUBCONVERTER_CALLBACK_URL=http://rule-manager:3000`；自定义部署请填写转换器能直接访问的管理服务地址。节点缓存与订阅凭据一同位于数据卷，备份时请保护该卷。

## 规则处理模式

普通规则按优先级数字从小到大排列，相同优先级按创建时间、ID 排序。仅合并相邻的相同策略组，批量导入追加到现有规则之后。自定义 `MATCH` 和 `FINAL` 独立放在普通自定义规则之后、上游规则之前，会提前结束匹配，请谨慎启用。

编辑和导入支持 `IP-CIDR`、`IP-CIDR6`、`GEOIP` 的 `no-resolve` 标志，例如 `IP-CIDR,192.0.2.0/24,DIRECT,no-resolve`。升级时自动修复历史导入时误并入策略组名的标志。

### 置顶覆盖

手工规则放在最终规则最前面，上游原规则仍然保留。

Clash/Mihomo 是从上往下匹配，命中第一条就停止，所以你的规则会优先生效。这是默认推荐模式，最稳。

### 过滤上游

手工规则放在最终规则最前面，同时平台会生成过滤版上游 ruleset，把被你覆盖的上游规则移除。

适合你明确想消除重复规则，或者上游策略组和你设置的策略组不同的情况。

### 仅诊断

规则只参与冲突扫描，不会写入最终订阅配置。

适合临时观察某条规则在 ACL4SSR 上游里是否已经存在。

## 冲突诊断怎么看

规则列表先显示，冲突诊断异步加载。诊断会比较域名、后缀和关键词的覆盖范围。仅匹配到部分同组子域不算完整覆盖，远程同步会保留无法确认完整覆盖的规则。

在「生成预览」点击同名按钮，可查看转换后的 Clash 规则、节点数、生成时间及成品缓存回退状态。输入完整域名可在全部规则中查询第一条匹配及后续候选，来源按最终规则与已启用规则比对标注。进程、IP、地理位置等依赖运行时上下文，实际出口还取决于客户端覆写和策略组选择。预览与客户端请求使用相同的节点更新策略。

例如：

```text
同策略重复
上游已按同策略覆盖
上游策略：🚀 节点选择
来源文件：ProxyGFWlist.list
```

这表示：你的规则已经被上游 `ProxyGFWlist.list` 覆盖，而且上游策略组也是 `🚀 节点选择`。它不是冲突，只是重复覆盖。

如果显示“异组冲突”，表示上游首个命中的策略组和你手工设置的策略组不同。此时可以继续用“置顶覆盖”，也可以切到“过滤上游”让最终配置更干净。

## 默认内置规则

首次启动且数据库为空时，系统会自动创建一个 `主力配置` Profile，并导入当前项目内置的手工维护规则，包括：

- Lucky
- PT
- Other
- WJTJYY.TOP
- AI
- MCP
- AV 刮削

这些规则会保存在 SQLite 数据库里，后续可以直接在 Web 页面增删改查。已有数据库不会被种子脚本覆盖。

## Docker Compose 部署

### 1. 准备环境变量

复制环境变量模板：

```bash
cp .env.example .env
```

按需修改：

```env
APP_BASE_URL=http://你的服务器IP或域名:8080
ADMIN_PASSWORD=你的管理密码
AUTH_SECRET=至少16位随机字符串
DATABASE_URL=file:/data/app.db
SUBCONVERTER_URL=http://subconverter:25500
SUBCONVERTER_CALLBACK_URL=http://rule-manager:3000
ACL4SSR_BASE_CONFIG_URL=https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/config/ACL4SSR_Online_Full_Google.ini
DEFAULT_PROFILE_TOKEN=
```

说明：

- `ADMIN_PASSWORD` 是 Web 登录密码。
- `APP_BASE_URL` 会影响订阅地址和过滤版 ruleset 地址，部署到服务器后建议改成公网可访问地址。
- `DEFAULT_PROFILE_TOKEN` 仅在首次初始化空库时使用，留空会自动生成。改名或删除默认配置后，重启不会重新创建。

### 2. 启动服务

```bash
docker compose up -d --build
```

默认访问地址：

```text
http://localhost:8080
```

默认情况下，如果没有设置 `.env`，管理员密码是：

```text
change-me
```

正式部署建议一定修改 `ADMIN_PASSWORD` 和 `AUTH_SECRET`。

### 3. 检查健康状态

```bash
curl http://localhost:8080/health/live
curl http://localhost:8080/health/ready
```

`/health/ready` 会检查：

- SQLite 数据库是否可访问
- 内部 subconverter 是否可访问
- ACL4SSR 上游规则是否可缓存

## 客户端订阅地址

在 Web 顶部可以复制当前 Profile 的订阅地址，格式如下：

```text
http://localhost:8080/sub/:profileToken?target=clash
```

常用地址：

```text
GET /sub/:profileToken?target=clash
GET /config/:profileToken.ini
GET /rulesets/:profileToken/:rulesetName.list
GET /health/live
GET /health/ready
```

当前核心输出以 Clash/Mihomo YAML 为主。其他 `subconverter` 支持的 target 可以透传，但自定义规则是否能被目标格式安全表达，需要按目标客户端能力判断。

## 发布 Docker 镜像

本项目可以直接构建成一个 `rule-manager` 镜像，另一个服务使用支持 AnyTLS 的 `asdlokj1qpi23/subconverter:latest`。

### 构建本地镜像

```bash
docker build -t acl4ssr-rule-manager:latest .
```

### 推送到 Docker Hub

把下面的 `你的用户名` 替换成 Docker Hub 用户名：

```bash
docker login
docker tag acl4ssr-rule-manager:latest 你的用户名/acl4ssr-rule-manager:latest
docker push 你的用户名/acl4ssr-rule-manager:latest
```

### 推送到 GHCR

把下面的 `你的GitHub用户名` 替换成 GitHub 用户名或组织名：

```bash
docker login ghcr.io
docker tag acl4ssr-rule-manager:latest ghcr.io/你的GitHub用户名/acl4ssr-rule-manager:latest
docker push ghcr.io/你的GitHub用户名/acl4ssr-rule-manager:latest
```

### 使用已发布镜像部署

如果服务器不想现场构建，可以使用下面这种 Compose 片段：

```yaml
services:
  rule-manager:
    image: 你的用户名/acl4ssr-rule-manager:latest
    container_name: acl4ssr-rule-manager
    restart: unless-stopped
    ports:
      - "8080:3000"
    environment:
      APP_BASE_URL: ${APP_BASE_URL:-http://localhost:8080}
      ADMIN_PASSWORD: ${ADMIN_PASSWORD:-change-me}
      AUTH_SECRET: ${AUTH_SECRET:-replace-with-a-random-string-at-least-16-chars}
      DATABASE_URL: ${DATABASE_URL:-file:/data/app.db}
      SUBCONVERTER_URL: ${SUBCONVERTER_URL:-http://subconverter:25500}
      SUBCONVERTER_CALLBACK_URL: ${SUBCONVERTER_CALLBACK_URL:-http://rule-manager:3000}
      ACL4SSR_BASE_CONFIG_URL: ${ACL4SSR_BASE_CONFIG_URL:-https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/config/ACL4SSR_Online_Full_Google.ini}
      DEFAULT_PROFILE_TOKEN: ${DEFAULT_PROFILE_TOKEN:-}
    volumes:
      - data:/data
    depends_on:
      - subconverter

  subconverter:
    image: asdlokj1qpi23/subconverter:latest
    container_name: acl4ssr-subconverter
    restart: unless-stopped
    expose:
      - "25500"

volumes:
  data:
```

## 数据持久化

SQLite 数据库、上游缓存和日志目录都挂载在 Docker volume `data` 里：

```text
/data/app.db
/data/cache
/data/logs
```

重建镜像或升级容器不会删除规则。只有删除 Docker volume 才会清空数据。

## 本地开发

安装依赖：

```bash
npm ci
npx prisma generate
```

初始化本地数据库：

```powershell
$env:DATABASE_URL="file:./dev.db"
npm run seed
```

启动开发服务：

```bash
npm run dev
```

常用检查：

```bash
npm run typecheck
npm run lint
npm test
npm run build
npm run build:seed
```

本地 Docker 集成测试使用临时容器及模拟订阅，结束后自动清理测试容器和网络。需先安装依赖并启动 Docker。

```bash
docker build -t acl4ssr-local:review .
node scripts/test-docker.mjs
```

## 转换流程

1. 客户端请求 `/sub/:profileToken?target=clash`。
2. 平台读取当前 Profile、启用的订阅源、自定义规则和规则模式。
3. 机场订阅按源校验并单独缓存，Clash 订阅仅保留节点。直链或批量节点与各机场的缓存地址按排序合并。
4. 平台生成动态外部配置 `/config/:profileToken.ini`：
   - 相邻同组规则生成 `/custom-rulesets/:profileToken/:rulesetName.list?part=…&v=…`，原无参数地址仍返回该组完整内容。
   - `过滤上游` 规则会把对应上游 ruleset URL 替换成本平台的过滤版地址。
5. 平台调用内部 `SUBCONVERTER_URL/sub?...`，其中 `url=` 传入合并后的源，`config=` 指向带版本的动态配置。修改规则即可更新配置，无需重新获取机场节点。
6. 返回最终 Clash/Mihomo YAML。

上游 ACL4SSR ruleset 会缓存，但每次订阅请求都会读取数据库里的最新自定义规则和订阅源。

## 常见问题

### ACL4SSR 上游每天更新后，我的规则会不会丢？

不会。上游规则是动态读取和缓存的，你的规则存在本平台 SQLite 数据库里。每次生成订阅时，平台都会把你的规则重新置顶合并进去。

### subconverter 会直接暴露公网吗？

不会。Compose 里 `subconverter` 只使用 `expose: 25500`，只在 Docker 内部网络可访问。

### 多机场订阅怎么合并？

在“订阅源”页面添加多个机场订阅 URL，启用后按排序合并。手动更新的源需要先点一次「获取节点」。

### 能显示机场流量和到期时间吗？

可以。平台会读取机场订阅 URL 响应头里的 `subscription-userinfo`，在“订阅源”表格里展示已用流量、总流量和到期时间。点击“刷新元信息”可以强制重新读取。

如果一个 Profile 同时维护多个订阅源，可以在“订阅源”或“设置”页的“流量/到期来源”中指定某个机场订阅 URL。指定后，客户端请求 `/sub/:profileToken` 时返回的 `subscription-userinfo` 响应头只使用这个订阅源；未指定时会自动汇总所有启用的机场订阅源。

### 直链节点怎么输入？

订阅源类型选择“单条节点直链”或“批量节点”，填入 `vmess://`、`vless://`、`ss://`、`ssr://`、`trojan://` 等内容即可。

### 如何过滤机场里不想要的节点？

在“订阅源”页面右侧的“节点名称过滤”里填写“排除正则”；“设置”页也有同一个入口，“生成预览”页面会显示当前过滤状态。例如：

```text
官网|到期时间|剩余流量|距离下次重置剩余|永久地址
```

生成订阅时平台会把它写入动态外部配置，并在实际调用 subconverter 时作为 `exclude=` 参数传入：

```ini
exclude_remarks=官网|到期时间|剩余流量|距离下次重置剩余|永久地址
```

subconverter 会过滤节点名称中命中这些关键词的节点。修改过滤词后，客户端需要重新更新订阅。

### 怎么把 Claude / Anthropic 远程规则合并进 AI 策略组？

在「设置 → 远程规则集」添加远程 URL（默认可用 [xiaolai/anthropic-claude-surge-rules-set](https://github.com/xiaolai/anthropic-claude-surge-rules-set) 的 `anthropic.list`），选择目标策略组（如 `💬 Ai平台`）和分类（如 `AI`），然后点「同步」。

同步时会：

1. 拉取远程无策略组规则并补上目标策略组
2. 自动去掉远程内部重复、本地已有重复、上游同策略已覆盖的规则
3. 异组冲突的规则仍会导入，可在「规则」页改成「置顶覆盖」或「过滤上游」

再次同步会更新远程变更，并保留你改过的模式与启用状态。
