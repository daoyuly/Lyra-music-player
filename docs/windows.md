# Lyra Windows 测试版

目标平台为 Windows 10 / 11 x64。0.1.0 使用 Tauri 2、React 与原生 CSS，沿用本地曲库和播放引擎。Windows 采用独立窗口布局，安装包由 NSIS 生成，支持简体中文和英文，默认安装到当前用户目录。

## 安装与使用

推荐测试 [GitHub Actions 的 MSVC 安装包](https://github.com/daoyuly/Lyra-music-player/actions/runs/52702352138/artifacts/18220758593)，登录 GitHub 后下载并解压。包内附同名 SHA-256 文件。本机 `build/windows/` 是另一份交叉编译产物，两者摘要不同。两个版本均未签名，未在官网发布。请在隔离测试机上核对来源和摘要，遵守系统安全提示。缺少 WebView2 Runtime 的机器需要联网安装运行时。

1. 打开应用，选择含有本地歌曲的文件夹。首批曲目入库后点击「播放」或输入歌名、心情并按回车。离线播放无需 API 密钥。
2. 底部可暂停、继续、重播和换一首。顶部「曲库」查看曲目，「设置」更换文件夹或管理云端授权。
3. 在输入框和其他可操作控件之外按空格切换播放。Ctrl+= 打开设置，Ctrl+Shift+D 打开数据浏览器，输入 `/help` 查看帮助。
4. 关闭窗口后仍驻留托盘。左键切换主窗口，右键选择「退出 Lyra」完全退出。
5. 云端功能默认关闭。Windows 语音播报需要智谱密钥和独立授权，未配置时保留文字。Windows 暂不提供全局键盘活动动态音量。

曲库数据库使用应用配置目录下的 `lyra.db`。密钥与设置由当前 Windows 用户的 DPAPI 保护，保存于 `%LOCALAPPDATA%\com.daoyu.lyra\secrets.dpapi`。请勿把此文件复制给其他用户。

## 在 Windows 打包

准备 Node.js 24、pnpm 10.27、Rust stable MSVC、Visual Studio Build Tools 的「使用 C++ 的桌面开发」组件、Windows SDK 和 WebView2。首次构建需要联网获取依赖。详见 [Tauri Windows 开发环境](https://v2.tauri.app/start/prerequisites/)和 [NSIS 安装包](https://v2.tauri.app/distribute/windows-installer/)。

在仓库根目录打开 PowerShell。

```powershell
cd app
rustup target add x86_64-pc-windows-msvc
pnpm install --frozen-lockfile
pnpm build:windows
```

生成的安装程序位于 `app/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`。后续构建只需在 app 目录执行 `pnpm build:windows`。日常开发使用 `pnpm tauri dev`。

[Windows 构建工作流](../.github/workflows/windows.yml)合入默认分支后，可从 GitHub Actions 手动运行 **Windows x64 installer**，下载 Lyra-Windows-x64 产物。工作流会运行类型检查、前端测试、无需音频输出设备的原生测试，并生成安装包和校验文件。未配置自动发布或代码签名。打包通过后，[安装验收工作流](../.github/workflows/windows-acceptance.yml) 在另一台 Windows Server 2022 虚拟机上下载该包。若没有播放设备，脚本仅在临时托管虚拟机内安装校验过摘要和目录签名的 VB-CABLE。Lyra 安装包不含此驱动。

## Windows Actions 验收

[构建记录](https://github.com/daoyuly/Lyra-music-player/actions/runs/52702352138) 对应提交 `109dce3`。[验收记录](https://github.com/daoyuly/Lyra-music-player/actions/runs/52704299714) 在另一台 Windows Server 2022 x64 虚拟机上运行，使用相同应用源码和同一份安装包。后续工作流已将两步串联，按同一次运行的产物验收。

文件 `Lyra_0.1.0_x64-setup.exe` 的 SHA-256 为 `3bd6a516395477e88986146ed636dda9a0b48c8bfef7d9f672d04aef366b23a3`。解压后可用 PowerShell 核对。

```powershell
Get-FileHash .\Lyra_0.1.0_x64-setup.exe -Algorithm SHA256
```

| 验收项 | 结果 | 证据 |
| --- | --- | --- |
| Windows 构建 | 通过 | MSVC x64、NSIS、类型检查、前端测试和选定 Rust 测试均通过 |
| 安装 | 通过 | SHA-256 一致，静默安装退出码为 0，Lyra.exe 为 AMD64，卸载程序存在 |
| 首次启动 | 通过 | 从安装目录启动，WebView2 显示空曲库，九项云端授权均关闭 |
| 离线导入 | 通过 | 对 Lyra.exe 设置出站阻断规则，将 WebView2 设为离线。设置界面导入带中文和空格的目录，SQLite 中有三首本地 WAV |
| 本地播放 | 通过 | 原生进度从 370 ms 增至 1020 ms，Windows 输出端点峰值 0.015259 |
| 暂停与继续 | 通过 | 暂停 6.5 秒，进度保持在 1212 ms。139 个样本中，末尾 20 个最大值为 0.000154，继续后进度增至 1517 ms |
| 手动切歌 | 通过 | 555 ms 内切到另一首，早于 8 秒测试音自然结束 |
| 自动续播 | 通过 | 第二首播放超过 6.5 秒后，曲目名称与原生播放 ID 自动切换 |
| 重启 | 通过 | 停止进程后重开，设置页读回同一中文路径，DPAPI 文件中未检出明文目录标记 |
| 卸载 | 通过 | 静默卸载后确认安装目录内的 Lyra.exe 已移除 |

[验收附件](https://github.com/daoyuly/Lyra-music-player/actions/runs/52704299714/artifacts/18221427962) 含首次启动和播放截图、播放与重启断言、Windows 输出端点测量值。使用三段本地生成的 44.1 kHz、16 位 PCM 测试音。电平由系统默认输出端点读取，记录播放峰值和暂停期间的变化，要求播放峰值高于 0.0001 且超过暂停末尾 20 个样本最大值的五倍。

### 仍需实机验证

Windows 10 / 11 实体声卡、扬声器与耳机听感，系统目录选择框，交互式安装和 SmartScreen，托盘退出，休眠恢复，无音频设备提示和覆盖升级均未覆盖。没有验证所有编码格式或整机断网。此次使用设置界面输入目录，关闭网络仅针对应用，重启测试通过结束进程完成。
