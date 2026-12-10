# Quota Desk

<p align="center"><strong>别让 Coding Plan 的额度悄悄溜走</strong></p>

<p align="center">
  <a href="https://github.com/AloneAtWar/QuotaDesk/releases"><img src="https://img.shields.io/github/v/release/AloneAtWar/QuotaDesk?display_name=tag&style=flat-square&label=latest" alt="最新版本"></a>
  <a href="https://github.com/AloneAtWar/QuotaDesk/releases"><img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-2e8b66?style=flat-square" alt="支持 Windows、macOS 和 Linux"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/AloneAtWar/QuotaDesk?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <img src="docs/readme/hero.webp" alt="Quota Desk：多平台、多账号、多周期的 Coding Plan 额度监控桌面应用" width="100%">
</p>

<p align="center">
  <a href="https://github.com/AloneAtWar/QuotaDesk/releases"><strong>下载最新版本</strong></a>
  ·
  <a href="CHANGELOG.md">查看更新记录</a>
</p>

Quota Desk 是一个本地桌面额度监控工具。它把不同 Coding Plan、不同账号和不同额度周期集中到同一个窗口，持续展示剩余额度、重置倒计时、使用趋势与周期浪费。

当 5 小时、1 天、7 天、1 个月、1 年等额度在不同时间刷新时，你可以提前知道哪些额度即将重置，并决定接下来优先使用哪个账号。

## 为什么需要 Quota Desk

同时订阅多个 Coding Plan 后，每个账号的额度周期通常不会同步。某个周期快结束时仍剩下很多额度，如果没有及时注意，刷新后便会直接进入下一个周期。

Quota Desk 专门处理这件事：

- 把多个服务商和多个账号放到一个视图中。
- 同时观察短周期、周周期、月周期和余额型额度。
- 记录额度变化，区分真实趋势与关机造成的数据空档。
- 归档周期结束时的剩余额度，长期观察实际浪费情况。
- 用桌面浮窗和系统通知把即将刷新的额度保持在视线内。

## 从剩余额度到使用洞察

<p align="center">
  <img src="docs/readme/insights.webp" alt="Quota Desk 的额度趋势、全年用量热力图和周期浪费统计" width="100%">
</p>

### 额度趋势

每次成功刷新都会记录额度快照。趋势图支持时间范围切换、滚轮缩放、拖动平移和多窗口显隐；程序关闭或查询失败造成的数据空档不会被强行连线。

### 官方用量

DeepSeek、Z.ai、Codex 和 MiniMax 支持逐日用量视图，包括近一年热力图、累计消耗、峰值日、当前连续天数和最长连续天数。各厂商能够提供的统计维度可能不同。

### 本机 CLI 用量

只读解析本机 CLI 落盘的会话数据，提供近一年热力图、Token 构成（输入 / 输出 / 缓存读写）和模型拆分，不与账号额度或官方统计混算。目前支持 ZCode、Kimi Code、Claude Code、OpenAI Codex、GitHub Copilot CLI、Gemini CLI、Grok CLI、OpenCode、OpenClaw、Hermes Agent、DeepSeek Harness、Pi、WorkBuddy、MiniMax Code、Cherry Studio 和 Antigravity（Hub 与 CLI 会话转录）；数据根目录可通过环境变量覆盖（如 `CODEX_HOME`、`GROK_HOME`、`DSH_HOME`、`MINIMAX_HOME`），解析口径与 [ccusage](https://github.com/ccusage/ccusage) 对齐。本机采集只代表当前机器；可在设置中导入其他设备的用量档案并汇总，仍不代表账号在全部渠道的官方用量。

### 周期浪费

固定周期结束时，Quota Desk 会归档当时未使用的额度。浪费视图提供周期柱状图、平均浪费率、累计浪费和可信度标记；长时间关机或厂商提前重置造成的不可靠周期不会计入平均。

桌面主窗口的「···」菜单依次提供「看板」「额度浪费」「本机用量」，可直接打开对应页面；刷新时间和刷新按钮保留在顶部状态栏。全局额度浪费默认看最近一个月，分为四个连续时间段；最近三个月、半年、一年分别显示 3、6、12 根月度柱子。点击柱子查看该段各账号的浪费贡献，再展开账号查看历史周期，停用账号的历史也保留在统计中。周额度与月额度分别统计；累计浪费将每个账号自己的周期总额度记为 1 份，平均浪费按有效周期等权计算，不代表金额或 Token。Antigravity 的 7 天池额度（Gemini 池、Claude·GPT 池、单模型特例池）本质也是周期额度：账号详情的「浪费」页签按池分栏单独查看，全局周额度口径把各池周期一并计入（每个池各记 1 份），参与统计的池按账号实际出现的池自动判定、不写死会员档位。

## 核心功能

| 功能 | 能做什么 |
| --- | --- |
| 多账号总览 | 每个账号一张卡片，用同心圆同时展示多个额度窗口；卡片支持拖动排序 |
| 界面切换 | 从「···」菜单直接打开看板、额度浪费或本机用量 |
| 重置倒计时 | 显示每个额度周期距离重置的时间，悬停可查看具体时刻 |
| 周期明细排序 | 固定按距重置时间从近到远排列，不可用的额度窗口置后 |
| 桌面浮窗 | 常驻桌面顶层，滚轮切换账号，双击打开主窗口，支持大小与长度调节 |
| 防浪费提醒 | 按“刷新前多少分钟”和“至少剩余多少”发送桌面通知 |
| 历史、用量与浪费 | 从实时额度继续追踪趋势、官方逐日用量、本机 CLI 用量和周期浪费 |
| 多账号登录快照 | 独立保存多个 CLI / OAuth 登录，不受当前激活账号切换影响 |
| 账号停用 | 停止巡检但保留凭据、历史和浪费档案，之后可以继续启用 |
| 自定义服务商 | 标准字段映射、高级脚本和 New API 兼容站点模板 |
| 网络与可靠性 | 支持系统代理、手动代理、直连、账号级超时和瞬时错误重试 |
| 桌面集成 | 亮色 / 暗色主题、系统托盘、开机启动和自动更新 |

设置按「外观」「账号」「监控」「数据」「系统」五类组织。各区块默认折叠，显示标题和状态摘要，点击后在原位展开设置；切换分类或重新打开设置时恢复收起。

## 多种账号，一个入口

<p align="center">
  <img src="docs/readme/connections.webp" alt="Quota Desk 支持扫码、设备码、CLI、API Token、cc-switch 和自定义渠道" width="100%">
</p>

添加账号时先选择厂商，再进入对应的登录方式。订阅渠道、CLI 登录和 API / 中转账号使用同一个入口；凭据过期后，支持的渠道可以直接重新扫码、重新授权或重新导入。

## 支持的服务商

| 服务商 | 主要额度 | 接入方式 |
| --- | --- | --- |
| Kimi for Coding | 5 小时、7 天、1 个月 | 手机扫码登录 Kimi 订阅 |
| Z.ai / 智谱 | 5 小时、7 天、1 个月 | API Token |
| DeepSeek | API 余额 | API Token；用量页使用浏览器登录 |
| wlbclub | 1 天、7 天 | API Token |
| Grok | 7 天 | 导入本机 Grok CLI 登录 |
| Grok Bot | 7 天 | 导入本机 Grok Bot 客户端登录 |
| MiniMax Coding Plan | 5 小时、7 天 | API Token；用量页使用浏览器登录 |
| Xiaomi MiMo Token Plan | 1 个月或 1 年 Credits | 浏览器登录小米账号 |
| Claude Code | 5 小时、7 天 | 导入本机 Claude Code 登录 |
| OpenAI Codex | 5 小时、7 天、1 个月 | 导入本机 Codex CLI 登录 |
| Gemini CLI | Gemini Pro、Flash、Flash Lite | 导入本机 Gemini CLI 登录 |
| Antigravity | Gemini 池 5h/7d、Claude/GPT 池 5h/7d、Gemini 4 Argon 周池 | 导入本机 Antigravity 登录（桌面版运行时经本地守护进程取付费档全量视图） |
| GitHub Copilot | 每月 Premium requests | GitHub 设备码授权 |
| New API 兼容站点 | 由站点接口决定 | 自定义服务商中的 New API 模板 |

CLI 和 OAuth 渠道可以保存多个独立账号快照。支持刷新令牌的渠道会在令牌临期或失效时自动续期；同一登录会按账号指纹去重。

### 手机或另一台电脑查看

在主电脑的“设置 → 系统 → 远程查看”展开区块，启用访问服务并设置端口，随后用 [Quota Desk Android App](https://github.com/AloneAtWar/QuotaDesk-Android/releases/latest) 扫描配对信息二维码。Android App 提供设备列表和二维码扫描；添加后通过 WebView 打开同一个远程网页，手机浏览器和另一台电脑也能访问。移动端与桌面端共用额度页面，设置页在远程网页中隐藏，远程网页固定为只读。

手机看板支持下拉刷新：在页面顶部向下拉，先完整露出刷新图标，再继续拉动使圆环填满变绿，松手后由电脑刷新全部账号。距离不足、或松手前退回触发点以内时，只回弹、不刷新。右上角刷新按钮也会刷新全部账号。

同一服务还提供一套面向 agent 与脚本的只读数据接口 `/api/v1/*`（当前额度、额度趋势、本机 CLI 用量的按天/按小时序列、模型/CLI/项目分组、官方逐日用量与周期浪费），统一时间参数与错误码，字段级契约和调用示例见 [docs/api-v1.md](docs/api-v1.md)。同机 agent 可在回环地址免配对码换取令牌；数据不包含凭据、对话内容或绝对路径。

电脑端负责采集和保存额度、历史与浪费档案；官方逐日用量由电脑代为查询，浏览器不会获取账号凭据。设备必须能访问二维码所列地址，电脑也需要保持运行。地址可以来自 Wi-Fi/以太网局域网，也可以来自 VPN 或内网穿透网络；Quota Desk 只提供本机网页服务，不管理网络转发。若使用公网反向代理，请自行配置 HTTPS。配对链接包含访问密钥，只分享给自己的设备；可在桌面设置中重置密钥。

桌面前端开发预览可运行 `npm run dev:lan`，它会绑定所有网络接口；正式远程查看请在桌面应用设置中启用访问服务。

### 从 cc-switch 导入

Quota Desk 可以读取本机 `~/.cc-switch/cc-switch.db`，列出能够识别的账号供选择。API Key 和可识别的官方 OAuth 登录会重新加密保存；重复凭据不会重复导入。

### 数据导入与导出

“设置 → 数据 → 用量档案”管理本机 CLI 用量与外部来源，与下面的账号数据备份分别导入、导出。本机档案会显示来源名称、固定来源 ID、数据版本、记录数量、累计 Token 和时间范围；来源名称可修改。已采集的用量保存在独立数据库中，清理 CLI 原始日志通常不会删除这些记录；尚未采集或此前漏采的记录仍需要原始数据才能补扫。

用量档案默认只导出本机扫描所得，也可选择导出全部来源。文件只包含规范化用量记录、来源元数据和项目标签，不包含账号凭据或对话正文。导入前会按来源预览：新来源新增，较新版本替换该来源的完整快照，重复版本、较旧版本和当前本机来源跳过，同版本内容冲突也跳过。全部来源导出会保留每个来源原有的 ID 和版本，转存不会重新归属。导入来源可改显示名称、暂停计入统计或单独删除；历次导入结果保留在导入历史中。启用的导入来源会与本机记录一起用于用量热力图、模型拆分和只读数据接口。普通导入始终跳过本机来源，不作为本机档案恢复入口；清除应用数据后的来源身份恢复需另行迁移。

也可在“设置 → 数据 → WebDAV 云同步”连接自己的网盘或 NAS。每台设备按设定的同步时间（默认每天 00:00，可设多项）自动上传本机档案，上传完成 5 分钟后再检查一次其他来源，其余时间每 30 分钟检查；支持手动立即同步与失败重试。用量档案上传前压缩并使用共享口令在客户端加密，各设备配置同一个目录和口令即可汇总。同步通过独立版本文件发布，不要求服务支持条件写入或 ETag；云端保留历史版本。删除导入来源后暂停自动接收，可在同步设置恢复。配置说明、加密和文件协议见 [WebDAV 同步说明](docs/webdav-sync.md)。

在“设置 → 数据 → 历史与备份”中可保存和恢复 Quota Desk 数据。备份包含账号、自定义厂商（同一厂商只保存一次）、账号凭据、本地额度历史和周期浪费档案。导入会先显示新增与重复项目数量，再与当前数据合并；已有账号和厂商配置优先保留，重复历史记录不会再添加。

导出文件是未加密的 JSON，包含 API Token、登录快照和网页会话等敏感凭据。请存放在受保护的位置，迁移完成后按需删除临时副本。导入后凭据会重新使用当前系统的 `safeStorage` 加密保存。厂商服务端的逐日用量按需重新查询，不属于本地备份。

## 三步开始使用

1. 从 [Releases](https://github.com/AloneAtWar/QuotaDesk/releases) 下载对应平台的安装包。
2. 打开“添加账号”，选择厂商并按照提示扫码、授权、导入 CLI 登录或填写 API Token。
3. 设置轮询间隔与提醒规则，然后开启桌面浮窗。

## 桌面浮窗与双主题

浮窗会根据可用宽度逐步收起标签和倒计时，支持 80%–300% 等比缩放以及 60%–150% 长度调节。主窗口切换主题时，浮窗会同步更新。

<table>
  <tr>
    <td align="center"><strong>亮色</strong><br><img src="docs/readme/source/screenshots/widget-light.png" alt="亮色桌面浮窗" width="100%"></td>
    <td align="center"><strong>暗色</strong><br><img src="docs/readme/source/screenshots/widget-dark.png" alt="暗色桌面浮窗" width="100%"></td>
  </tr>
</table>

## 隐私与本地存储

- Quota Desk 没有云端账号和后端服务，额度请求由电脑直接发送到对应服务商。
- API Token、OAuth 登录快照和网页会话等敏感凭据使用 Electron `safeStorage` 加密后保存在本机；Windows 使用系统 DPAPI。
- 普通设置、加密凭据、额度历史和周期档案都保存在应用数据目录中。
- 删除账号会同时删除该账号的凭据与历史；停用账号则完整保留数据。

默认数据目录：

| 平台 | 目录 |
| --- | --- |
| Windows | `%APPDATA%\Quota Desk\` |
| macOS | `~/Library/Application Support/Quota Desk/` |
| Linux | `~/.config/Quota Desk/` |

## 完整界面截图

<details>
  <summary>展开查看账号总览、周期明细、趋势、用量、浪费和添加账号</summary>
  <br>
  <table>
    <tr>
      <td align="center"><strong>账号总览</strong><br><img src="docs/readme/source/screenshots/overview-dark.png" alt="账号总览"></td>
      <td align="center"><strong>周期明细与重置时间轴</strong><br><img src="docs/readme/source/screenshots/timeline-dark.png" alt="周期明细与重置时间轴"></td>
    </tr>
    <tr>
      <td align="center"><strong>额度趋势</strong><br><img src="docs/readme/source/screenshots/trend-dark.png" alt="额度趋势"></td>
      <td align="center"><strong>全年用量</strong><br><img src="docs/readme/source/screenshots/usage-dark.png" alt="全年用量热力图"></td>
    </tr>
    <tr>
      <td align="center"><strong>周期浪费</strong><br><img src="docs/readme/source/screenshots/waste-dark.png" alt="周期浪费统计"></td>
      <td align="center"><strong>添加账号</strong><br><img src="docs/readme/source/screenshots/accounts-dark.png" alt="添加账号渠道选择"></td>
    </tr>
  </table>
</details>

## 下载与平台

每个版本的 Release 提供：

- **Windows**：NSIS 安装版和便携版。
- **macOS**：Intel（x64）与 Apple Silicon（arm64）的 DMG / ZIP。
- **Linux**：AppImage。

应用可以定时检查 GitHub Releases。当前安装形式不支持应用内更新时，会打开发布页供手动下载。

## 自定义服务商

除了内置渠道，还可以通过以下方式接入其他额度接口：

- **标准映射**：配置请求地址、认证方式和响应字段路径。
- **New API 模板**：填写站点地址、`accessToken` 和 `userId`。
- **高级脚本**：自定义请求方法、请求头、请求体、变量和响应解析逻辑。

添加或编辑账号时可以先测试连接，再决定是否保存。

## 开发

浏览器开发模式默认使用一份脱敏的固定本机快照，支持完整的趋势、浪费与本机用量预览；官方用量使用独立的固定示例。运行 `npm run dev:demo` 即可，数据来源、关闭方式和手动更新方法见 [浏览器固定数据预览](docs/browser-demo.md)。

```bash
npm install
npm test
npm run dev          # 纯浏览器预览（无桌面能力）
npm run desktop      # 构建后在 Electron 里跑（无热更新）
npm run dev:desktop  # Vite 热更新 + 真 Electron（日常调试首选）
```

`dev:desktop` 会同时启动 Vite 开发服务器和 Electron：渲染代码改动即时热更新，`electron/` 主进程代码改动自动重启应用。托盘、浮窗、通知、DPAPI 等桌面能力全部可用；图标与「远程查看」页面仍取自上次 `npm run build` 的 `dist/`。开发实例默认使用独立数据目录 `%APPDATA%\Quota Desk Dev`（可与常驻的正式版并排运行，首次是空数据，可在设置里用「导出/导入数据」把正式数据导一份过来），加 `--qd-share-data` 启动则直接共享正式数据目录（此时需先退出正式版）。

生成安装包：

```bash
npm run dist:win
npm run dist:mac
npm run dist:linux
```

本地打一个「测试版」便携 exe（不进 CI、不发布，输出到 `release-test/`）：

```bash
npm run dist:test
```

测试版是独立的应用身份（Quota Desk Test），数据目录也是独立的 `%APPDATA%\Quota Desk Test`，可与正式版并排运行；需要贴着真实数据排查时可加 `--qd-share-data` 参数启动以共享正式数据目录。测试版禁用应用内更新，设置页版本号带 `-test` 后缀。

调试面板在所有构建里都可用（不随启动自动弹出）：主窗口按 `F12` 或 `Ctrl+Shift+I` 切换，也可在「设置 → 系统 → 启动与更新 → 打开调试面板」打开。

项目使用 Electron、React 和 Vite 构建，额度数据只在本机处理。

## 支持项目

如果 Quota Desk 对你有帮助，可以请我喝杯咖啡。感谢你的支持。

<details>
  <summary>☕ 展开微信收款码</summary>
  <br>
  <p align="center">
    <a href="docs/readme/wechat-pay.jpg"><img src="docs/readme/wechat-pay.jpg" alt="微信收款码：请作者喝杯咖啡" width="300"></a>
  </p>
  <p align="center"><sub>使用微信扫码，或点击图片查看原图</sub></p>
</details>

## License

[MIT](LICENSE)
