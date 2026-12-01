# 验证方法与范围

开发环境为 Windows、Node.js 24、DSH 0.2.1-rc.5、Codex app-server 0.166.0 和本机 Chrome。

## 2026-11-06 本地验证

核心及运行库测试 128 项全部通过；语法检查、客户端构建、安装脚本语法解析、包内容检查通过。主界面、首次使用和层级/配对 UI 测试通过。未启动真实模型、未部署到运行中的 DSH。

## 自动化验证

```powershell
npm ci
npm run check
npm run check:docs
npm test
npm run build
npm run test:ui
npm run test:usability
npm run test:structure
npm run test:graph-ui
npm run test:pairing-ui
npm run test:budget-ui
```

核心测试覆盖权限、幂等命令、任务依赖、独立审查、返工、并发与预算、工作区隔离、Git 集成、进程清理和重启恢复。Codex 运行库测试使用本地模拟 app-server 验证初始化、会话续接、即时消息、错误返回、租约及子进程回收。

文档一致性检查（`scripts/docs-consistency.mjs`）验证安装/卸载命令参数与脚本声明一致、文档引用的脚本存在、相对链接有效，并确认运行说明分别描述暂停公司、恢复调度、单任务暂停和停止在途执行。Issue #10 的提交版本、日期与模拟/真实范围记录见 [issue #10 验证记录](issue-10-verification.md)。

依赖图范围投影（`test/graph.test.js`、`scripts/graph-isolation-ui-test.mjs`）使用两个项目、各自多个目标的静态夹具，验证默认聚焦、项目/目标分区与计数、折叠状态跨数据刷新保留、隐藏前置任务的可展开占位、空范围与深链接范围；并断言筛选与折叠不修改任务状态或依赖，模型调用为 0。

UI 测试使用实际构建的客户端和临时服务模拟 DSH 通道，覆盖导航、模型选择、外部配对、手动检测、任务操作和阻塞回复。测试使用模拟执行器，不调用真实模型。截图及报告保存在 `test-results/`；总览截图用于 README。

CI 在 Windows 上运行核心测试、构建和主要 UI 测试。测试结果证明对应本地契约的行为，不证明任意第三方运行入口已经连接成功。

通过测试的 CI 运行会生成 [安装候选包](release-package.md)。打包从已提交的源码和锁文件开始，另在临时目录解包、安装依赖并加载宿主、客户端及内部 Codex 运行库，同时检查解包后的 Codex CLI 能否启动并报告锁定版本。

## 实际环境验收

已提交的历史实测见 [第二轮迭代发布与验收报告](iteration-2-release-report.md)。安装前请按候选清单的提交核对 [各入口的模型验收与已知限制](release-package.md#模型验收与已知限制)。

离线安装、升级和配置回退使用 [隔离安装验收](release-package.md#离线-dsh-安装验收)。它通过实际 DSH CLI 核对候选注册与配置合成，使用独立临时 profile。

安装到独立 DSH profile 后，核对侧边栏加载、认证连接和任务执行。内部模型由用户手动点击连通性检测；外部模型先配对，再根据入口声明决定是否支持无工具检测。实际模型任务需要明确授权，并会使用所选账号的额度。

实际验收应记录模型、运行入口、任务产物、检查和审查结果。不得把其他执行入口的历史结果用于证明当前配置可用。公司数据库、认证、配对令牌和模型线程不提交到仓库。
