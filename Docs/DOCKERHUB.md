# ACL4SSR Rule Manager

自托管的 ACL4SSR / subconverter 规则管理与订阅转换平台。

你只需要把本平台生成的订阅地址填进 Clash / Mihomo 客户端。每次客户端请求时，平台都会读取最新数据库规则、订阅源和上游 ACL4SSR 配置，再调用内部 subconverter 输出最终 YAML。

**镜像地址：** `spellyaohui/acl4ssr-rule-manager`
**建议搭配：** `asdlokj1qpi23/subconverter:latest`（支持 AnyTLS / Hysteria2 等协议）

---

## 核心能力

- 多 Profile：各自独立维护订阅源、规则、输出参数和公开订阅 token
- 多订阅源合并：机场订阅 URL，以及 `vmess://`、`vless://`、`ss://`、`ssr://`、`trojan://` 直链 / 批量节点
- 自定义规则：`DOMAIN`、`DOMAIN-SUFFIX`、`DOMAIN-KEYWORD`、`IP-CIDR`、`IP-CIDR6`、`PROCESS-NAME`、`GEOIP`、`FINAL`、`MATCH`
- 规则冲突诊断：提示「异组冲突」「同策略重复」「未命中上游」等
- 远程规则集同步：可拉取外部无策略组 list（如 Anthropic / Claude），合并到指定 ACL4SSR 策略组（默认 `💬 Ai平台`），支持自动去重，并继续用置顶覆盖 / 过滤上游处理
- 节点名称过滤：排除 `官网|到期时间|剩余流量` 等垃圾节点
- 流量 / 到期信息：读取机场 `subscription-userinfo`，可指定来源订阅
- Docker Compose：Web 与订阅对外暴露，subconverter 仅内网访问

## 快速部署

```yaml
services:
  rule-manager:
    image: spellyaohui/acl4ssr-rule-manager:2026-12-27
    container_name: acl4ssr-rule-manager
    restart: unless-stopped
    ports:
      - "8080:3000"
    environment:
      APP_BASE_URL: http://你的服务器IP或域名:8080
      ADMIN_PASSWORD: 你的管理密码
      AUTH_SECRET: 至少16位随机字符串
      DATABASE_URL: file:/data/app.db
      SUBCONVERTER_URL: http://subconverter:25500
      SUBCONVERTER_CALLBACK_URL: http://rule-manager:3000
      ACL4SSR_BASE_CONFIG_URL: https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/config/ACL4SSR_Online_Full_Google.ini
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

启动：

```bash
docker compose up -d
```

访问：`http://localhost:8080`
默认密码未改时为 `change-me`（正式环境请务必修改）。

## 常用地址

```text
GET /sub/:profileToken?target=clash
GET /config/:profileToken.ini
GET /rulesets/:profileToken/:rulesetName.list
GET /custom-rulesets/:profileToken/:rulesetName.list
GET /health/live
GET /health/ready
```

## 规则处理模式

| 模式 | 说明 |
|---|---|
| 置顶覆盖（推荐） | 手工规则排在最前，上游规则保留 |
| 过滤上游 | 置顶的同时，从上游 ruleset 去掉被覆盖条目 |
| 仅诊断 | 只做冲突扫描，不写入最终配置 |

## 远程规则集（Claude / Anthropic）

在「设置 → 远程规则集」中添加外部 list，例如：

`https://raw.githubusercontent.com/xiaolai/anthropic-claude-surge-rules-set/main/anthropic.list`

选择目标策略组（如 `💬 Ai平台`）后点击同步。平台会：

1. 拉取远程规则并补上策略组
2. 自动去掉远程内部重复、本地已有、上游同组已覆盖的规则
3. 异组冲突仍导入，可在规则页改成置顶或过滤

## 标签说明

| Tag | 说明 |
|---|---|
| `latest` | 最新构建 |
| `2026-12-27` | 支持按优先级分段、最终规则查询、节点缓存和旧库升级 |
| `2026-07-13` | 含远程规则集同步的历史版本 |

生产环境建议固定日期 tag，避免 `latest` 被镜像缓存延迟更新。

## 数据持久化

SQLite、上游缓存与日志位于 volume `/data`：

```text
/data/app.db
/data/cache
/data/logs
```

重建容器不会丢规则；只有删除 volume 才会清空数据。

## 相关链接

- 上游 ACL4SSR 配置默认：`ACL4SSR_Online_Full_Google.ini`
- Claude 规则参考：[xiaolai/anthropic-claude-surge-rules-set](https://github.com/xiaolai/anthropic-claude-surge-rules-set)

## 更新日志（节选）

### 2026-12-27

- 机场节点缓存 1 小时，过期后后台刷新，失败后保留原缓存。手动源仅点击「获取节点」时访问。
- 修复规则误去重和跨组顺序，保留 no-resolve。生成预览可在最终 Clash 规则中查找域名匹配。
- 升级前备份数据卷，保留现有数据库、环境配置和订阅地址。容器启动时自动补列。回调地址应能从转换器容器直接访问管理服务。

### 2026-07-13

- 新增远程规则集同步，可合并到指定策略组
- 同步自动去重，保留用户改过的规则模式
- 规则页支持远程同步标记与批量改模式

### 2026-07-01

- 内置 subconverter 切换为支持 AnyTLS 的社区镜像
- 修复 AnyTLS 等协议订阅无节点问题
