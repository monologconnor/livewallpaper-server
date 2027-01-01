# LiveWallpaper Server（v1）

自托管壁纸/播放列表/订阅保存服务端：Node.js 22+，零 npm 运行时依赖；默认提供 WebUI、REST API 与 Docker 镜像。

## 快速开始

```bash
# 直接运行（Node 22+）
PORT=8686 HOST=0.0.0.0 DATA_DIR=./data node server.mjs
# 打开 http://localhost:8686

# 或 Docker Compose（首次构建需可拉取基础镜像）
docker compose up -d --build
```

- 默认 Profile 的壁纸库是容器内 `/wallpapers`；配置、播放列表与订阅缓存写 `/data`。
- 生产部署请使用可写 `/data` + 正确挂载壁纸库，并保留 compose 的 `PIXIV_APP_MAX_PAGES: "100"` 与 `/wallpapers` RW 挂载（当前 NAS 约定，详见 [docs/usage.md](docs/usage.md)）。
- 环境变量、代理、WebUI、安全与排障见 [docs/usage.md](docs/usage.md)。

## 文档（按用途拆分）

| 文档 | 内容 |
|---|---|
| [用法与运维](docs/usage.md) | 快速开始、Docker、环境变量、全局代理、WebUI、安全、curl 自测、已知限制 |
| [API 契约（总览）](docs/contracts/api.md) | REST 入口、响应/错误约定、Work 结构 |
| [订阅来源契约](docs/contracts/subscriptions.md) | Pixiv / Kemono·Pawchive 列表/详情/保存/修复任务、阶段与错误码 |
| [变更记录](docs/changelog.md) | 近期版本记录与历史实现说明 |
| [验收证据](docs/evidence.md) | R61.9/R61.10 的脱敏实测数据、截图/证据索引与结果 |
| [移动端接入规格（Remote-only）](docs/mobile-client-api.md) | 手机客户端功能范围、连接/Profile、完整接口清单、数据模型、错误码与流程 |

> 契约改动必须**同一提交**更新对应契约文档与测试；不再把长篇历史/用法堆回本 README。

## 开发检查（零依赖）

```bash
npm test        # node --test：test/**/*.test.mjs
npm run lint    # node --check 所有 server/lib/public/scripts/test JS
```

`package.json` 无运行时或测试依赖；测试使用 Node 内置 `node:test`（Node 22+）。新增回归优先放 `test/`，不要只留在个人 `.artifacts/`。

## 许可

项目按 GPL-3.0 发布，详见 [LICENSE](LICENSE)。
