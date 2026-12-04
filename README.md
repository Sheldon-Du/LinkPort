# LinkPort

Windows 下载管理器与 Chrome、Edge 浏览器扩展。支持普通文件下载、磁力和 BT 任务、系统托盘常驻，以及网页视频提取。

## 构建与安装

1. 在 Windows x64 从仓库目录运行 `powershell -ExecutionPolicy Bypass -File .\Build.ps1`，需要系统的 .NET Framework 4.x。
2. 打开同目录下的 `LinkPort.exe`，点击「浏览器接入」。
3. 在 Chrome 或 Edge 的扩展管理页开启开发者模式，加载 `browser-extension` 文件夹。

详细用法见 [LinkPort 使用说明](LinkPort-使用说明.md)和[合并扩展说明](browser-extension/README.md)。
