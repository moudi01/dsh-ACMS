# 项目成员工作台

本机既有的 DSH 面板继续使用所有者身份。所有者打开「外部接入 → 项目成员」，填写姓名，勾选一个或多个项目的权限，然后创建邀请码。在这里也可以保存权限、移除成员，或重置该成员的全部密钥并重新邀请。管理操作会保留既有事件和审批记录。

| 项目权限 | 可以办理的事项 |
| --- | --- |
| 查看 | 查看该项目的目标、任务、待决问题、计划、产物和最近 100 条目标事件，下载已记录的产物。 |
| 操作 | 包含查看。创建目标、暂停或恢复目标和任务、回复待决问题。创建目标遵循项目门禁；运行额度、模型、执行命令及项目设置由所有者管理。 |
| 审批 | 包含查看。批准、拒绝或退回指定版本的计划或交付。操作与审批可分别授予。 |

## 加入与登录

使用所有者页面显示的成员工作台地址。邀请码应私下传递，24 小时内可兑换一次。首次加入后，成员工作台显示个人登录密钥，需自行保存；后续登录用它换取 12 小时会话。退出会撤销当前会话。所有者移除成员或重置密钥时，已有登录密钥、会话和委托同时失效。后续请求即时使用最新项目权限，已下载到成员设备的文件由成员自行保管。

成员网页由部署的独立回环监听器提供，地址写作 `http://127.0.0.1:端口/members/`。当前端口从所有者页面或此实例数据目录的 `agent-api.json` 的 `baseUrl` 可查。宿主重启后查看新地址。设备分开时可通过已有 SSH 配置仅转发这个回环端口，例如 `ssh -N -L 17656:127.0.0.1:成员端口 user@host`，然后在成员设备访问 `http://127.0.0.1:17656/members/`。部署者保管所有者面板、服务账户及数据目录。这个示例需要既有的 SSH 服务和独立的受限转发权限。

## 独立宿主的本机管理

使用独立宿主配置的本机管理者可运行 `node scripts/acms-standalone.mjs members --config /绝对路径/config.json` 查看成员编号、授权与记录版本。带上 `--input /绝对路径/request.json` 可管理成员。例如在私有配置目录创建以下管理请求文件。

```json
{"action":"invite","name":"样本成员","requestId":"invite-sample-001","grants":[{"projectId":"<初始化给出的项目编号>","permissions":["view","operate"]}]}
```

创建或重新邀请时，标准输出的一次性 `invite` 由本机管理者私下保存和交付。更新现有授权时使用 `action: update`、`memberId`、当前 `revision`、完整 `grants` 和新的 `requestId`。移除和重置使用 `remove` 或 `reinvite`，带相同成员及版本字段。成员通过同一独立工作台登录。该宿主在注册项目中创建目标时固定使用安装时的 SHA-256 文件核验模板。节点执行范围和操作系统账户要求见[独立宿主与文件核验节点](standalone.md)。

## 成员 API

网页与脚本共用成员监听器的 `/members/api`。POST 发送 JSON。凭证只放在登录请求体或 `Authorization: Bearer …` 请求头，不放入 URL。

| 请求 | 内容或返回 |
| --- | --- |
| POST，`action: accept` 或 `login` | `key` 传一次性邀请码或个人登录密钥。返回 `session`、`member`；首次兑换还返回 `loginKey`。 |
| GET | 返回当前身份、可访问项目与权限。带 `projectId` 获取此项目的工作台数据。 |
| GET，`artifactId` | 检查项目授权和落库的产物哈希后下载原始字节。 |
| POST，`action: command` | `name`、`args` 和稳定的 `requestId`。支持 `goal.create`、`goal.pause/resume`、`task.pause/resume`、`interaction.answer`、`plan.approval.decide`、`goal.candidate_merge.approve/reject/revise`。读工作台取得当前版本，重试同一操作时重用请求编号。 |
| POST，`action: preview` | 提供 `goalId`、当前候选的 `version` 和 `deliveryHash`、`basisRef` 及 `targetMode`（new/checkout/bare）。核对目标、基准 HEAD、变更与检查后，按该预览的编号、指纹、候选和目标版本提交决定及理由。 |
| POST，`action: delegate` 或 `revokeDelegate` | 成员本人可以签发七天内有效的项目委托，填写 `projectId` 与 `permission`（view/operate）；撤销传 `id`。委托密钥在同一成员 API 使用，并受签发权限和最新成员授权共同限制。 |
| POST，`action: logout` | 撤销当前成员会话。 |

项目事件中的 `actor.kind` 区别人类成员（member）、所有者（owner）、外部代理（user-agent）、执行角色（agent）与调度器（system）。代表成员操作的代理另外带有 `onBehalfOf.kind=member` 和对应成员编号。旧数据保留其原有所有者身份。
