# Temporal Worker / Gateway 版本与兼容性矩阵（本地核对 2026-12-17）

| 组件 | 本地声明版本 | 说明 |
| --- | --- | --- |
| `@temporalio/client` / `worker` / `workflow` / `activity` / `common` | 1.28.0 | `package-lock.json` 锁定；`npm run build`、`npm test`（11 项，含 3 项真实 Temporal 测试 Server 集成）与 `bundleWorkflowCode` 本地通过 |
| `@temporalio/testing`（dev） | ^1.28.0 | 本地测试启动官方 Temporal 测试 Server |
| `ws` / `@types/ws` | ^8.23.3 / ^8.18.2 | Work Agent gateway 的 ACP over WebSocket 客户端/测试服务 |
| TypeScript | ^5.7.2 | 已解析进 lockfile |
| Node.js Worker 镜像 | `node:22-bookworm-slim` | Dockerfile 声明，本地未构建镜像 |
| Temporal Server（清单） | `temporalio/auto-setup:1.28.0` | k8s 清单声明；本地用同版本 SDK 测试 Server 验证，未启动清单容器 |
| Temporal UI（可选） | `temporalio/ui:2.34.0` | k8s 清单声明；本地未启动 |
| Engine DB（清单） | `mysql:8.4` | 独立 MySQL 8 StatefulSet + PVC（`temporal` / `temporal_visibility` 两库）；本地未启动 |
| Task Queue | `orchestration-execution` | Worker 与客户端默认值一致 |
| Work Agent gateway | 同 Worker 镜像（`node dist/work-agent-gateway.js`） | HTTP 8090，ACP WebSocket 端点模板 `ws://acp-{role}.work.svc.cluster.local:9000/acp` |

## 说明

- SDK 1.28.0 对应同版本自托管 Server 清单；Server/SDK 实际兼容性、数据库迁移、可见性查询与 ARM 镜像支持需在隔离集群验证后更新本表。
- 本机已运行官方 `@temporalio/testing` 本地 Temporal Server 的 Workflow/Worker/Activity/Gateway/ACP 集成测试；**未执行生产 k8s apply、MySQL 8 持久化集群与镜像构建**，不构成线上验收结论。
