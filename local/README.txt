DLS 下载器 · 本地版（开源真探补的界面 + DLS 引擎）

Windows：解压后双击「START-Windows.bat」，自动打开浏览器界面，不用装任何东西。
macOS：双击「start-mac.command」（需已装 Node.js 18+，没装会提示）。
Linux：运行「start-linux.sh」（需已装 Node.js 18+）。

- 下载文件默认存到你的「下载」文件夹，可在界面设置里改。
- 关闭浏览器窗口后程序自动退出；下载进度保存在 data 文件夹，下次打开可继续续传。
- 界面只在本机 127.0.0.1 打开，不对外暴露；手机同 Wi-Fi 访问暂不支持（本地版定位单机使用）。
- 源码公开：https://github.com/toolprocc/dls-download-ui
- 引擎来自 DLS（Jestions-dev/dsh-download-server，MIT），许可证见 app/ENGINE-LICENSE-MIT.txt。
