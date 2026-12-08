# fork 补丁清单与退役记录

本仓库是 `Minglink/dsh-infinite-gen-5` 的 fork，`master` = 上游 `master` + 若干**带 `Fork-Patch:` trailer 的补丁提交**。
补丁是可识别、可脱离、可丢弃的一层：上游自己实现了同一能力，就把对应补丁退役（先打归档分支，可回滚）。

## 1. 现有补丁

| id | 提交主题 | 触碰文件 | 上游状态（2026-12-08 核对 v1.6.0） |
|---|---|---|---|
| `ig5-cancel-latch-gating` | 空闲中止不置位、子代理中止不锁根、pause/clear 不当作取消、斜杠只读命令不受锁存拦截 | `source/delegation_control.js`、`source/autonomy_host.js`、`source/delegation_execution.js`、`workflow.js`、`scripts/test_delegation_control.mjs`、`scripts/test_managed_execution.mjs`、`scripts/test_mcp_multihost.mjs`、`docs/AUTONOMOUS_REVERSE_ARCHITECTURE.md`、`docs/CANCEL_LATCH_RECOVERY.md` | **部分实现**：恢复通道（`ig5_profile{collaboration:{action:"resume"}}`）、纯 `toolset` 切换豁免、`diagnose().control`、错误带 `root=`/`at=` 已由上游 1.6.0 提供；**未实现**：在途判据（上游只有 `hasHistory` 粗判）、`parent` 中止跳过、`pause`/`clear` 不再置位、斜杠只读命令豁免 |
| `ig5-lock-tombstone-prune` | `.projects-stale-lock-*` 有界清理（首次写入 + 每 64 次写入，保留最新 32 个、1 小时内不删） | `source/project_store.js`、`scripts/test_project_store.mjs`、`docs/CANCEL_LATCH_RECOVERY.md` | **未实现**（上游 `_releaseLock()` 仍只 rename，无清理） |

## 2. 判定命令（跑在**上游代码**上，不是自己的树）

```bash
git fetch upstream --prune
git grep -c 'requireInFlight\|inFlightWork'    upstream/master -- '*.js'   # 0 => 在途判据未实现
git grep -c 'TOMBSTONE_KEEP\|_pruneTombstones' upstream/master -- '*.js'   # 0 => 墓碑清理未实现
git show upstream/master:source/autonomy_host.js | grep -n -A10 "event.type === 'turn/end'"
git show upstream/master:source/delegation_control.js | grep -n -A8 "isExemptControlCall ="
```

三态判定（`NEEDED` / `SUSPECT` / `IMPLEMENTED`）只用于决定「重放 / 人工复核 / 退役」：

- 强信号（函数名 + 行为）全在 → `IMPLEMENTED`，归档后退役。
- 只有部分痕迹 → `SUSPECT`，仍然重放，但人工看一眼再合并。
- 都没有 → `NEEDED`，`git rebase upstream/master` 重放。

## 3. 与上游测试的已知分歧（同步时先看这里）

上游 1.6.0 在 `scripts/test_mcp_multihost.mjs` 里写了 issue #40 的回归用例，第 2 步断言**「只要该会话有 IG5 历史，随后的空闲停止也要置锁」**。fork 的在途判据与之相反（历史不算在途），因此该步改为：

- 空闲停止（无在途工作）→ 不置锁，`ig5_status` 仍可用；
- 显式取消（`ig5_workspace{root-control:cancel}`）→ 置锁；
- 之后的 doctor / 非人类 resume 拒绝 / 直接人类 resume 解锁 / 业务恢复四段断言**原样保留**。

理由：上游判据下，goal 续轮里被停止的会话无法自行解锁（`resume` 需要直接人类轮次），等于把 #40 的死锁缩小到一个更窄的窗口；fork 的判据让「没在跑任何东西时按停止」变成零副作用。

## 4. 退役记录

| 日期 | 上游版本 | 退役的补丁片段 | 依据 |
|---|---|---|---|
| 2026-12-08 | v1.6.0 | 整个 `approval_gate: 默认放行写操作（自用部署免审批）` 补丁（fork 提交 `cee81d6` / `35dd950` / `c6fcc97`，含重写的 `scripts/test_approval_gate.mjs`） | 上游 1.6.0 新增 `resolveApprovalMode()`：默认 `auto` 直接把 14 个写/动态调试工具交给宿主派发、不发任何审批请求，`IG5_APPROVAL_MODE=strict` 可切回旧行为；上游 `scripts/test_approval_gate.mjs` 已含 “default full-auto mode dispatches all 14 write and dynamic-debug tools without prompting” 断言。归档分支 `fork-archive/approval-bypass-20261208` |
| 2026-12-08 | v1.6.0 | `ig5-cancel-latch-gating` 的四个片段：①`ig5_profile{toolset}` 豁免 ②`diagnose()` 的 `control` 段 ③错误文本补 `rootId`/`cancelAcceptedAt` ④`failCancelled()` 统一错误构造 | 上游 `delegation_control.js` 已有 `isPureToolsetSwitch` 豁免、`diagnose().control`、`root=…at=…` 错误文本与 `recoveryActions`；重复保留只会在同一行反复冲突 |
| 2026-12-08 | v1.6.0 | `ig5-cancel-latch-gating` 的「`ig5_profile{toolset}` 预算豁免」拆层 | 上游把纯 `toolset` 切换同时从计费与锁存中豁免，fork 的 `isBudgetExemptControlCall` 层不再需要 |

退役前的可回滚点：`git branch -f fork-archive/<patch-id>-<日期> <退役前 HEAD>` 并推送；恢复用 `git cherry-pick`。

**已知遗留（上游，未修）**：`auto` 模式下 `describeOperation()` 的显示上限判据仍在放行前执行，因此参数大到无法完整显示的写操作会被以「cannot be reviewed in full」拒绝——auto 模式并不显示参数，这条拒绝在此模式下没有意义。属上游 papercut，未在 fork 里加补丁；需要时是三行改动（把 auto 判定提到 `complete` 判据之前）。

## 5. 同步流程（每次上游发版）

```bash
git fetch upstream --prune
git log --oneline <base>..upstream/master            # 看上游动了什么
git checkout -b sync/<version> upstream/master
git checkout master -- <上游未改动、但补丁触碰的文件>   # 直接取回补丁版本
# 上游改动过的文件：把补丁片段手工重放到上游新代码上（见 §2 判定）
node --test scripts/test_delegation_control.mjs scripts/test_project_store.mjs scripts/test_managed_execution.mjs scripts/test_mcp_multihost.mjs
node tools/ci/run-gate.mjs                            # 与干净基线逐项对比失败集
git push --force-with-lease origin sync/<version>:master
```

冲突一律转人工，不硬来；`SUSPECT`/`UNKNOWN` 不自动退役。
