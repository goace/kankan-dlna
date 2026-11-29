# 测试边界

## 离线测试

`npm test` 使用以下隔离条件：

- 模拟接收器只监听 `127.0.0.1`。
- 模拟设备描述 URL 只允许环回地址。
- 中转服务器只监听 `127.0.0.1`。
- 媒体输入由本机生成的短 MPEG-TS 文件提供。
- 不创建 UDP 组播 socket。
- 不访问真实电视、投影仪或局域网设备。

测试覆盖：

- 目标页和 HLS URL 白名单。
- UA、Referer、Origin 请求头提取，敏感头过滤。
- Native Messaging 长度帧拆包和粘包。
- SSDP 设备描述解析。
- DLNA `SetAVTransportURI`、`Play`、`Stop` SOAP 请求。
- 固定 `/live.ts` 中转输出、MIME 和 MPEG-TS 同步字节。
- FFmpeg 命令使用 `-c copy`。
- 网络切换后第二次开始投屏使用当前接收器子网地址，不复用启动时缓存地址。
- 多网卡时按接收器控制地址选择同子网接口，显式配置地址仅在当前存在时使用。
- 同一投屏会话内两次投递之间切网时，每次投递都重新枚举地址；地址不可用时拒绝发送旧 URL。
- service worker 重新加载后从已播放页面恢复 HLS。
- 短签名捕获超过 15 分钟时标记为可能过期。
- 本地程序已连接但发现无响应、macOS 本地网络拒绝和 VPN 路由错误分开显示。
- 未捕获频道时设备查找仍可成功；描述失败不会被频道状态覆盖。
- SSDP `LOCATION` 限本地网络，HTTP 请求直连并使用超时、重定向和 XML/服务解析。
- 临时目录中的 Edge 默认安装、Chrome 增量安装、双浏览器安装和重复安装。
- 只卸载一个浏览器时保留另一个清单和共享宿主；最后一个清单移除后才删除程序目录。

## 隔离浏览器测试

```sh
npm run test:edge
npm run test:chrome
```

两个测试分别启动临时 `--user-data-dir`，先通过 `scripts/install.js` 在临时共享
目录和临时 `NativeMessagingHosts` 目录完成安装。随后加载安装后的扩展并访问公开
看看新闻页面。native host 强制使用隔离模式，只读取 `127.0.0.1` 上的模拟
MediaRenderer 描述。

测试覆盖扩展捕获、Native Messaging 握手、模拟设备发现，以及描述服务失败提示。
测试不发送真实 SSDP，不调用模拟接收器的播放控制，也不执行真实投屏。

Edge 测试覆盖真实 popup 按钮事件、扩展 runtime 重载恢复、未捕获页面独立查找，
以及 HTTP 503 描述失败在后续 popup 轮询后仍保持可见。

品牌版 Google Chrome 137 及更高版本会忽略普通命令行的 `--load-extension`。Chrome
测试使用 `--enable-unsafe-extension-debugging` 和 `--remote-debugging-pipe`，调用
CDP `Extensions.loadUnpacked` 加载临时扩展。该方式只用于测试，不改写日常 profile。
Chrome 测试验证首次加载后的捕获、握手和发现；调试加载会话主动调用
`chrome.runtime.reload()` 后不会保留 popup 目标，所以重载恢复由 Edge 测试覆盖。

## 打包验证

```sh
npm run test:package
```

该命令重新生成 `dist/kankan-dlna/`，再使用临时共享目录、临时 Edge 宿主目录和临时
Chrome 宿主目录运行打包后的安装与卸载脚本。它检查两个清单指向同一宿主、重复安装
返回 `already-installed`、卸载一方保留另一方，以及卸载全部后删除共享目录。

## 健康检查

```sh
npm run health
```

健康检查只读取 Node、FFmpeg 和扩展标识信息。它不启动 HTTP 监听器，不启动
FFmpeg，不创建 UDP socket，也不访问任何网络设备。

## 手动真实接收器测试

以下步骤只由用户主动执行：

1. 在 Chrome 或 Edge 的目标 profile 加载稳定目录中的扩展。
2. 在看看新闻页面播放东方卫视 4K。
3. 点击扩展“查找”。
4. 选择 LeanCast。
5. 点击“开始投屏”。
6. 确认电视显示 1080p H.264/AAC，且本机中转没有转码高 CPU 占用。
7. 点击“停止”，确认电视停止，`lsof -nP -iTCP:38991` 不再显示监听器。

小米接收器首版仅作为候选设备显示。其协议字段包含 `video/mp2ts`，兼容端点
为 `/live.mp2ts`。

## 既有真机测试记录

2026-11-29 通过隔离 Edge 的真实 popup 路径验证：

- 发现列表包含两台测试接收器。
- 只向首选测试接收器发送 AVTransport 命令。
- `GetTransportInfo` 返回 `PLAYING`。
- 中转保持 1 个电视读取连接，连续观察 30 秒无重连。
- 实际写给电视的累计字节从约 7.77 MB 增至 15.40 MB。
- 验证后发送 `Stop`，当前不播放。

第二台测试接收器只读取了设备描述，没有发送 SetAVTransportURI、Play 或 Stop。

该记录来自修改前使用 Edge 的既有验证。本次 Chrome 支持修改使用隔离 Chrome 和
隔离 Edge 验证扩展与宿主握手，不主动操作真实电视。
