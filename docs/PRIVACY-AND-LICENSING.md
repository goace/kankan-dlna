# 隐私与许可

## 许可范围

`LICENSE` 中的 MIT 许可只覆盖本项目原创代码和文档，版权人为
`马道宽 (Ace)`。第三方名称、商标、图标、内容和未确认权属的材料不受该许可
覆盖。完整边界见根目录 `NOTICE`。

运行时可以调用本机已安装的 Node.js 和 FFmpeg。仓库不分发这两个程序。
它们的安装副本分别适用各自许可。详见 `THIRD_PARTY_NOTICES.md`。

## 隐私约束

- 带短签名的 HLS URL 只存在于扩展和 native host 内存中。
- 扩展公开状态只返回主机名和路径，不返回查询参数。
- native host 播放状态只返回本机固定中转地址，不返回上游 URL。
- native host 丢弃 FFmpeg 标准错误，不保存或转发可能包含上游 URL 的诊断。
- Cookie 和 Authorization 请求头不进入 native host。
- 仓库测试使用环回地址、文档保留地址和合成 URL，不包含家庭设备名。

`tests/privacy.test.js` 使用合成签名 URL 检查公开状态、错误响应和 native
host 标准输出、标准错误。

## 待确认

- `extension/icon.svg` 的创作者、来源和适用许可未确认。发布或再次授权前必须
  确认其权属；当前已从 MIT 授权范围排除。
- 项目名称和界面文案中出现的第三方产品名称仅用于说明兼容性。商业分发前必须
  确认商标使用方式，必要时空格替换为中性名称。
