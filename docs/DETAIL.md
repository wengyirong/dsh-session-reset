# 会话重置（dsh-session-reset）

在每条**用户消息**的操作行加一个铅笔按钮（悬停提示「编辑」）。点击后**不弹对话框**：这条消息的气泡在会话区域里就地变成行内编辑框，预填这条消息的文字，底部提示「编辑后将保留此前的对话并重发；后续轮次改动的文件会回退，原会话归档」，右侧是「取消」与「发送」。修改后点「发送」，插件直接调用 DeepSeek Harness 自带的**会话分支（fork）**能力：

1. 以「这条用户输入所在轮次开始之前」为边界拉出一个新分支；
2. **把被丢弃轮次改动的文件回退到边界时的状态**；
3. 把修改后的文字作为新提示发到分支里，模型重新回答；
4. 把当前视图切到分支，并归档原会话——在侧栏里分支直接**取代**当前会话。

不新增多余页面：用户看到的就是同一个位置上的对话被替换成了「截至上一条回复的历史 + 修改后的新输入和新回复」。

## 原理

1. **找分叉点（宿主路由）**：`GET /plugins/dsh-session-reset/fork-point?sessionId=…&messageId=…`
   宿主在完整会话日志中找到这条 `user/message`（要求 `source.kind === 'user'`），向前找到开启该轮对话的 `turn/start`，返回它前一条事件的 seq 作为 `atSeq`。这样切点落在**完整已结束的轮次之后**，而不是某个 `assistant/message` 上：宿主 `buildForkSeed` 只在切点仍处于未结束的轮次内时才补合成收尾（`step/end`、`turn/end {kind:'forked'}`），切在轮次开始之前就不会产生合成轮次，也就不会在接缝处多出一条空的「已完成，用时 x 秒」。若 `turn/start` 前面没有任何事件（会话第一条就是该轮），返回 `fork-unavailable`；找不到 `turn/start` 时回退到最近的 `turn/end`，再回退到输入的前一条事件。
2. **拉分支**：客户端调用 `ctx.sessions.fork({ sessionId, atSeq, increaseTitle: false })`（内置 fork Remote）。新会话继承切点为止的全部事件（完整轮次 + 轮次之间的会话级事件，如模型选择），宿主只在切点后追加 `session/end-seed {inherited:true}` 标记，不再产生合成的轮次收尾。分叉点之后的原输入、过程与回答都不在分支里。
3. **回退文件**：客户端在 fork 成功后调用宿主 `POST /plugins/dsh-session-reset/rollback`（`{ sessionId, messageId, childId }`），宿主按同一分叉点把被丢弃轮次改过的文件恢复到 `atSeq` 时的内容：
   - **文件工具**：宿主监听 `tools/pre-execute` 与 `fs/write-intent` / `fs/edit-intent` / `fs/delete-intent`，在每轮首次修改某个路径前把整文件内容（或「不存在」）存入 `$DSH_HOME/session-reset/`（`blobs/` 按 SHA-1 内容寻址，`sessions/<sessionId>.json` 按轮次记录）。回退时对每条路径取 `seq > atSeq` 中最早的一条 pre-image：原本不存在的文件删除，原本存在的文件仅在当前字节不同时写回。
   - **shell 命令**：每轮首次调用 `bash`/`pwsh`/`terminal` 等 shell 工具前，宿主对会话工作目录做一次整工作区基线快照（跳过 `.git`、`node_modules`、`dist`、`build` 等目录，单文件 > 8 MiB 跳过，最多 4000 文件 / 64 MiB；存 `snapshots/<sessionId>/` 并在 `index.json` 记录 `seq`）。回退时取边界之后最早的一份基线：把当前内容与基线比较后恢复，并把「当前存在、基线清单没有、也没有文件工具捕获」的路径视为 shell 新建文件删除。工作区过大导致取不到基线时只回退文件工具修改。
   - **分支谱系**：回退成功后把 `childId -> { parent, boundary }` 写入 `lineage.json`；之后在该分支内再次编辑继承前缀里的消息时，宿主会把祖代会话中 `seq <= boundary` 的捕获/基线一并纳入，因此跨分叉线的回退仍然可用。
   - 回退失败（HTTP 非 2xx）时客户端会把刚建的空分支归档并在编辑框提示「文件回退失败，未发送修改后的消息，请稍后重试」；个别文件失败（如文件被占用）只记录控制台警告，不阻止其它文件回退与发送。
4. **重发**：客户端用 `ctx.sessions.retain(childId, …)` 取得分支的 Session 绑定，调用 `binding.session.prompt([{ type: 'text', text }], 'queue')` 发送修改后的文本——宿主按普通输入路径注入 runtime-context 并开始新一轮。
5. **覆盖当前会话**：`ctx.uiWorkspace.openSession(childId)` 把主视图切到分支；`ctx.workspaces.archiveSession(sessionId)` 归档原会话，它在侧栏中被隐藏，位置由分支接替。原会话仍可从归档中手动恢复（内置归档，不是物理删除）。
6. **隐藏继承分隔线**：新建分支的 id 记入 `localStorage`（键 `dsh-session-reset:forked-sessions`）；该分支的聊天流容器会带上 `data-dsh-session-reset="1"` 标记。注意 `data-chat-flow` 同时出现在每个分组的内容盒和整个滚动列上，插件必须沿 `closest` 找到**最外层**的流容器再打标，否则分隔线所在分组不在标记范围内。CSS 据此隐藏 Chat 的 `inheritedHistoryRow`（「以上为继承的历史消息」分隔线）；并额外隐藏「含继承分隔线、且除轮次自带控件（`turn-process` / `turn-tail` / `inherited-history`）外没有其他可见内容」的轮次分组，用来兜底旧版本已生成的分支里残留的空合成轮次（那条「已完成，用时 x 秒」）。只有本插件创建的分支会被标记，其他 fork 会话的分隔线不受影响。

之前的「原地 surface replace / 裁剪事件窗口」实现已移除，不再改写任何会话日志。

## 使用

1. 悬停在某条用户消息上，点操作行里的铅笔图标（提示「编辑」）。
2. 原消息气泡就地换成行内编辑框，直接修改文本。「取消」或 Esc 关闭编辑框并恢复原气泡；Ctrl/Cmd+Enter 等同「发送」。
3. 点「发送」。当前视图会切换到分支：上方是继承的历史，接着是修改后的输入与新的回复；分支自带的「以上为继承的历史消息」分隔线会被插件隐藏，读起来仍是同一段连续对话。

## 局限

- 分支是一个新的 Session（内置 fork 的语义）；「覆盖当前会话」= 切到分支 + 归档原会话，旧会话仍在归档里而不是被物理删除。
- 分支仍是内置 fork 产生的种子会话；插件只在本插件创建的分支里隐藏「以上为继承的历史消息」分隔线（依赖 `localStorage` 记录的分支 id，清掉站点存储后分隔线会恢复），其他分叉会话仍按内置行为显示。旧版本创建、已带有空合成轮次的分支会被额外的分组隐藏规则一并清掉。
- 文件回退：文件工具（`write` / `edit` / `apply_patch` / `str_replace_editor` 等经 `ctx.fs` 的修改）始终覆盖；shell 命令（`bash` / `pwsh` / `terminal`）依赖每轮首次 shell 调用前的工作区基线，跳过 `.git`、`node_modules`、`dist`、`build` 等目录、单文件 > 8 MiB、以及超过 4000 文件 / 64 MiB 的工作区（超过时该轮只回退文件工具修改）。
- 回退会把已建立基线的整个工作区恢复到边界状态：边界之后用户**手动**修改的受跟踪文件也会被一并回退，工作区中基线清单没有的 shell 新建文件会被删除。`ctx.fs` 之外直接写盘的进程（后台构建、日志等）造成的改动无法区分，也会按工作区基线一起恢复。
- 分支成功后若「发送」失败，文件已经回退完毕，编辑框会提示去新会话手动发送。
- 只能编辑**用户自己发送的消息**的文本块（图片、附件不保留）。
- 分支继承的标题取自分叉点之前最后一次标题事件；若原会话的标题是在该回复之后才由 LLM 生成的，分支可能显示较早的标题。
- 切点取在「开启被编辑输入那一轮的 `turn/start` 之前」，因此该轮之前的轮次与轮次之间的会话级事件会保留；若该 `turn/start` 前没有任何事件（会话第一条就是这一轮且无前导事件），路由返回 `fork-unavailable`。
- 分发/发送失败时编辑框内会显示原因；若分支已建但发送失败，可去新会话输入框手动发送。
- 界面文案为中文；插件元数据标题/描述有 zh/en locale。
