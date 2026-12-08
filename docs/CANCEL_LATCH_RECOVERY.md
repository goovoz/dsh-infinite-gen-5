# 取消锁存：状态机、可达恢复通道与已锁账本的离线修复

适用：IG5 **v1.6.0 及以上 + fork 补丁 `ig5-cancel-latch-gating`**（2026-12-08 同步后）。
对应上游 issue `Minglink/dsh-infinite-gen-5#40`。

## 1. 锁存是什么

`DelegationControl` 在每个根的单一持久账本（`<projectRoot>/delegation-control/projects.json`）里保存一份 `control`：

```json
{ "generation": 0, "cancelledGeneration": null, "cancelReason": null, "cancelAcceptedAt": null }
```

- `cancelledGeneration !== null && cancelledGeneration >= generation` 即“锁存生效”。
- 生效期间，`admitOperation()` 与 `charge()` 拒绝除清理与豁免控制面以外的全部派发（`IG5_CANCELLED_BEFORE_DISPATCH`，错误文本带 `root=<rootId>`、`at=<cancelAcceptedAt>`）。
- 解除只有一条：`resumeControlGeneration()`，来源必须是显式恢复（`explicit-human-resume` / `host-goal-resume` / `host-goal-create`）。普通人类文本消息刻意不解锁。

## 2. 恢复通道（Core 8 可达，不需要切工具面）

| 调用 | 说明 |
|---|---|
| `ig5_profile{collaboration:{action:"resume"}}` | **主通道**，要求根会话 + 直接人类轮次（否则 `RESUME_REQUIRES_DIRECT_HUMAN`）；在豁免白名单内，不吃业务预算 |
| `ig5_profile{toolset:"full"}` | 纯工具面切换，同样豁免且不计费；之后可用 `ig5_workspace{root-control:resume}` |
| `ig5_workspace{workspace:{action:"root-control",root:{controlAction:"cancel"\|"resume"}}}` | 显式取消 / 恢复（需 full 工具面） |
| `/ig5 status` 等斜杠只读命令 | 人类手打，带 `ig5CommandPath:"slash-read"` 标记，不受锁存拦截 |
| `ig5_doctor{operation:"session"}` | 只读诊断，永远可用；`control` 段回 `cancelled`/`cancelReason`/`cancelAcceptedAt`/`inFlight` |

推荐顺序：

1. `ig5_doctor{operation:"session"}` — 看 `control.cancelled`、`cancelReason`、`cancelAcceptedAt`、`inFlight`、`recoveryActions`。
2. `ig5_profile{collaboration:{action:"resume"}}` — `generation` +1，`cancelledGeneration` 归 `null`。
3. 业务工具恢复。

## 3. 置位条件（fork 相对上游的收紧）

| 事件 | 上游 1.6.0 | fork（`ig5-cancel-latch-gating`） |
|---|---|---|
| 根会话 `turn/end` aborted(user) | `hasHistory`（任何历史操作/预算/根调查）非空即置位 | **仅当账本内有未结算在途工作**（`admitted`/`dispatching`/`effect-unknown`，或 `active`/`unknown` 清理预留）才置位 |
| 子智能体 `turn/end` aborted(parent) | 仍按血缘归到根 → 锁根 | 不置位根（父级权限；被中止的子派发由自身 abort 信号在派发控制点结算） |
| `goal/change` `pause` / `clear` | 置位 | 不置位（暂停轮次/删除目标都不是取消派发） |
| `goal/change` `resume` / `create` | 解锁 | 解锁（不变） |
| `ig5_workspace{root-control:cancel}` | 置位 | 置位（显式取消，不变） |

差异的实测意义：上游 `hasHistory` 判据下，**只要会话里成功跑过一次 IG5 工具**，之后任何一次空闲“停止”都会把整条业务面锁死；fork 判据下空闲停止不写账本（`revision` 不变）、不置锁。

## 4. 已锁旧账本的离线修复

若账本停在锁存里且不想依赖 resume 通道（例如宿主版本更旧），按下面做，走插件自带存储层（`ProjectStore.updateInvestigationRecords()`：`_acquireLock` → 原子 rename → `_releaseLock`，并自动过 `validateControl`）：

1. 关闭全部 DSH 进程（`projects.lock` 是目录型事务锁）。
2. 备份 `projects.json` 与整个 `delegation-control` 目录（字节级两份）。
3. 找到 `rootId` 等于被锁会话的那条记录，把 `control.cancelledGeneration`、`cancelReason`、`cancelAcceptedAt` 置 `null`；`generation` 保持不变。
4. 重启 DSH，用 `ig5_doctor{operation:"session"}` 核对 `control.cancelled === false`。

禁止手写整个 JSON：`operations`/`compactedOperations`/`stepLocks`/`cleanupReservations` 与 `budget` 的校验是一体的，绕开存储层容易造成 `DELEGATION_STORE_CORRUPT`。

## 5. `projects.lock` 墓碑（fork 补丁 `ig5-lock-tombstone-prune`）

每次写操作都会把旧锁重命名为 `.projects-stale-lock-<nonce>`（刻意保留，防止延迟竞争者把新锁搬走）。上游没有清理机制，单目录可累积两万多个目录。fork 的清理策略：持有锁时执行，实例首次写入即触发、之后每 64 次写入再触发；只删「最新 32 个之外、且 mtime 超过 1 小时」的墓碑，年轻墓碑与其竞争窗口一律原样保留。

稳态是「最近一小时的写入速率 + 32」，不再跟随历史总量。

## 6. 测试

`scripts/test_delegation_control.mjs`：

- 锁存拒绝业务派发；错误文本带 `root=`/`at=` 且指向 `collaboration` resume；`ig5_profile{toolset}`、`ig5_workspace{root-control}`、`commandPath` 斜杠读在锁存期间仍可派发。
- 空闲根不置位；有在途工作才置位；子智能体中止不置位根；`pause`/`clear` 不置位；`resume` 解锁。
- `ig5_doctor{operation:"session"}` 回 `control.cancelled` 与 `control.inFlight`，`recoveryActions` 指向可达通道。

`scripts/test_managed_execution.mjs`：受管入口端到端（业务被拒 → 切 full → resume 生效，预算耗尽下同样可达）。
`scripts/test_project_store.mjs`：墓碑上界（旧的清、年轻的留、活锁不动、70 次写入后仍收敛）。
