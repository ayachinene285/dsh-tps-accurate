# dsh-tps-accurate

DSH 的「会话统计」里有个「输出速度（TPS）」，它是 `decodeTokens / decodeMs` 算出来的；
而 `decodeMs` 用的是「assistant/message 落盘时间 − 首 token 时间」。一旦中间机器息屏/挂起，
或者这一轮触发过模型重试，这段空档就会全算进解码时间，TPS 被拖得很低（例如 151 分钟只出了
990 个 token，条子上的速度就会从几百掉到个位数）。

这个插件只改这一处：在宿主进程里给 `sessionStats` 投影的 `decodeMs` 打补丁——

- 每条 `assistant/message` 从它自带的 stream 记录里取「真实 token 到达时间」；
- 相邻 token 的间隔累加为解码时间；**间隔超过 3 秒的按 3 秒算**（当作息屏/挂起/卡住）；
- 首 token 时间直接用这条消息自己的 stream（不再沿用重试前那次失败 attempt 的）；
- `decodeTokens`、`ttft`、`llmMs`（模型用时）、`toolMs`（工具用时）都不动。

## 实测（回放一份真实会话日志）

同一份会话（572 步，684,601 个输出 token）：

| | decodeMs | TPS |
| --- | --- | --- |
| 官方算法 | 12,365,116 ms | **55.4** |
| 打补丁后 | 3,285,329 ms | **208.4** |

差值来自那一次 151 分钟的挂起空档（以及几段重试等待）。

## 实现方式

- 只挂宿主侧，不替换任何界面；客户端照旧读 `sessionStats` 投影，所以「会话统计」弹层和
  输入框下面的速度都会自动用上修好的 `decodeMs`；
- 找到 `ctx.sessionProjections.registrations` 里的 `sessionStats` 注册项后，把它的
  `apply` 包一层、把 `stateVersion` 从 1 提到 2 —— 这样旧的投影缓存（ver 1）会作废，
  打开会话时按新算法重新折叠整份日志；
- 如果一开机 `sessionStats` 还没注册，会每 500ms 重试一次，最多 60 秒；
- 找不到内部结构（DSH 升级改了实现）就只记一条 warn，不影响启动。

## 安装

1. clone / 下载到任意目录；
2. 加到 profile 的 `package.json`（`dependencies` 与 `dsh.profile.bundles` 都要），或
   `dsh plugin --profile <profile 名> add <插件目录>`；
3. **完全退出 DSH 再打开**。

## 限制

- 依赖 DSH 现在的内部结构（`sessionProjections.registrations` 里 `sessionStats` 的
  `def.apply` / `def.stateVersion`）；版本大更新后可能失效（会自动跳过，不会坏掉）；
- 首 token 平均（TTFT）和「模型用时」仍按官方口径计算，没有改；
- 速度是在每一步的 `assistant/message` 落盘后才更新（官方本来也是这样），不是逐字刷新。

## License

[MIT](LICENSE)

## 关于「数字不动」

输入框下方官方那个 `tok/s` 是**整个会话**的累计平均（decodeTokens ÷ decodeMs）。会话有几百步之后，
新完成一步只增加一两千 token，平均值只会动百分之零点几，看起来就像固定住了。

v0.2.0 起额外在同一个位置（`conversation.composer.dock`）加了一个小药丸：

```
134 tok/s · 近 5 步
```

它用 `sessionStats` 相邻两次的增量（这一步的 outputTokens 和有效解码时间）做最近 5 步的加权平均，
每完成一步更新一次；切换会话会重置；鼠标悬停有说明。官方的累计平均保持不动。

> 仍然是「每步结算后更新一次」，不是逐字刷新的瞬时速度——provider 的 usage 只在消息结束时给。

### v0.2.1

- 药丸按会话缓存最近几步（localStorage `dsh-tps-accurate.recent.v1`），切回来 / 重开页面先显示缓存；
- 宿主新增只读接口 `GET /api/dsh-tps-accurate/recent?sessionId=…`：从会话日志折叠出最近 5 步的
  {tokens, ms}（和 decodeMs 修正同一算法），客户端切会话时立刻拉取，不再等下一步；
- 文案改走 DSH 的 locale 服务（inject `locale`），修掉「中文界面显示 last 1 steps」；
- 英文复数修正（last 1 step / last 2 steps），切换会话不再闪一下上一个会话的数值。
