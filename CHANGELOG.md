# 更新日志 / Changelog

本文档按语言分节；每条对应一个版本号。
**0.3.7** —— peer 范围补上 DSH 0.4.1（`0.4.1-alpha.1` 及后续 rc）。

- `peerDependencies` 的 `dsh-settings` / `dsh-tools` 末尾追加 `^0.4.0-alpha.1 || ^0.4.1-alpha.1`。
- `compatibility.dshReleases` 同步加 `0.4.1-alpha.1: compatible`（展示用）。
- 功能代码无改动（0.4.1-alpha.1 上补丁写入、编辑、重跑及宿主日志校验已实测通过）。
## 中文

**0.3.4** —— peer 范围补上 0.3.x。

`peerDependencies` 写的是 `@deepseek-ai/dsh-settings@^0.1.5-alpha.1 || ^0.2.0-rc.1`，
`dsh-tools` 同理。`^` 在 0.x 上等于 `<0.3.0`，所以 0.3.0-rc.2 的宿主不满足它 ——
和 `dsh-edit-turn` 装在一起时 npm 直接 ERESOLVE（两个插件的 dsh-settings 范围互相打架，
必须 `--legacy-peer-deps` 才装得下去）。

两条范围都补上 `|| ^0.3.0-rc.1`。DSH 的加载门槛只看 `engines.dsh`
（`evaluatePluginCompatibility` 在它存在时忽略 peer），所以这条只影响 `npm install`。

94 pass / 0 fail。

**0.3.3** —— 长 session id 不再被拒。

- **截断问题**：`SESSION_ID_RE` 把 session id 限制在 128 字符以内
  (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`)。这个上限**没有任何依据** —— 它既不是宿主的
  规则，也不是文件系统的规则。
- 宿主的 `SessionId` 是 **unvalidated branded string**（`z.string().min(1)` 级别，无上界），
  真正让它变成安全路径的是持久化层的 `encodeSegment`：字符集 `[A-Za-z0-9._-]`，其余
  逐字符转义，`.` / `..` 单独处理。**插件的守卫本该只镜像这个字符集。**
- 于是 `@ggboy123/dsh-paper-reader` 生成的 id（`dpr-<base64url payload>-1`，实测 150–250
  字符）在删除/编辑/重跑时全部返回 400 `invalid session id`。
- **改成 254**：`encodeSegment` 对这些字符不做展开（长度不变），而 255 是 NTFS / APFS /
  ext4 的单个路径组件上限，留 1 个字符余量。
- 字符集不变，所以 `a/b`、`..`、`../etc`、`.hidden`、含空格的 id 仍然被拒。

94 pass / 0 fail。

**0.3.2** —— 原位改写的提示词不再让那一轮从重跑列表里消失。

- 问题：`turnIndex()` 只从两种地方读轮次号 —— `turn/start` 的括号，以及
  `assistant/message` / `tool/result` / `tool/call` 自带的 `data.turn`。而
  `dsh-edit-turn` 改写提示词时写下的载体是**裸 append**，落在原轮的 `turn/end`
  之后：它没有自己的括号，也没有 `data.turn`，于是这一条拿不到轮次号。
  后果是 `rerunnableReplies()` 里「只有提示词、没有回复」的那一支把它跳过了 ——
  **回复被中断（从未 finalize）的那一轮，改完提示词就从列表里消失**，
  「保存并重跑」于是只弹一句「已保存，但这一轮没有可重跑的作答」，重跑没有发生。
- 改法：载体自己说了它替代了哪条事件（`sourceEventSeqs`），单元素的那种就从被
  替代的那条继承轮次。判据收紧到**只有提示词改写**：
  - 事件是 `user/message`，且 `sourceEventSeqs` 恰好一个元素；
  - 被替代的是一条 `user/message`（追到了轮次号）；
  - 消息的 `source.kind === 'user'` 且带 `editedBy`（这是原位改写提示词的特征）。
- 另外三种载体**刻意不继承**，它们的 `turn` 是溯源信息（「退役了哪一轮」），
  不是身份信息（「它属于哪一轮」）：
  - 本插件自己的重跑载体（`plugin:dsh-rerun-turn`，遮蔽一整段）；
  - `dsh-delete-turn` 的删除载体（`plugin:dsh-delete-turn`）；
  - 压缩留下的折叠载体。
- 有回复的轮次本来就不受影响（它们从 `assistant/message` 自己的 `turn` 读），
  这次修的是回复未完成的那一类。

**0.3.1** —— 宿主不再被 `/state` 的重复解码拖垮。

- `/state` 先问宿主要内存快照（`session.snapshotEvents()`），只有冷会话才走
  `readSession`（那条路会把整份日志重新解码并逐条深冻结，20MB 的日志要数秒）。
- 派生结果按**事件数组引用**缓存：日志没动就直接返回上次的派生结果，一次计算都不做。
  （不用「事件数 + 末 seq」做键 —— 那个会撞，不同会话可能拿到同一份结果。）
- 同一会话的并发请求单飞，不做各算各的。
- 前端 `document.hidden` 时跳过轮询。

**0.3.0** —— 动作入口尺寸与先渲染。

- 重跑图标改为 `calc(16px + var(--dsh-content-font-delta))`，按钮 `28px + delta`，与宿主动作条同尺寸。
- 助手行入口先渲染（状态未到时置灰），不再等 `/state` 才出现。

**0.2.11** —— `/state` 读取改走内存快照，派生结果加缓存（大会话 35 s 的根因）。

- `readEvents` 以前先调 `sessionQuery.readSession`：打开着的会话也会把整份日志重新解码一遍
  （大会话实测几十秒）。现在**先读 `session.snapshotEvents()`**（O(1) 引用），只有没有活会话时才回退到 query。
- `stateOf` 的派生结果（folded / ledger / replies）按「事件数 + 最后 seq」缓存：轮询、行增长、
  多标签页重复请求同一份事件流时不再重算。
- 修正 host 半部版本号（0.2.10 里 `PLUGIN_VERSION` 仍写 0.2.9）。

**0.2.10** —— 行增长不再每加一行就重拉 `/state`；传输层失败自动重试。

- 行数增长改成 20 秒节流的尾随刷新：大会话单次 `/state` 可达 35 秒，旧逻辑在一次回答里能排队几十次，
  把宿主事件循环按死。现在窗口内的增长合并成一次，窗口过后补一次。
- `Failed to fetch` 这类传输层失败改为静默重试 3 次（1 s / 2 s / 4 s），成功即自愈；
  只有重试用尽才显示「状态加载失败」，不再一次断网就永久钉住错误。
- 新增 `test/refresh-throttle.test.js`：节流合并、重试自愈、重试用尽三条回归。

**0.2.9** —— 设置卡片只挂在包自己的页面上。

- 去掉 `plugins.row.config` 注册：不再给行加「配置」按钮，重跑设置只出现在 `#/panel/plugins/dsh-rerun-turn`。
- 同一张卡、同一个组件，只有一个入口。

**0.2.8** —— 设置卡片同时出现在包自己的页面上。

- 新增 `plugins.bundle.config` 注册（key 是裸包名）：`#/panel/plugins/dsh-rerun-turn` 直接能看到重跑设置，不再只能从 `…/dsh-rerun-turn/dsh-rerun-turn` 那一层进去。
- 与 `plugins.row.config` 注册的是同一个组件，设置只有一份来源。

**0.2.7** —— 修：重跑窗口、重放顺序、生成期间的那一帧。

- **遮蔽窗口按表面节点算**：区间端点取自表面节点（宿主按 `indexOf` 解析，裸 seq 会被拒），`sourceEventSeqs` 与区间出自同一个集合——此前两者不一致，宿主会把区间外的节点当悬空引用，表现为「下一轮的输入消失」。
- **只把槽位载体的直接替换目标交给客户端做乐观隐藏**：把整条 `retired` 链都藏掉会让其它轮次一起消失（界面只剩“正在思考”）。
- **重放按表面槽位顺序构造**，`logTo` 覆盖到窗口末尾；此前按日志 seq 顺序，且止于 `turn/end`，会把后一轮的提问排到它自己的回答之后、并漏掉最后一条。
- **生成期间冻结目标轮的渲染**：宿主在 apply 的瞬间就遮蔽了这一轮的表面节点，而重放的提问要等下一次渲染才出现——克隆一份旧行填上这一帧，重跑结束再撤掉。不闪回、不空白。
- **兼容**：路由与错误码不变；`/apply` 响应只**新增** `retired` 字段。

验证：单测 90、契约 29、客户端 7 全绿；真实日志副本上「不闪回 / 后续轮次仍在 / 区间与 refs 一致 / 九项校验通过」。

## English

**0.3.2** —— a prompt rewritten in place no longer drops its turn from the rerun list.

- The problem: `turnIndex()` learns a turn number from exactly two places - the
  `turn/start` bracket, and the `data.turn` that `assistant/message` /
  `tool/result` / `tool/call` carry. The carrier `dsh-edit-turn` writes when it
  rewrites a prompt is a plain append that lands AFTER the original turn's
  `turn/end`: it has no bracket of its own and no `data.turn`, so it got no turn
  number at all. `rerunnableReplies()`'s "a turn with only a prompt" branch then
  skipped it - so **a turn whose reply never finalized disappeared from the list
  the moment its prompt was edited**, and "save and re-run" answered only "saved,
  but this turn has no reply that can be re-run": the re-run never happened.
- The fix: the carrier names what it replaced (`sourceEventSeqs`), so a single-
  element one inherits the turn of the event it replaced. The test is kept
  narrow, on a prompt rewrite only:
  - the event is a `user/message` whose `sourceEventSeqs` holds exactly one seq;
  - the replaced event resolves to a turn number;
  - the message's `source.kind` is `'user'` and it carries `editedBy`.
- The other three carriers deliberately inherit nothing, because their `turn`
  field is provenance ("which turn was retired"), not identity ("which turn it
  belongs to"):
  - this plugin's own rerun carrier (`plugin:dsh-rerun-turn`, shadows a window);
  - `dsh-delete-turn`'s deletion carrier (`plugin:dsh-delete-turn`);
  - a compaction's fold carrier.
- Turns that do have a reply were never affected (they read the `turn` the
  `assistant/message` carries); this release fixes the unfinalized ones.

**0.3.1** —— the host is no longer hammered by repeated `/state` decodes.

- `/state` reads the host's in-memory snapshot first (`session.snapshotEvents()`);
  `readSession` (a full re-decode plus deep freeze of every event) is only for cold
  sessions.
- Derived results are cached by **events array identity**; an unchanged log returns
  the previous result without recomputing. (A `length:lastSeq` fingerprint collides.)
- Concurrent requests for one session share a single computation.
- The client polls nothing while `document.hidden`.

**0.2.7** — fix: the rerun window, the replay order, and the one frame during generation.

- The shadow window is computed from surface nodes (the host resolves by `indexOf`); `sourceEventSeqs` is derived from the same set, so no node is left dangling.
- Only the prompt carrier's direct replacement targets are hidden optimistically on the client — hiding the whole retired chain blanked later turns.
- The replay is built in surface-slot order and `logTo` covers the end of the window (it used to stop at `turn/end`).
- The target turn's rows are cloned while the rerun is in flight, so the prompt never disappears for a frame; the clones are removed when the rerun completes.
# 更新日志 / Changelog

**0.3.6** —— 适配 DSH 0.4.0-rc.1。

- `peerDependencies` 的 `dsh-settings` / `dsh-tools` 范围补上 `^0.4.0-rc.1`，独立安装不再被兼容门禁拒绝。

**0.3.5** —— 修复重跑索引、载体兼容性与跨插件回放契约。

- 使用事件序号索引规划重跑，覆盖稀疏 seq、压缩、分叉和多次重跑。
- 按宿主适配器能力选择静默载体，避免桌面 provider 因空 user 内容拒绝整轮。
- 补充 101 项回归、29 项契约和客户端静态检查。
