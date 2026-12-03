# 架构与内嵌契约（dsh-chat-embed）

本文记录 `client.js` 里每一条**反直觉**的实现决策、支撑它的证据，以及升级桌面壳时必须重新验证的清单。

目标运行环境：**`@deepseek-ai/dsh-desktop 0.2.2-rc.1`（Electron / Chromium）**。
当前实现：**v0.6.15**（`client.js` 约 3985 行，85 项契约测试）。

> **架构一句话**：左右各有一份 webview，不共用页面，也不互相刷新。登录共用壳按 `workspace` 缓存的分区：两侧都 `acquire(同一个 workspace)`，一侧登入，另一侧再打开就是已登入。左栏页面住在 `document.body` 的 park 里，切走只隐藏；右栏页面住在列里面，收起跟着列消失，不会盖到会话上。

---

## 0. 结论速览

| 问题 | 结论 |
| --- | --- |
| 能用 iframe 吗 | ❌ 站点返回 `frame-ancestors 'none'`，任何源都拒绝被嵌入 |
| 能用 `<webview>` 吗 | ✅ 但必须持壳下发的**租约**，且三个属性完全一致 |
| 插件能拿到租约吗 | ✅ 客户端插件 bundle 以**同源 classic script** 注入，跑在 Electron 主世界，能读 `window.dshDesktop` |
| 挂上以后怎么导航 | 只能从 guest **文档内部**导航（`location.href`）；`loadURL()` / 改 `src` 无效 |
| 登录态能撑多久 | 未打壳补丁：仅本次运行有效；**打补丁后**每个服务固定 disk 分区，跨重启免登录 |
| 切换标签要重载吗 | 不用：guest 常驻，切标签只切 `data-active`（`display:none`） |
| 切主面板要重载吗 | 左栏不用。页面在 park 里，`hidden` 保留 WebContents；回来是同一页 |
| 右栏收起会盖到会话上吗 | 不会。右栏页面是列的子节点，收起跟着列隐藏，不搬到会话上 |
| 两侧会同步刷新吗 | 不会。两份文档。登录态共享，是因为分区相同，不是因为页面相同 |
| 多标签怎么隔离 | 每个服务一个 `workspace` → 一个分区。左右各一条租约、各一个 webview，分区名相同 |

---

## 1. 证据来源

本文的事实不是从参考插件抄的，而是从本机安装的桌面壳产物里反查出来的：

| 证据 | 位置 | 内容 |
| --- | --- | --- |
| `webviewTag` 开启 | `app.asar/lib/main.js`（主窗口创建处） | `webviewTag: primary` —— 主应用窗口允许 `<webview>` |
| 租约门禁 | `app.asar/lib/main.js`，`DesktopBrowserGuests.bind()` | `will-attach-webview` 校验 `src === about:blank#<lease>`、`partition === lease.partition`、租约未用过 |
| 租约签发 | 同文件 `DesktopBrowserGuests.acquire()` | 每个 workspace 身份缓存一个 `dsh-sidebar-browser-<uuid>` 分区；每次 acquire 发新 `lease` |
| 渲染进程桥 | `app.asar/lib/preload-app.cjs` | `contextBridge.exposeInMainWorld('dshDesktop', …)`，其中 `browser.acquire / release / onOpenRequested` |
| bundle 注入方式 | `@deepseek-ai/dsh-client-modules/lib/client.js` | `defaultLoadBundle` 用 `document.createElement('script')` 注入 → 主世界执行 |
| 中央面板渲染 | `@deepseek-ai/dsh-client-ui-layout/lib/client.js` | `renderSlot("main", {}, { entryKey: panelId ?? "conversation" })` |
| 右侧栏互斥 | 同壳 `sidebarRight` 服务 | 没有会话表面时 `openTab()` 抛 `no session surface is mounted` |

> 备注：0.2.0-rc.2 与 0.2.2-rc.1 的租约门禁实现一致；0.2.2-rc.1 额外把 `allowPopups` 相关偏好清空，只保留 `disablePopups`。

---

## 2. 为什么 iframe 必然失败

```text
$ curl -sI https://chat.deepseek.com/
content-security-policy: frame-ancestors 'none'
```

dsh Web GUI 跑在自定义协议/HTTP 源上，被 `frame-ancestors 'none'` 直接拒绝。这不是配置问题，浏览器内核层面无解。

`<webview>` 是独立的顶层 WebContents，不受该指令约束 —— 这是唯一可行的嵌入容器，也决定了**功能只存在于桌面版**。

---

## 3. 租约门禁：三个必须同时成立的条件

壳在 `will-attach-webview` 里校验，任何一条不满足就**直接拒绝挂载**（元素留在 DOM 里但不导航，诊断里表现为一直 `about:blank`）：

1. `src` 恰好是 `about:blank#<lease>`；
2. `partition` 恰好是该租约签发的 partition；
3. 租约**未被使用过**（一次性）。

因此 `mountGuest()` 的顺序被固定为：`acquire(workspace)` → 用返回的 lease 建元素 → 绑定监听 → 插进宿主 → 从文档内部导航。**重试必须换新租约**，旧租约不可复用。

### 3.1 `params.useragent` 为什么能活下来

壳只清理 `allowPopups` 一类偏好，没有清 `useragent`，所以元素上的 `useragent` 属性生效 —— 这是绕过「使用环境异常」风控的前提。

---

## 4. 插件为什么能拿到主世界桥

客户端插件 bundle 通过 `document.createElement('script')` 注入，**不是** ESM、也不走 preload 的隔离世界，所以：

- `window.dshDesktop` 直接可读；
- `require('react')` 拿到的是壳共享的那一份 React（装第二份会破坏 hooks）；
- 因此本插件不需要任何 Host 侧配合（`index.js` 目前是空壳）。

---

## 5. 登录态的边界

壳的 `acquire()`（**未打补丁时**）：

```text
partition = "dsh-sidebar-browser-" + randomUUID()   // 无 persist: 前缀
partitions.set(workspace, partition)                // 仅进程内缓存
```

三个结论：

1. **分区是内存分区**：Electron 只对 `persist:` 前缀的分区落盘；
2. **分区名每次启动重新随机**：即使落盘也无法命中上一次的分区；
3. 因此「登录一次、长期复用」**只在同一次应用运行内成立**（跨面板切换、跨页面刷新、跨 HMR 重载都有效）。

插件侧无法绕过：租约与分区都由主进程签发，渲染进程只能照单接收。

### 5.1 为什么「自己备份 cookie」也不行

登录态落在 `ds_session_id` / `HWWAFSESID` / `HWWAFSESTIME` 这些 **HttpOnly** cookie 上（站点响应头实测）：

```text
Set-Cookie: ds_session_id=…; Path=/; HttpOnly; Secure; SameSite=Strict
```

HttpOnly 对 guest 页面的 `document.cookie` 不可见，而插件只拿到 `<webview>` 元素、拿不到它的 `session` 对象（没有 cookie API）。所以「登录后导出 cookie、下次注入恢复」这条路在渲染进程里走不通。

更关键的是：**DeepSeek 的登录态根本不在 cookie 里**，而在 IndexedDB / localStorage；因此唯一正确的解法是**让分区落盘**。

### 5.2 壳补丁（`tools/shell-patch/`）

`shell-patch.mjs` 改 `resources/app.asar` 里 `lib/main.js` 的两处：

```js
// 1) 稳定、持久的分区名
partition = `persist:dsh-sidebar-${createHash('sha256').update(workspace).digest('hex').slice(0, 24)}`

// 2) 关掉磁盘缓存（登录态不受影响）
this.configureSession(session.fromPartition(partition, { cache: false }))
```

效果与代价：

| 项 | 结果 |
| --- | --- |
| 分区位置 | `<userData>/Partitions/dsh-sidebar-<sha256(workspace)[0..24]>/` |
| 清空 | 只动这 7 个 workspace 算出的目录。补丁开启时只删 `Cache` 等非登录目录；关闭时整份删除。未知同级目录不碰 |
| 跨重启登录 | ✅ 首次重启需登录一次，之后免登录 |
| 单次启动写入 | ≈13 MB → ≈0.09 MB（`Cache` 零新增，`Code Cache` 约 0.02 MB） |
| 副作用 | 壳自带右侧栏浏览器也变成持久分区 |
| 升级风险 | 客户端升级会覆盖 `app.asar`，**必须重打**；同一个脚本的「关闭」可还原 |

> 补丁丢失时插件行为不变，只是回到"每次重启重新登录"。
>
> 插件侧只能**检测**补丁是否存在：guest 拿到的分区以 `persist:` 开头即已开启，否则是内存分区；结果记进 `localStorage['dsh-chat-embed:persist']`，设置菜单在重启后立即显示该状态。壳在 `acquire(workspace)` 里只接收 workspace，分区名由主进程决定，渲染进程没有任何接口能在运行时切换——所以开关能做的不是"改分区"，而是**启动那个改分区的脚本**（见 5.2.2）。

#### 5.2.1 为什么是一个脚本而不是一串手工步骤

补丁是幂等的、可校验的、可反向的，所以没有必要把它拆成"生成 → 退出壳 → 改名 → 重启"交给人在中间搬运：

| 保证 | 实现 |
| --- | --- |
| 不改坏别的文件 | 新归档从原归档的重建而来；除 `lib/main.js` 外每个 packed 条目**逐字节比对**，不同就整体放弃 |
| 重复执行安全 | 状态已是目标值就只报告（`apply` 已开启 / `revert` 未开启），不写文件 |
| 关闭不依赖备份 | `revert` 把两处改写**反向写回去**，`app.asar.orig` 只是额外保险；旧实现直接换回备份，一旦备份本身是补丁版就变成"点了关闭其实没关掉" |
| 备份不被污染 | `apply` 只在 `app.asar.orig` 缺失或本身被污染时才写；干净的备份永不被补丁版覆盖 |
| 壳在跑也能完成 | 见 5.2.2：脚本等壳退出再换文件（`--restart` 时还会把壳重新打开） |
| 权限不够时 | 写探测失败即请求提权（Windows `Start-Process -Verb RunAs`，macOS `osascript ... with administrator privileges`），整段操作在提权后的进程里重跑 |
| 跨平台 | 同一个 `.mjs` 里平台差异只有：安装目录候选（`Program Files` / `*.app/Contents/Resources`）、启动器后缀（`.cmd` / `.command`）、提权方式、重开壳的方式（`open` vs 直接 `spawn`） |

启动器（`.cmd` / `.command`）只做三件事：找 Node（DSH 自带运行时优先，其次 PATH、常见安装位置）、转交参数、结束时留住窗口。补丁逻辑一行都不在启动器里。

#### 5.2.2 开关就是启动器：谁执行、谁退出、谁写入

三条边界，缺一条就会写坏东西：

| 角色 | 做什么 | 不做什么 |
| --- | --- | --- |
| 渲染进程（`client.js`） | 点开关 → `GET /dsh-chat-embed/patch?action=…&token=…`，成功后显示"请从托盘退出 DSH" | 不碰文件、不猜路径、不问模型 |
| Host 进程（`index.js`） | 判断能不能跑（`noapp` / `unsupported` / `same` / `denied` / `failed` / `started`），用**自己所在的运行时**（`process.execPath` + `ELECTRON_RUN_AS_NODE`）把脚本 `detached` 起来 | 一个字节都不写 |
| 脚本（`shell-patch.mjs`） | 建补丁 → 校验 → 等 DSH 退出 → 换文件 → 重新打开 DSH | 不再索取除"退出 DSH"之外的任何操作 |

为什么最后一步"退出 DSH"必须由人来做（都从壳的 `lib/main.js` / `lib/preload-app.cjs` 里查过）：

| 想做的事 | 实际情况 |
| --- | --- |
| 页面里调退出 | `DESKTOP_IPC` 全表（35 个通道）没有 quit/restart |
| 关窗即退出 | 窗口 `close` 被 `preventDefault()` 后 `hideMainWindow()`，只是收进托盘 |
| 外部请它退出 | `before-quit` 里 `preventDefault()`，除非应用菜单的 `role:'quit'`、托盘、崩溃恢复或开发模式设了 `skipQuitConfirmation` |
| 插件让它退出 | 插件跑在壳的**子进程**里，两者之间只有 `quit-inspection`（壳问插件"有任务在跑吗"）和 `updateTasks`，没有反方向的退出请求 |
| 不退出直接换 | 运行中的 `app.asar` 被壳映射，Windows 上 `rename` 必然 EBUSY |

所以开关把"等退出"这一步交给脚本的 `waitForQuit`（`process.kill(pid, 0)` 轮询，`--pid` 由 Host 传入壳的 PID）。Host 传入 `--wait-minutes 720`（12 小时）：命令行默认的 10 分钟比一次对话还短，超时后脚本会删掉暂存文件和计划任务再退出，人稍后才退出时什么都等不到。超时**归档一个字节都不动**。面板提示与这个 12 小时是同一个数字。

退出时 Host 会先卸载插件。清理函数只卸路由，不杀正在等的补丁进程：macOS 和 Linux 上它是 `detached` 子进程，杀掉就换不上文件，重启后登录保持不生效。再点一次开关才会停掉上一个。Windows 仍由计划任务启动，原因是壳的 job 会在退出时杀掉它 spawn 的一切，不是因为清理函数。

读取 `app.asar` 一律走 Electron 的 `original-fs`：补丁过的 `node:fs` 把 `.asar` 当成压缩包——`readFileSync` 报 ENOENT、`statSync` 归零、`existsSync` 为 false、写入报 `Invalid package`。Host 与脚本各自在启动时选一次（有 `original-fs` 就用它，普通 Node 用 `node:fs`），否则探针会在桌面版里误报"没有安装目录"，脚本也会当场失败。

---

## 6. 导航：只有一条路

guest attach 后停在 `about:blank#<lease>`。实测/契约：

| 方式 | 结果 |
| --- | --- |
| `el.loadURL(url)` | ❌ 静默无效 |
| `el.setAttribute('src', url)` | ❌ 静默无效 |
| `el.executeJavaScript('location.href = …')` | ✅ 文档级导航，触发 `will-frame-navigate` |

并且**第一次 `dom-ready` 可能早于壳完成租约绑定**，所以 `navigateGuest()` 采用「最多 5 次、每次间隔 350ms、以 `getURL()` 是否到达目标源为准」的重试模型。到达目标源（含 `/sign_in`）即视为 `ready`。

导航守卫：壳的 `will-frame-navigate` 只允许 `http(s)`、无 userinfo、且不是 dsh Host 自身 —— 各服务站点天然在允许范围内。

---

## 7. UA 归一化

默认 Electron UA 含 `Electron/<ver>` 与 `dsh-desktop/<ver>`，`chat.deepseek.com` 会叠加「使用环境异常」风控弹窗。

实现上不写死 Chrome 版本，而是**运行时从 `navigator.userAgent` 里过滤掉 `electron/`、`dsh-desktop/`、`deepseek-harness/` 三个 token**，保留其余部分；过滤后为空时退回内置的 Chrome UA。这样壳升级换 Chromium 版本时不用改插件。

---

## 8. Slot 契约要点

| 事实 | 说明 |
| --- | --- |
| `ctx.slots.register(options, Component)` | 两参数；目标 slot 在 `options.name`；不是三参数 |
| list slot 必须有 `id` | `sidebar.panellist` / `conversation.session.header.utilities` 属 list |
| keyed slot 必须有 `key` | `main`、`sidebar.right.pane.tab` 属 keyed |
| 注册别人的 slot 必须 `ctx.slots.inject(key, cb)` | 声明未就绪时 `register` 会抛错；`inject` 会等声明出现再执行、声明消失自动回收 |
| `registrant` 可选 | 写进去之后 `cordis_inspect_query(Slots)` 的 `occupants` 会显示插件名，便于排查 |
| `locale: NS` | 声明后组件 props 多一个 `t()`；`label` 传 thunk 可跟随语言切换而不重注册 |

本插件的五处注册：

```js
// 中央主面板：聊天页本身
ctx.slots.inject('main', () => ctx.slots.register(
  { name: 'main', key: 'chat-embed', locale: NS, registrant: 'dsh-chat-embed' }, ChatCenterPage))

// 左侧栏图标
ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
  { name: 'sidebar.panellist', id: 'chat-embed', order: 30, label: () => t('navLabel'),
    locale: NS, registrant: 'dsh-chat-embed' }, ChatNavIcon))

// 右栏聊天 tab：tab 类型走 sidebarRightTabs 服务，body 与 chip 标题走 slot
ctx.get('sidebarRightTabs').register(rightTabType(t('rightTabTitle')))   // id: 'dsh-chat-embed', kind: 'chat-embed'
ctx.slots.inject('sidebar.right.pane.tab', ...)          // ChatRightBody
ctx.slots.inject('sidebar.right.pane.tab.title', ...)    // ChatRightTitle

// 会话标题栏右侧的「⧉」按钮（list slot）
ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register(
  { name: 'conversation.session.header.utilities', id: 'chat-embed-dock', order: 60,
    locale: NS, registrant: 'dsh-chat-embed' }, ChatDockButton))
```

**不需要**在插件 `inject` 里写客户端服务名之外的东西：`inject: ['slots', 'locale']` 即可；跨模块依赖写在 `package.json` 的 `dsh.client.inject`。

---

## 9. 多标签模型：一服务一 guest、一分区

### 9.1 数据模型

`PROVIDERS` 是唯一需要维护的清单，每条记录五项：

| 字段 | 作用 | 约束 |
| --- | --- | --- |
| `id` | 标签 id，同时用于 `data-provider` 与分区命名 | `^[a-z0-9-]+$`，全局唯一 |
| `label` | 标签文字 | 非空 |
| `url` | 首次打开时导航到哪 | `https://` |
| `origin` | 站点基址（用于诊断与后续策略） | 必须是 `url` 的前缀 |
| `workspace` | 壳的**存储身份** = 分区键 | 全局唯一，且**一旦发布不可改**（改了就退出登录） |

门禁（`scripts/verify-bundle.mjs`）会检查唯一性、`https`、以及"运行时只允许出现注册表里声明过的外部站点"，防止漏配或偷偷请求别处。

### 9.2 一服务一 guest

```text
guests: Map<providerId, {
  lease, partition, mounts, mountsThisRun,
  layer, element, status, lastUrl, handoff, oauthBlocked,
  detachTimer, recoveryTimer, diagOpen, selfTest, lastEvent,
}>
```

- `element` 是 `<webview>`；`layer` 是包住它的 `.dce-guest-layer`。
- **只有当前激活的标签可见**（`data-active="true"`），其它层 `display:none` —— 元素不移动，所以草稿、滚动位置、会话都保留。
- `lastUrl` 记录 guest 最后停留的可用地址，供席位切换后 `startUrlFor()` 恢复。

### 9.3 内存与取舍

每个点亮的标签 = 一个完整 webview = 一个渲染进程。默认只点亮当前标签；7 个全开会明显吃内存。`⚙ 设置` 可以整体禁用某些服务（至少保留一个），禁用时释放其租约。

### 9.4 `keepMounted` 与右栏

右栏 tab 类型声明 `keepMounted: true`：切到别的右栏 tab 时 body 不卸载，右栏自己的 webview 就留在列里。中央面板没有这个待遇，所以左栏页面住在 park 里，不跟右栏页面是同一个元素。

---

## 10. 席位模型：左右各一份页面

### 10.1 为什么必须内联

**Electron 在 `<webview>` 离开 DOM 时立即销毁其 WebContents**，也不能把同一个元素从左栏搬到右栏。所以左右各建一份。左栏页面挂在 `document.body` 的 park 上（不能挂进壳的 grid，否则右栏打不开），切走收成 0×0 并加 `hidden`。右栏页面是列视口的子节点，收起跟着列走，不会留在会话上。

```text
document.body（不在壳的 grid 里）
  .dce-park                  position:fixed + CSS anchor；hidden 时 webview 仍在文档里
    .dce-guest-layer         每个服务一层；非激活层 display:none
      <webview>

.dce-panel.dce-inline        席位外壳，切走会卸载；data-parked 时背景透明、页面区不吃点击
  .dce-tabs                  标签条，z-index 高于 park
  .dce-viewport              锚点（anchor-name），不是 webview 的父节点
```

拖分隔条时浏览器做一次原生布局，**零 JS 测量、零 React 重渲染**。`dragProbe` 实测 `397 → 445 → 397`，`guestFollowed=true`。

### 10.2 两个席位

| 席位 | 注册位置 | 生命周期 | 承载条件 |
| --- | --- | --- | --- |
| `main` | `main` slot（`key: 'chat-embed'`） | 选中该面板时挂载，切走即卸载 | 用户点左栏入口 |
| `right` | 右栏 tab body | 右栏打开且 tab 选中；`keepMounted` | 用户点右栏「聊天」tab |

二者互斥：右栏属于**会话视图**，中央换成聊天面板后右栏会报 `no session surface is mounted`。

### 10.3 各自托管

```text
preferredSeat        用户最近一次"点开"的席位（挂载时写入；右栏 tab 被选中时也写入）
inlineHosts[seat]    该席位已挂载的宿主视口
inlineSeat()         按 [首选, 另一席位] 顺序挑第一个"可用"的席位
hostArea(host)       宿主是否真的有面积（0×0 的收起右栏不算可用）
```

两个细节决定了实际体验：

1. **首选席位在注册前也算宿主**。否则会出现死锁：面板挂载时想认领 guest，但"认领"要求宿主已注册，而注册只发生在"开始承载"之后。
2. **零尺寸只允许中央面板**。刚挂载的中央面板有一帧是 0×0（正常），而收起的右栏永远是 0×0 —— 把页面搬进去就等于白屏。右栏展开时由 `ResizeObserver` 重新判定一次席位。

### 10.4 切换的代价与恢复

切回左栏只显示已有的 park，不申请新租约，所以不再出现「正在打开」。打开右栏会为那一侧单独 `acquire` 一次（新租约、同一分区）。收起右栏不调用 `placePark`，页面留在列里。

`destroySeat('main')` 只在没有 park 时销毁左栏页面。右栏页面不在这条路径上。

- 显式「重新加载」仍会换租约；
- 同源且地址仍可用才复用 `lastUrl`，否则回到服务入口；
- 迁移失败（例如站点把会话 URL 改成一次性）时退回入口，行为与首次打开一致。

---

## 11. 每个标签的生命周期

```text
idle → acquiring → navigating → ready
                  ↘           ↘
                   failed ← (retry acquires a *fresh* lease)
```

- `acquiring`：`browser.acquire(workspace)` 申请租约；
- `navigating`：创建 `<webview>` 并从文档内部导航；
- `ready`：到达目标源；
- `failed`：租约被拒、导航超时、崩溃 —— 只影响该标签，其它标签不受影响。

### 11.1 OAuth 与弹窗

壳的 `disablePopups` 让我们无法真正开弹窗（`allowpopups` 仍在元素上，但主进程禁弹窗），所以：

- 站点用 `window.open` 打开的登录页：插件捕获 `new-window` 事件，把 URL **在同一 guest 里继续**（`navigateInPlace`）；
- Google 的 `gsi/transform` 交回页是**死路**（没有 `window.opener`，凭据无法交回）：检测到后 `record.oauthBlocked = true`，自动退回站点入口并显示说明卡片；用户可用邮箱登录；
- 恢复期间用 `TIMINGS` 里的四个延迟（落地、空窗观察、凭据探测、恢复重载）控制节奏，不轮询。

---

## 12. 诊断与探针

`⚙` 菜单里的「标签页诊断…」卡片与 Inspect Provider 共用一套读数：

| 探针/字段 | 内容 |
| --- | --- |
| `seatReport` | `build` / `mode: 'inline'` / `seat` / `host`（席位宿主矩形）/ `guest`（present、webviews、layers、active、hostBox）/ `right`（右栏注册状态）/ `selfTest` |
| `dom` | `.dce-panel.dce-inline` 数量、`webview` 数量、工具行按钮数、日志开关、持久化状态、各席位是否已注册、当前首选与宿主席位 |
| `layout` | `layout` 服务的键、`hasMainPanel('chat-embed')`、左栏导航 DOM 条目 |
| `log` | 调试日志开关与最近 50 条环形缓冲；`{ enabled: true/false }` 开关，`{ clear: true }` 清空。默认关闭，关闭时不打印也不缓冲 |
| `locale` | 当前活跃语言（`active`）、可用语言列表、`<html lang>`，以及面板文案当前解析出的样例（`sample` / `zhSample` / `enSample`） |

Host 半侧另有两条专门回答"为什么重启后要重新登录"的通道：

| 通道 | 内容 |
| --- | --- |
| `GET /dsh-chat-embed/patch-check` | 安装目录、`app.asar` 是否可写、是否已打补丁、补丁点是否还存在、备份**是否干净**、脚本与启动器的绝对路径、开启/关闭两条命令、大小与内容哈希、开关要用的 token |
| `GET /dsh-chat-embed/patch?action=apply\|revert&token=…` | 只回答"能不能现在跑"（`started` / `same` / `denied` / `unsupported` / `noapp` / `failed`）；能跑就用 Host 自己的运行时把脚本 `detached` 起来，Host 不写任何文件 |

两条都是 GET：这条 HTTP 载体（`@deepseek-ai/dsh-host-webserver`）只把 GET/HEAD 交给路由，其余方法在匹配之前就 405，请求体根本不会被读取。会改状态的那条因此靠**探针发的一次性 token** 把关——token 只在探针响应体里，别的源读不到（这里不发任何 CORS 头）。

客户端拿到探针结果后**不开会话、不问模型**：点开关就直接请求那条执行路由；只有它跑不起来（要管理员权限、壳改了分区写法、没有安装目录、Host 版本还没有这条路由）才打开确认框，里面给出脚本绝对路径，主按钮把「路径 + 命令」复制到剪贴板。补丁怎么改、改哪两处、怎么校验，全部在脚本里，不经过任何模型的判断。

> 读取 `app.asar` 必须走 Electron 的 `original-fs`：被补丁过的 `node:fs` 会把以 `.asar` 结尾的路径当成压缩包，`readFileSync` 直接 ENOENT、`statSync` 归零、`existsSync` 为 false、写入报 `Invalid package`。Host 与脚本都优先用 `original-fs`，普通 Node 下回落到 `node:fs`。

| `openPanel` | 选中中央面板（等价于点左栏图标；探针路径不等于真实点击，见下） |
| `openRight` | 展开右栏并打开聊天 tab，报告每一步的错误 |
| `prefer` | 把席位偏好切到 `main` / `right`，返回解析后的席位与宿主 |
| `handles` | 右栏注册状态与各 seat 的尝试结果 |
| `dragProbe` | 用合成指针拖动右栏分隔条再复位，报告宿主与 guest 宽度是否跟随 |

> 注意：`openPanel` 调用的是 `layout.selectPanel()`，走的是服务层状态；真实点击走侧栏面板列表自己的 store 路径。两者渲染时机不一定一致，**判断用户视角是否正常要以真实点击为准**。

### 12.1 调试日志（默认关闭）

日志分三处消费，开关只有一个：

| 出口 | 内容 |
| --- | --- |
| 控制台 | `[dsh-chat-embed] <ISO 时间> <级别> <事件>` + 结构化 detail |
| 环形缓冲 | 最近 200 条；菜单「调试日志」一行的「复制日志」导出完整 JSON |
| Inspect 探针 | `log`：读开关与最近 50 条；`{ enabled: boolean }` 开关，`{ clear: true }` 清空 |

默认关闭（`localStorage['dsh-chat-embed:log']` 不存在或不为 `1`）：不打印、不缓冲，零开销。开关入口在「⚙」菜单（工具行只保留重新加载 / 外开 / 设置）；状态持久化，下次启动沿用。

记录点覆盖：租约获取、重新加载、加载失败、渲染进程崩溃、席位偏好 / 宿主解析、右栏 slot 注册失败、服务启停。不记录用户输入、URL 凭据或页面内容。
---

## 13. 升级桌面壳时的复验清单

按顺序跑，前一项失败就不要继续：

1. `main` 窗口仍 `webviewTag: primary`；
2. `DesktopBrowserGuests.bind()` 的校验仍是 `src === about:blank#<lease>` + `partition` + 未使用；
3. `acquire()` 返回的 partition 仍是**内存**分区（或补丁重打成功，出现 `persist:`）；
4. `preload-app.cjs` 仍暴露 `window.dshDesktop.browser.acquire / release / onOpenRequested`；
5. `main` / `sidebar.panellist` / `sidebar.right.pane.tab` / `conversation.session.header.utilities` 四个 slot 的注册选项（`key` / `id` / `order` / `label`）是否变化；
6. `will-frame-navigate` 的允许范围是否仍包含各服务站点；
7. 右栏 `sidebarRight.openTab()` 在会话视图里可用、在聊天面板打开时**不可用**（互斥是预期行为）；
8. `seatReport`：左栏入口挂载后 `seat=main`、`guest.present=true`、`host` 尺寸等于中央区域；
9. `dragProbe`：`guestFollowed=true`，拖动前后宽度变化一致；
10. 重启应用后 `build` 正确、右栏 tab 类型注册成功、左栏入口可点开。

---

## 14. 扩展点（与 README 路线图对应）

| 扩展 | 做法 | 当前状态 |
| --- | --- | --- |
| 多壳适配 | 抽象 `desktopBrowser(scope)`，为 Tauri / 自定义原生协议实现同名接口 | 仅 Electron |
| 可关闭标签 | 关闭时 `releaseLease` 并删除 layer；顺序表同步 | 未做（现在只能 `⚙` 禁用） |
| 服务列表可配置 | 把 `PROVIDERS` 迁到 Host `Config`，客户端读 ctx 配置 | 未做（现在改代码 + 重跑门禁） |
| 内存策略 | 记录最后使用时间，LRU 回收长时间未用的 guest，切回重建 | 未做 |
| 模态让位 | 检测 `role="dialog"[aria-modal]` 时临时隐藏聊天页 | 未做（Electron 下 DOM 弹窗本就压得住 webview） |

---

## 15. 导入主对话（import）

把内嵌页里的问答送进 DSH 主对话输入框，**只填草稿、不自动发送**：网页内容进 agent 之前必须由用户自己按回车。

两个入口、两条通道、一个适配器层：

| 部件 | 位置 | 契约 |
| --- | --- | --- |
| 工具栏导入按钮 + 菜单 | `ChatSurface` 的 `.dce-tab-actions`（第四个图标按钮） | 菜单三项：最后一轮 / 整段对话 / 选中文本；guest 未 READY 或无适配器时禁用 |
| 选中气泡 | guest 文档 body 级节点（React root 之外，站点重渲染扫不掉） | 设置菜单「选中气泡」开关，`IMPORT_BUBBLE_KEY` 记忆；mousedown 取消默认以保住选区 |
| pull 通道 | `runImport` → `element.executeJavaScript(extractionSource(...))` | 返回值直接带回 payload，无常驻注入、无 console 通道 |
| push 通道 | guest `console.log(IMPORT_PREFIX + nonce + JSON)` → webview `console-message`；备用：气泡同时 `window.open('https://dsh-chat-embed.invalid/import#nonce&text')`，壳拒绝窗口并经 `onOpenRequested` 中继（OAuth 同一条通道） | 壳在 `will-attach-webview` 删光 preload 等偏好（sandbox guest），`ipc-message` 不存在；console 是唯一幸存的 guest→embedder 事件，popup 中继独立于它。两条通道都发，`receivePush` 1.5s 内按文本去重。nonce 每次 mount 重生，旧文档喂不进当前 mount；选区在**气泡出现时**捕获（站点 mousedown 会清选区，点击时再读会是空的） |
| 适配器层 | `GUEST_ADAPTERS[providerId].extract.{conversation,lastRound,selection}` | 函数经 `toString()` 序列化进 guest，必须自包含（仅依赖 `guestPrelude` 发布的 `dceText/dceMd/dceUserBefore`）；加站点 = 加一条条目，管线不动。已接入：DeepSeek（`.ds-markdown` + 结构化用户回合定位）、ChatGPT（`[data-message-author-role]` + `.markdown`，公开长期属性）、Gemini（`user-query`/`model-response` 自定义元素 + `.model-response-text`/`message-content`，问题定位走 3×3 邻域搜索不假设固定布局）；选区提取三站点共用同一函数，避免漂移 |
| 导入管线 | `validateImportPayload` → `formatImport` → `mainSessionId` → `importDraft` | 主会话判据：`uiSession.adapter.current` 快照优先，`retainedBy.mainView > 0` 扫描兜底（同 `UiSession.publishMain`）；`insertQuote` 优先，被拒时 `requestDraftInitialization(..., 'append')`，不覆盖正在输入的内容 |

设计边界：

- `sessions` / `uiSession` / `uiWorkspace` / `conversation` 都在 `inject` 里声明（均为 client 核心 bundle 的服务，所有桌面 profile 都有）：cordis 拒绝访问未声明的服务属性，而且**派生作用域不继承插件的 inject**——`sessions.scope(id)` 返回的上下文上访问 `actx.conversation` 会抛 `cannot get property "conversation" without inject`。正确姿势：从**插件自己的 ctx** 取 `ctx.conversation.input`，把保留作用域传给 `for(actx)`；导入失败只发通知，不拖垮面板。
- DeepSeek 类名是哈希的，`.ds-markdown` 是稳定公开类；用户回合靠 `dceUserBefore` 结构化定位（向上五层找携带文本且不含回答 markdown 的前兄弟子树），不猜哈希类名。站点改版时提取返回 `ok:false`，面板提示「没有可导入的内容」，**不会导入错误内容**；同时 `dceCensus`（候选选择器计数 + main 子节点类名采样）写进 `record.lastEvent`，随诊断卡一键复制，供重新适配选择器。
- 提取在 guest 主世界执行：恶意页面理论上可伪造 console 前缀（nonce 只防旧文档误喂，不防恶意）。自用场景接受；这也是默认草稿而非直发的原因之一。
- 公式：渲染后的数学节点在 `selection.toString()` 里只剩字形。选区提取先 `cloneContents()` 再序列化，遇到 KaTeX/MathJax 的数学节点就从 `annotation[encoding="application/x-tex"]`（或 `script[type="math/tex"]`、`data-tex`）取回 TeX，按行内 `$…$` / 块级 `$$…$$` 重建；只有真的重建出 `$` 时才用 markdown 结果，否则保持原来的纯文本，普通选区不受影响。census 同时统计 `.katex` / `math` 节点数，便于诊断。
- 气泡与提取源码里不许出现 `setInterval`（门禁扫全文，含字符串）。

测试：`test/import.test.mjs`（pull/push/nonce/偏好/草稿回退/通知渲染）；`fake-env.mjs` 的 webview 替身新增 `evaluate(code, node)` 钩子模拟 guest 内执行。工具栏按钮契约由 3 个改为 4 个，`client.test.mjs` 同步更新。
