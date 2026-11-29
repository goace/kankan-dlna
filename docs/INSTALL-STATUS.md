# 安装状态与验证范围

## 当前状态

- 操作系统范围：只支持 macOS。
- 浏览器范围：Google Chrome 和 Microsoft Edge。
- 共享宿主：两个浏览器引用同一份 `native/run-host.sh`。
- 扩展 ID：`ahpleepfjabpoplhokoedppjmjblkonp`。
- Edge 安装：保持默认；不传浏览器的安装或卸载命令仍作用于 Edge。
- Chrome 安装：使用 `--browser chrome`。
- 双浏览器安装：使用 `--browser all`。
- 日常浏览器配置：安装和卸载脚本都不修改，扩展需要手动加载或移除。
- 稳定安装包：运行 `npm run package` 后生成到 `dist/kankan-dlna/`。

## 浏览器宿主目录

Edge 清单：

```text
~/Library/Application Support/Microsoft Edge/NativeMessagingHosts/com.kankan.dlna.json
```

Chrome 清单：

```text
~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.kankan.dlna.json
```

共享程序：

```text
~/Library/Application Support/KankanEdgeDLNA/
```

`KankanEdgeDLNA` 是兼容旧版本的目录名。程序目录里的扩展和宿主由两个浏览器共用。

## 安装

从项目根目录运行：

```sh
# Edge，保持旧版默认行为
bash scripts/install.command

# Chrome
bash scripts/install.command --browser chrome

# 两个浏览器
bash scripts/install.command --browser all
```

更新共享程序和清单：

```sh
bash scripts/install.command --browser all --force
```

已有共享程序完整且当前浏览器清单已经指向它时，重复安装返回
`already-installed`。已有共享程序完整但另一浏览器尚未注册时，脚本只增加缺失清单，
不会替换另一浏览器的注册。

如果同名清单指向其他程序，脚本默认拒绝覆盖。确认需要替换后，再加 `--force`。

## 手动加载扩展

Chrome：

1. 打开 `chrome://extensions`。
2. 打开「开发者模式」。
3. 点击「加载已解压的扩展程序」。
4. 选择安装输出里的 `extensionPath`。
5. 确认扩展 ID 是 `ahpleepfjabpoplhokoedppjmjblkonp`。

Edge：

1. 打开 `edge://extensions`。
2. 打开「开发人员模式」。
3. 点击「加载解压缩的扩展」。
4. 选择同一个 `extensionPath`。
5. 确认扩展 ID 是 `ahpleepfjabpoplhokoedppjmjblkonp`。

日常 profile 不会被脚本切换。加载后的扩展也不会由安装脚本自动刷新。

## 停止和清理

扩展「停止」按钮会通知电视停止，并关闭本机中转。检查默认端口：

```sh
lsof -nP -iTCP:38991 -sTCP:LISTEN
```

命令没有输出，表示默认端口没有监听器。

## 卸载

先在浏览器扩展管理页手动移除扩展，再运行：

```sh
# Edge
node scripts/uninstall.js

# Chrome
node scripts/uninstall.js --browser chrome

# 两个浏览器
node scripts/uninstall.js --browser all
```

卸载一个浏览器时，脚本检查另一个浏览器的清单。另一个清单仍引用共享宿主时，脚本
保留程序和对应清单。只有两个清单都不再引用共享宿主时，脚本删除
`~/Library/Application Support/KankanEdgeDLNA/`。

同名清单如果不指向本项目共享宿主，脚本会跳过该清单，并保留程序目录。重复卸载同样
安全。

## 验证命令

```sh
npm test
npm run test:edge
npm run test:chrome
npm run verify
npm run package
npm run test:package
```

`npm test` 只绑定 `127.0.0.1`。`npm run verify` 执行静态清单检查和宿主健康检查，
不创建网络监听器。隔离浏览器测试使用临时安装目录、临时浏览器 profile 和环回模拟
接收器，不发送真实 DLNA 发现，也不启动电视投屏。

`npm run test:package` 从 `dist/kankan-dlna/` 运行安装和卸载脚本。它验证两个浏览器
注册、重复安装、分别卸载和最终删除共享目录。
