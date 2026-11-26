# 取消锁存：状态机、可达恢复通道与已锁账本的离线修复

日期：2026-11-26。对应上游 issue `Minglink/dsh-infinite-gen-5#40`。本文件描述修正后的取消锁存语义、默认 Core 8 下的恢复路径，以及**已经停在锁存里的旧账本**如何在不破坏 `projects.json` 结构的前提下解开。

## 1. 锁存是什么

`DelegationControl` 在每个根的单一持久账本（`<projectRoot>/delegation-control/projects.json`）里保存一份 `control`：

```json
{ "generation": 0, "cancelledGeneration": null, "cancelReason": null, "cancelAcceptedAt": null }
```

- `cancelledGeneration !== null && cancelledGeneration >= generation` 即“锁存生效”。
- 生效期间，`admitOperation()` 与 `charge()` 拒绝除清理与豁免控制面以外的全部派发（`IG5_CANCELLED_BEFORE_DISPATCH`）。
- 解除只有一条：`resumeControlGeneration()`，且来源必须是显式恢复（`explicit-human-resume` / `host-goal-resume` / `host-goal-create`）。普通人类文本消息刻意不解锁。

## 2. 置位条件（修正后）

| 事件 | 旧行为 | 现在 |
|---|---|---|
| 根会话 `turn/end` aborted(user) | 无条件置位 | **仅当账本内有未结算在途工作**（`admitted`/`dispatching`/`effect-unknown` 操作，或 `active`/`unknown` 清理预留）才置位；空闲根不置位 |
| 子智能体 `turn/end` aborted(parent) | 按血缘归到根 → 锁死根 | 不置位根（父级中止子运行不是根人类停止；被中止的子派发由自己的 abort 信号在派发控制点结算） |
| `goal/change` `pause` / `clear` | 置位 | 不置位（暂停轮次与删除目标都不是取消派发） |
| `goal/change` `resume` / `create` | 解锁 | 解锁（不变） |
| `ig5_workspace{root-control:cancel}` | 置位 | 置位（显式取消，不变） |

理由：锁存的意义是“拦住刚才被停掉的那批工作”。没有在途工作时置位不保护任何东西，只会把整条业务面按死，而用户在下一轮人类消息里给出的新指令本应拥有新的授权。

## 3. 恢复通道（默认 Core 8 下可达）

锁存生效时，下列调用**永不被拒绝，也不消耗业务预算**：

| 调用 | 作用 |
|---|---|
| `ig5_profile{}` / `ig5_profile{engine}` | 只读状态（纯读取参数） |
| `ig5_profile{toolset:"full"}` | 注册 `ig5_workspace`（恢复通道第一步） |
| `ig5_profile{collaboration}` | 共享预算读写 |
| `ig5_workspace{workspace:{action:"root-control",root:{controlAction:"cancel"\|"resume"}}}` | 显式取消 / 恢复 |
| 人类手打的 `/ig5 status` 等只读斜杠命令 | 人类自身授权，不属于模型派发 |

解锁动作要求“根智能体 + 当前轮有直接人类输入”（`RESUME_REQUIRES_DIRECT_HUMAN`），这是刻意保留的：不能让子智能体或模型自行解锁。

推荐顺序：

1. `ig5_doctor{operation:"session"}` — 看 `control.cancelled`、`cancelReason`、`cancelAcceptedAt`、`inFlight`、`resumeAction`。
2. `ig5_profile{toolset:"full"}` — 注册 `ig5_workspace`（`activeTools` 里应出现它）。
3. `ig5_workspace{workspace:{action:"root-control",root:{controlAction:"resume"}}}` — `generation` +1，`cancelledGeneration` 归 `null`。
4. 业务工具恢复。

注意：`/ig5 toolset full` 与 `ig5_profile{toolset:"full"}` 等价，但**只切工具面不解锁**；第 3 步必须真的发出一次工具调用。

## 4. 已锁旧账本的离线修复

若某个账本已经停在锁存里（旧版本留下的状态），不必重启重装，按下面做，走插件自带的存储层（`ProjectStore.updateInvestigationRecords()`：`_acquireLock` → 原子 rename → `_releaseLock`，并自动过 `validateControl`）：

1. 关闭全部 DSH 进程（`projects.lock` 是目录型事务锁）。
2. 备份 `projects.json` 与整个 `delegation-control` 目录（字节级两份）。
3. 找到 `rootId` 等于被锁会话的那条记录，把 `control.cancelledGeneration`、`cancelReason`、`cancelAcceptedAt` 置 `null`；`generation` 保持不变。
4. 重启 DSH，用 `ig5_doctor{operation:"session"}` 核对 `control.cancelled === false`。

禁止手写整个 JSON：`operations`/`compactedOperations`/`stepLocks`/`cleanupReservations` 与 `budget` 的校验是一体的，绕开存储层容易造成 `DELEGATION_STORE_CORRUPT`。

## 5. `projects.lock` 墓碑

每次写操作都会把旧锁重命名为 `.projects-stale-lock-<nonce>`（刻意保留，防止延迟竞争者把新锁搬走）。旧实现没有清理，单目录可累积两万多个目录。现在：在持有锁的情况下做有界清理——实例首次写入即触发，之后每 64 次写入再触发一次；只删「保留最新 32 个之外、且 mtime 超过 1 小时」的墓碑，年轻墓碑与其竞争窗口一律原样保留。长期运行的进程因此稳定在 ~32 个墓碑量级，而不是随写次数增长。

## 6. 测试

`scripts/test_delegation_control.mjs` 新增：

- 锁存拒绝业务派发、但恢复通道四步全部可达；错误对象携带 `rootId`/`cancelAcceptedAt`/`resumeHint`。
- 控制面豁免不吃业务预算，裸 `ig5_profile` 仍然计费；预算耗尽时 `root-control` 仍可达。
- 空闲根不置位；有在途工作才置位。
- `ig5_doctor{operation:"session"}` 输出 `control.cancelled`/`inFlight`/`resumeAction`。
- 宿主事件层：空闲根停止不置位、`pause`/`clear` 不置位、子智能体中止不置位根、`resume` 解锁。

`scripts/test_project_store.mjs` 新增墓碑上界用例（旧的被清、年轻的保留、活锁不受影响）。
