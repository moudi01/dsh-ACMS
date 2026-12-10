# ACMS 安装候选包

在 GitHub Actions 中打开通过的 **ACMS validation** 运行，下载 `acms-release-<提交>-<运行尝试>` 产物。也可在本地检出需要的提交，并使用 Node.js 24、npm、Git 和 `tar` 运行 `npm run package:release`。脚本从 Git 的 `HEAD` 解出源码，在临时目录用 `npm ci` 安装锁定依赖并构建客户端。验证通过的产物写入 `dist/release/` 下的新目录。

产物目录中有 ACMS 的 `.tgz`、与该提交对应的 `package-lock.json` 和 `release-manifest.json`。清单记录提交、CI 运行及尝试编号、构建机平台和 Node.js/npm 版本。Node.js 和 DSH 范围取自包定义。校验包含解包后的依赖安装、宿主与运行库入口导入、客户端模块注册以及许可证文件检查。打包脚本会运行解包目录中的 `codex --version`，核对并记录实际启动器报告的版本。

清单的 `releaseNotesInPackage` 指向解包后以 `package/` 为根的本说明。请用 `commit` 标识手中的候选。CI 构建可通过 `workflow.url` 查看该次测试结果，本地打包时 `workflow` 为 `null`。

## 本版本许可

所有者确认本版本原始 ACMS 代码沿用私有许可。解包后的根包声明 `license: "UNLICENSED"` 和 `private: true`，内置的 `@acms/codex-runtime` 声明 MIT。打包时核对这三项声明，以及解包后的许可文件与候选提交中的文件是否一致。清单中的 `package` 和 `bundledRuntime` 记录两个包的许可信息。[根许可证](../LICENSE) · [运行库 MIT 许可证](../packages/codex-runtime/LICENSE) · [第三方许可说明](../THIRD_PARTY_NOTICES.md)

## 模型验收与已知限制

2026-11-08 结项的第二轮发布对应提交 `e53ba09dd8ad9bcef49be1b95b0cfe643a251df2`。在真实安装宿主的隔离实例中，工作台关闭时通过 agent 接口提交目标，规划与执行实际选用了 DeepSeek flash。交付的 `result.txt` 含人工回复提供的标记。独立审查退回后，负责人协调原作者返工，独立复审通过。报告列出了冻结产物哈希和两次审查编号，未逐项记录配对协议或模型思考深度。[第二轮迭代发布与验收报告](iteration-2-release-report.md)

| 当前候选的入口 | Windows CI 及打包检查的范围 | 真实账号验收 |
| --- | --- | --- |
| DSH 内部模型 | 使用测试提供方核对模型选择与授权 | 待在候选提交上验证 |
| 配对的普通 runner | 用本地测试进程验证配对、派工及运行结果 | 待指定 runner 和模型实测 |
| 配对的 Codex app-server | 模拟 app-server 验证会话协议与清理，解包后实际运行锁定 CLI 的 `--version` | 待指定模型及思考深度实测 |

上述入口均待在独立 profile 中核对真实文件、宿主检查、独立审查、返工与复审，以及适用的 Git 集成。还需实测取消、超时、正常或异常宿主重启，以及任务、审查与独立聊天的上下文隔离。支持无工具检测的入口须验证工具确实禁用，其余入口应保持检测禁用。后续报告按候选提交记录 DSH/CLI 版本、所选模型和思考深度、实际返回元数据、产物哈希及结果。[真实模型验收跟踪 #4](https://github.com/moudi01/dsh-ACMS/issues/4)

单独的离线安装验收有一份已完成的记录，使用 DSH `0.2.1-rc.5` 在提交 `7b0922098cb2` 和 `4f98c37a885b` 的候选间验证配置注册、升级和回退。该记录适用于这两个安装包。对手中的候选可按下文复验。[历史离线安装记录 #113](https://github.com/moudi01/dsh-ACMS/pull/113)

## 校验与解包

在包含这三个文件的目录中，校验并解包到新的目录。

```powershell
$manifest = Get-Content -LiteralPath .\release-manifest.json -Raw | ConvertFrom-Json
foreach ($file in $manifest.files) {
    $hash = (Get-FileHash -LiteralPath $file.name -Algorithm SHA256).Hash
    if ($hash -ine $file.sha256) { throw "SHA-256 mismatch for $($file.name)" }
}
$archive = ($manifest.files | Where-Object { $_.name.EndsWith('.tgz') }).name
if (Test-Path -LiteralPath .\package) { throw 'Extract in a directory without an existing package folder.' }
tar -xzf $archive
if ($LASTEXITCODE -ne 0) { throw 'Archive extraction failed.' }
Copy-Item -LiteralPath .\package-lock.json -Destination .\package\package-lock.json
Set-Location .\package
npm ci --include=optional
```

依赖安装成功后，可按 [快速开始](../README.md#快速开始) 使用包内的安装脚本注册到已初始化的 DSH profile。构建阶段在临时目录用模拟模块加载器校验客户端入口。

## 离线 DSH 安装验收

准备来自两个不同提交的本地候选目录，每个目录包含归档、锁文件及清单。使用装有 DSH CLI 的 Windows、Node.js 24、PowerShell 7 和已填充的 npm 缓存，在项目目录运行以下命令。候选来自本仓库的打包命令或可信 CI 产物。

```powershell
pwsh -File .\scripts\verify-release-install.ps1 `
  -DshCommand 'D:\dsh\resources\runtime\cli\bin\dsh.cmd' `
  -PreviousCandidate 'D:\releases\previous' `
  -Candidate 'D:\releases\candidate'
```

验收用独立的临时 DSH_HOME，从内置 `web` 模板创建 profile。脚本校验两个候选的哈希并离线安装锁定依赖，再通过真实 DSH `plugin add`、`plugin remove` 和 `--dump-config` 核对首次安装、重复安装、候选切换及卸载。卸载以 profile 注销和合成配置为准。pnpm 可能保留未挂载的本地链接。通过临时数据库中的执行状态记录核对部署门禁，再构建版本化宿主、验证入口并从配置备份回退。验收核对原有非 ACMS 配置、数据库及样例交付文件。结果记录候选提交、归档哈希和工具版本，临时 profile 在结束时清理。

验收覆盖实际 CLI 注册及配置合成。宿主挂载、侧边栏、认证连接和模型执行由 [实际环境验收](validation.md#实际环境验收) 跟踪。

## 数据与配置兼容

本版宿主使用 SQLite schema 2，可在首次打开 schema 1 数据库时迁移到 2。升级前先核对目标版本、确认执行和 Git 集成已经清理，停止宿主并保存完整数据与 profile 备份。安装和升级会核对所涉及目录的在途状态，发布入口前再次核对。宿主启动时检查数据库 schema。[数据库迁移说明](agent-api.md) · [备份及升级检查清单](iteration-1-release-checklist.md)

回退入口前需确认旧宿主支持当前数据库中的目标、任务和运行记录，以及当前 profile 的配置。相同的 schema 编号只能说明存储结构版本。旧宿主只读取 schema 1，或无法处理升级后新产生的业务状态时，应使用与旧版本匹配的升级前数据和配置备份，另行保留升级后的数据。[宿主入口回退](operations.md) · [备份恢复流程](operations.md#备份恢复与保留)

## 安装失败后的入口恢复

安装和卸载在同一 profile 内串行。对同一本地包和数据目录重复执行已完成的安装时，脚本保留当前宿主入口，包括已启用的版本化宿主。其他安装根据 DSH 合成配置核对当前运行目录，并在注册和发布期间对涉及的既有数据库执行部署空闲检查。

安装脚本先准备数据目录与备份，在注册候选前记录配置的原始状态和发布目标。若进程在注册后、配置发布前退出，用同一候选和数据目录重新执行安装。原始配置字节仍匹配时，脚本再次执行部署空闲检查，并打印中断前的注册备份路径。目标配置已落盘时，脚本清理待发布记录。若当前配置与两者均不匹配（例如后来部署了版本化宿主），脚本报告冲突并保留当前配置及记录。

遇到冲突时，用 `--dump-config` 核对当前宿主和数据目录，并将当前包注册与报错所示的旧注册备份对照。如果确认要保留已经生效的配置和包注册，在相关安装和卸载结束后将报错中列出的待发布记录移到 profile 外保存。需要回退时，使用同一次安装的配置和注册备份。注册或发布报错时，脚本尝试使用离线缓存恢复原 ACMS 包入口。对本地链接候选，先保留旧解包目录，直到新配置验收通过。

如果原包已移除、缓存缺失或 DSH 拒绝恢复，报错会给出 `<dataDir>/install-backups/package-<编号>.json`。停止对应 profile，查看备份中 `dependencies.dsh-acms` 的原来源。使用 DSH 的插件命令恢复该包或取消新增注册，并通过 `--dump-config` 核对入口与 `dataDir`。如需恢复原 ACMS 配置，用同编号的 `profile-<编号>.yml` 核对旧配置块，保留当前其他插件的修改。
