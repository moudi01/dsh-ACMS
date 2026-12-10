# 独立宿主与文件核验节点

独立宿主使用 Node.js 24、ACMS 数据库和调度器。它与执行节点是两个独立的 OS 进程。首版支持 Windows 和 Linux 上的单机、单用户、本地文件系统部署。节点登记 `workspace.file-sha256` 能力，核验配置中指定的一个普通项目文件。节点不运行项目程序、外部模型、Shell 或 Git 检查。其他模型与能力可通过现有 DSH 插件使用。

## 初始化

在仓库或已解包的软件包根目录运行下列命令。新建一个独立的空数据目录，Windows 只授权本机操作者以及必需的系统账户。Linux 使用当前用户拥有的 0700 目录。新建安装需要支持硬链接和 SQLite 本机文件锁的文件系统，例如 NTFS 或 ext4。项目源目录与数据目录须相互独立，项目根目录中需有配置的文件。公司令牌、节点凭据边界与进程锁均依赖同一受信本机操作系统用户和本地 SQLite 文件锁。

以下配置示例使用 Linux 绝对路径。Windows 将两个目录替换为 JSON 格式的 Windows 绝对路径，例如 `"D:\\lab\\standalone-data"`。把配置保存在数据目录之外，例如 `/home/alice/acms-config.json`。

```json
{
  "dataDir": "/home/alice/acms-state",
  "projectRoot": "/home/alice/verification-project",
  "inputFile": "evidence.bin",
  "nodeId": "local-sha256"
}
```

```console
node scripts/acms-standalone.mjs init --config /home/alice/acms-config.json
node scripts/acms-standalone.mjs host --config /home/alice/acms-config.json
```

在另一个终端启动节点。

```console
node scripts/acms-standalone.mjs node --config /home/alice/acms-config.json
```

`init` 返回 `projectId`、`templateId`、`ruleId`、`credentialFile` 和 `discoveryFile`。相同配置可重复初始化并沿用已有凭据。首次初始化意外中断后可在原目录重试；初始化器核对未完成数据库与凭据文件的身份，保留其他数据。已有 DSH 数据库不能用于此入口。宿主先取得调度器租约，再在回环接口监听动态端口，并将 v1 `baseUrl` 写入发现文件。节点独占本地执行锁，持久登记节点 ID、能力和会话身份。同一安装同时最多运行一个宿主、一个节点。

拥有数据目录权限的本机管理者可通过 `members` 命令邀请独立身份，并按项目授予查看、操作和审批权限。成员工作台与回环 API 共用监听端口，可从发现文件定位。[项目成员管理](project-members.md)

## 提交和领取

从发现文件读取 `baseUrl`，从凭据文件读取 Bearer 令牌。向 `<baseUrl>/bridge/events` POST 下列 JSON，同时设置 `Content-Type: application/json` 和 `Authorization: Bearer <令牌>`。

```json
{
  "ruleId": "<init 返回的 ruleId>",
  "eventId": "verify-build-104",
  "type": "workspace.file-sha256",
  "title": "核验构建样本",
  "description": "计算配置文件的 SHA-256 并留存原始字节"
}
```

响应中的 `value.goalId` 对应新建的目标。同一事件重放返回原目标。入站规则固定授权项目、模板及验收条件。该固定流程先走普通 ACMS 规划和角色授权，再由执行节点领取同一目标下的工作，按任务代次、合同版本、运行身份和授权状态复核。工作节点只读取调度器建立的独立工作区中指定文件，不跟随符号链接或硬链接。文件最多 16 MiB，同时受公司产物大小上限约束。核验结果含原始字节的 SHA-256 和文件大小，常规 ACMS 产物采集入库后再次核对归档内容。获取 `GET <baseUrl>/goals/<goalId>` 可查看目标、任务和产物，其他只读及目标控制端点见[外部代理 API](agent-api.md)。

## 处理缺少输入

若节点无法读取配置文件，任务会暂停并产生待答问题。通过 `GET <baseUrl>/blockers?goalId=<目标 ID>` 读取问题及版本。在 `<dataDir>/workspaces/<taskId>/<inputFile>` 恢复本次任务的普通文件，再向 `<baseUrl>/interactions/<问题 ID>/answer` POST `{"requestId":"repair-input-104","expectedRevision":<问题版本>,"answer":"已恢复隔离副本中的核验文件"}`。已有任务继续使用自己的副本。项目源目录中的文件影响后续创建的副本。操作员凭据可回复本凭据目标的待答问题。

## 停止和恢复

向 `<baseUrl>/goals/<goalId>/cancel` POST `{"requestId":"cancel-build-104","expectedRevision":<当前目标版本>,"reason":"停止此次核验"}`。宿主和节点也可分别通过下列命令优雅停止。可在相同配置下重新运行 `host` 或 `node`。

```console
node scripts/acms-standalone.mjs stop-node --config /home/alice/acms-config.json
node scripts/acms-standalone.mjs stop-host --config /home/alice/acms-config.json
```

尚未领取的工作可在数据库事务内取消。已领取工作收到停止请求后关闭文件句柄，再持久化匹配此执行身份的清理回执。断连、失去心跳或仅有 PID 都不会释放已领取的执行槽。权威终态缺失时，任务进入待核对。节点重启并取得同一 OS 文件锁后，能够证明旧执行已无法继续。节点只读文件，既不派生子进程也不向其他系统提交操作，因此可以为旧会话中断的读取发布停止回执。已持久化完成回执的工作不会再次被领取。宿主重启后读取原回执，未取消的中断任务可由调度器按原合同重新尝试。身份不匹配或回执损坏时，保留占用并核查数据目录与存储完整性。

该协议只支持上述封闭能力和同机本地磁盘。远程多用户、网络挂载的执行锁及通用命令执行需要不同的授权与清理证据。隔离回归使用 `node --test test/standalone-node.test.js`，覆盖跨进程领取、真实文件摘要、取消、节点失联、宿主意外退出及重启后按原身份恢复。
