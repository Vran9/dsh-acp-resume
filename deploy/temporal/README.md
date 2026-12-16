# Temporal Server、独立 Worker 与 Work Agent 网关部署清单（本地新增，未部署 156）

本目录是 V3 任务书 V03/V11/V12/V24 要求的自托管 Temporal 服务、独立 Node Worker 与 Work Agent ACP 网关部署清单。**当前已通过本地编译、单测与官方 `@temporalio/testing` 本地 Temporal 测试 Server 集成验证；未应用到任何集群、未构建推送镜像、未连接 156。**

## 文件

| 文件 | 用途 |
| --- | --- |
| `temporal-mysql.yaml` | 独立 MySQL 8 持久化/可见性存储（Secret + init ConfigMap + Service + StatefulSet + 10Gi PVC），创建 `temporal` 与 `temporal_visibility` 两个库 |
| `temporal-server.yaml` | 自托管 Temporal Server（`temporalio/auto-setup:1.28.0`）与 `temporal-frontend:7233` Service |
| `temporal-ui.yaml` | 可选 Temporal Web UI（`temporalio/ui:2.34.0`） |
| `worker.yaml` | 独立 `dsh-acp-execution-worker` Deployment（消费 `orchestration-execution` 队列；上报 AD V3 事件） |
| `work-agent-gateway.yaml` | Work Agent gateway Deployment + Service（8090）+ 1Gi PVC（持久每次调用状态，实现 query-before-invoke） |
| `../../temporal-worker/Dockerfile` | Worker/gateway 镜像构建；在 dsh-acp-resume 根目录执行 `docker build -f temporal-worker/Dockerfile -t <registry>/dsh-acp-execution-worker:<tag> .` |

## 应用前必须替换的占位值

1. `temporal-mysql.yaml` 中 `MYSQL_ROOT_PASSWORD` / `MYSQL_PASSWORD` 的 `CHANGE_ME_*` 占位值（建议改为已有 Secret 引用）。
2. `worker.yaml` 与 `work-agent-gateway.yaml` 中镜像 tag `dsh-acp-execution-worker:v3-local`、`AD_DISPATCH_EXECUTION_EVENTS_URL`（实际 AD 地址/端口）。
3. `work-agent-gateway.yaml` 默认按 `ws://acp-{role}.work.svc.cluster.local:9000/acp` 解析角色；若角色 Service 名不同，通过 `WORK_AGENT_ENDPOINTS` JSON 覆盖；`ACP_WS_TOKEN`/`WORK_AGENT_GATEWAY_TOKEN` 引用 `temporal-worker-credentials` Secret（按环境创建）。
4. DSH 插件所在 `agent-autoloop` 的 `dsh-host` 容器需配置 `TEMPORAL_ADDRESS`/`TEMPORAL_NAMESPACE`/`TEMPORAL_TASK_QUEUE`（见 `agent-autoloop/deploy/autoloop.yaml` 注释）并安装 `dsh-acp-resume` 新依赖 `@temporalio/client@1.28.0`。
5. 如集群已有独立 MySQL 8 实例，可移除 `temporal-mysql.yaml` 并在 `temporal-server.yaml` 的 `MYSQL_SEEDS`、`MYSQL_USER`、`MYSQL_PWD` 指向该实例，并确保存在 `temporal` / `temporal_visibility` 两个库及建表权限；**不得复用 AD 的业务 MySQL 单池作为引擎库**。若改用 PostgreSQL/Cassandra，可切换 `DB`/`*_SEEDS` 环境变量并替换存储清单。

## 建议应用顺序（仅在隔离环境执行）

```bash
kubectl apply -f temporal-mysql.yaml
kubectl apply -f temporal-server.yaml
kubectl apply -f temporal-ui.yaml        # 可选
kubectl rollout status deployment/temporal-server -n work
# 构建并推送 worker/gateway 镜像后：
kubectl apply -f work-agent-gateway.yaml
kubectl apply -f worker.yaml
kubectl rollout status deployment/work-agent-gateway -n work
kubectl rollout status deployment/temporal-execution-worker -n work
```

## 开关、回退与边界

- `AD_DISPATCH_EXECUTION_V2_ENABLED` 仍默认 `false`；Temporal 服务存在但未配置/未打开开关时不会接收新模板运行。
- 回退：先停止新派发（关闭 V2 开关），保留在途 Temporal 运行/workflow 历史、执行库记录与 gateway PVC；确认无在途运行后再 `kubectl scale deployment temporal-execution-worker work-agent-gateway --replicas=0`，旧 legacy 路由继续。
- 已验证（本地）：`temporal-worker` TypeScript 编译、11 项测试（含 3 项真实 Temporal 测试 Server 集成：并行 call_id/受阻等待恢复、稳定 Workflow 重复 start 接回、阻断态定向 rework 闭包）、Workflow bundle 打包、gateway ACP WebSocket/managed/unknown 测试、k8s YAML 解析校验、DSH 插件 Temporal bridge 5 项测试。
- **未验证**：实际 `docker build`/镜像推送、`kubectl apply`、Temporal Server + MySQL 8 集群启动/持久化/多副本可见性；托管专家签名绑定生产自动签发注入；未在 156 验证。
- 版本矩阵记录见 `../../temporal-worker/VERSIONS.md`。
