# DLS 下载器界面（dls-ui）

给 [DLS 下载引擎](https://github.com/Jestions-dev/dsh-download-server) 补的一个面向普通用户的操作界面。

DLS 本身是 DeepSeek Harness 的持久下载队列插件，自研分段引擎、断点续传都很扎实，
但官方目前没有面向人的界面（作者说下一版才做）。我们「开源真探」真测完之后，
顺手给它写了这个界面，源码直接公开，谁都能用、都能改。

## 在线演示 / 测试链接

- **网页演示**：https://www.toolpro.cc/tool/dls-downloader （界面交互演示，本地版也在此页下载）
- **本地版直下**：https://www.toolpro.cc/downloads/dls-ui-local.zip （Windows 解压双击即用，32MB）

## 功能

- 粘贴链接添加下载（支持一行一个、批量添加）
- 多段并行下载，分段数可选（1 / 4 / 8 / 16 / 32）
- 任务列表：文件名、大小、进度条、每段进度、速度、剩余时间、状态
- 暂停 / 继续 / 取消 / 移除，全部暂停、全部继续
- 断点续传：暂停或进程重启都不丢进度，继续时只补缺口
- 概览数字卡 + 实时速度曲线，状态筛选（全部 / 下载中 / 已暂停 / 已完成），任务搜索
- 设置下载目录与默认分段数
- 电脑 / 手机双端响应式：桌面宽屏、手机窄屏卡片堆叠大按钮
- 操作习惯参考了 ariaNg 等成熟下载器 Web 界面（只学布局交互，未使用其代码）

## 截图

桌面端：

![桌面端](docs/desktop.png)

手机端：

![手机端](docs/mobile.png)

## 安装与启动

需要 Node.js 18+。界面本身零第三方依赖，下载能力来自 DLS 引擎。

```bash
# 1. 克隆 DLS 引擎（与本项目放同一目录下）
git clone https://github.com/Jestions-dev/dsh-download-server.git
cd dsh-download-server && npm install && cd ..

# 2. 启动界面
cd dls-ui
node server.mjs
```

浏览器打开 http://127.0.0.1:18923 即可使用。服务默认只绑本机 127.0.0.1，不对外暴露。

可选环境变量：

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` | 监听端口 | `18923` |
| `DLS_ENGINE` | DLS 引擎 `lib/engine/index.js` 的路径 | `../dsh-download-server/lib/engine/index.js` |

如果你的网络需要走代理，设置 `HTTPS_PROXY` 后会自动启用（本地地址直连）。

## 与 DLS 的关系

- 本项目只是界面层，不包含、不修改 DLS 引擎代码；下载、续传、校验全部由 DLS 引擎完成。
- 暂停 = 中断引擎任务，已下载分段保存在 `parts/` 目录；继续 = 同一任务重新运行，引擎按磁盘上的分段长度恢复，只补缺口。
- 任务与设置保存在本地 `tasks.json`，下载文件默认存 `downloads/`。

## 致谢

- DLS 作者 [Jestions-dev](https://github.com/Jestions-dev) 与 dsh-download-server 项目：引擎是真的，续传是真的。
- ariaNg 等成熟下载器 Web 界面：操作习惯与布局思路的参考。

## 许可证

MIT，见 [LICENSE](LICENSE)。

## 本地版（双击即用）

不想装 Node、不想敲命令，用本地绿色包：解压后 Windows 双击
START-Windows.bat自动打开界面（内嵌 Node 运行时，约 32MB）；
macOS 双击 start-mac.command、Linux 运行 start-linux.sh（需 Node.js 18+）。
下载默认存到系统「下载」文件夹，关闭浏览器窗口后程序自动退出，进度可续传。

## v1.0.7 更新

- 修 http 直链探测失败：新增预探测（HEAD + GET Range 双路、多套 UA 策略），探到总长传给引擎，续传布局稳定不再反复掉单流（`total size unknown`）；http 探不通或探不到大小自动试 https 并在界面提示。
- 源站不支持 Range 时自动降单连接并明说，不再分段报错；HEAD 不声明 Accept-Ranges 时用 GET Range 确认，不误判单连接。
- 链接带中文/空格文件名不再在空格处截断（截断后探测必 404），统一百分号编码。
- 错误提示全面中文化：403/404/401/域名解析/连接拒绝/证书/磁盘满/无权限/文件已变化/不支持分段，各说清怎么办。
- Windows 启动脚本去掉无条件 pause：关浏览器约 20 秒后程序退出、黑窗口自己关；Ctrl+C 可立即停止；只有异常退出才停住看错误。
- 界面：版本号、自动切换/降单连接提示条、剩余时间小时/分格式、已完成任务「打开所在文件夹」、复制链接按钮；下载进度每 5 秒落盘。
- 本地绿色包内嵌引擎探测补丁：416 响应的 Content-Range 总长也认。

## v1.0.3 更新

- 修复百度网盘等长直链点击下载无反应：改用浏览器 User-Agent 请求源站（部分源站拒非浏览器 UA 回 403），文件名从 Content-Disposition 还原真名。
- 链接校验失败、接口报错直接显示在弹窗里，不再点了没反应；缺协议的域名自动补全，只剩参数后半段的明确提示粘贴完整链接。
- 开始下载按钮有「正在添加…」反馈，添加成功有提示。

## v1.0.4 更新

- 百度网盘 pcs 直链（`*.pcs.baidu.com`）自动用网盘客户端 User-Agent + `Referer: https://pan.baidu.com/` 请求（浏览器 UA 会被回 403）；403 时自动依次换 UA/Referer 策略重试（客户端 UA → 浏览器 UA+Referer → P2SP 客户端 UA），都失败才报错并说明已重试套数。
- 其他源站 403 时也会自动带同源 Referer 重试一轮。

## v1.0.5 更新

- 大文件下载中途被源站重置连接（ECONNRESET）不再整任务失败：分段重试次数提高、指数退避，连接重置走重连续传；整轮失败自动退避后按原分段布局续传，并发逐轮折半（8→4→2→1），已下进度不丢。
- 文件名中文乱码修复：Content-Disposition 按 UTF-8/GBK 智能解码（百度等源站常塞 GBK 字节），旧任务乱码名续传时自动还原真名。
- 本地包内文件名全 ASCII（DLS-Downloader/START-Windows.bat 等），Windows 资源管理器解压不再乱码。
- 说明：本地绿色包内嵌的 DLS 引擎带一处抗重置补丁（重连退避+并发上限），界面源码本身仍只调用引擎接口。

## v1.0.6 更新

- 探文件大小不再只信 HEAD：HEAD 被源站拒绝（403/404/405）或不给长度时，自动改用 GET `Range: bytes=0-0` 探测总长（清华源等镜像 HEAD/GET 策略不一致），探到总长照常多段并行，不再掉进单流兜底。
- 403/404 错误信息友好化：修复 v1.0.5 一处正则笔误导致友好提示没生效、界面裸报英文 `stream-failed: single stream failed: HTTP 403` 的问题；现在会说明已换 UA/Referer 策略重试、链接可能过期或文件已被源站删除。
- 说明：本地绿色包内嵌引擎带探测补丁（HEAD 失败转 GET Range 探测），与 v1.0.5 抗重置补丁同在包内。
