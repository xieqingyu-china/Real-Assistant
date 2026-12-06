<div align="center">
  <img src="docs/assets/collaboration-banner.png" alt="谢清宇工作室 × Real Assistant 项目合作图" width="100%">
</div>

# Real Assistant（真智能助手）

**一句话交代任务，让桌面助手调用本机工具执行，并把可检查的结果带回来。**

Real Assistant 是谢清宇工作室制作的 Windows 桌面应用。主窗口用于设置模型与连接 Android 设备；桌面悬浮头像可以随时打开快捷对话。项目面向 Windows x64，源码采用 MIT 许可证。

## 功能

- **桌面快捷入口：** 可拖动的悬浮头像与快捷对话窗口；关闭快捷窗后仍可从头像继续当前会话。
- **多模型配置：** 支持 ChatGPT 账号、OpenAI 兼容接口、多个模型服务商、自定义接口和本机 Ollama；可查询模型、手动填写模型 ID、测试并保存配置。
- **本机任务执行：** 通过独立运行的 Codex CLI 调用 Windows 工具和处理文件。执行权限受当前 Windows 账户权限约束。
- **Android 设备操作：** 通过 ADB 连接并授权 USB 调试的 Android 手机，查看设备状态并执行常见快捷操作。
- **任务进度与文件结果：** 查看流式进度、停止任务、打开默认成果目录。

## 下载与安装

最新 Windows x64 安装包见 [Releases](https://github.com/xieqingyu-china/Real-Assistant/releases/latest)。下载 `Real.Assistant-Setup-0.3.2.exe` 后运行安装即可。当前安装包未进行代码签名，Windows 可能显示发布者未知提示。

## 快速开始

1. 启动应用，在「模型设置」中选择 ChatGPT 账号或模型服务商，完成登录或填写接口地址、模型 ID 与 API Key。
2. 测试连接并保存配置。连接测试会向所选模型发送简短请求，服务商可能计费。
3. 在主窗口输入任务，或点击桌面悬浮头像打开快捷对话。
4. 如需使用 Android 功能，在「Android 设备」页连接手机并允许 USB 调试授权。

应用会把模型请求及任务所需上下文发送到用户选择的模型服务。API Key 使用当前 Windows 账户的安全存储能力保存。任务执行可读取、修改文件或系统设置；停止任务不会自动撤销已经完成的更改。

## 开发与构建

需要 Windows x64、Node.js 与 npm。

```powershell
npm ci
npm start
npm test
npm run dist
```

Windows 安装器输出到 `dist/`。图标资源可用 `npm run icons` 重新构建。测试使用 Node.js 内置测试运行器。

## 技术栈

Electron、原生 HTML/CSS/JavaScript、Node.js、Codex CLI、ADB、electron-builder。模型接口支持 Responses 与 Chat Completions 兼容路径，应用包含对应协议适配层。

## 项目资料

- [项目与技术说明](docs/项目说明.md)：架构、模型与设备配置、权限、数据存储和实测记录。
- [谢清宇工作室](https://github.com/xieqingyu-china)：工作室主页。
- [MIT 许可证](LICENSE)

Real Assistant 名称与图标用于识别本项目；第三方服务名称、标志和依赖分别归其权利人所有。项目不代表这些服务提供商背书。


