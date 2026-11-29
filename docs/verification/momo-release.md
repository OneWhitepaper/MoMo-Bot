# MoMo 本地发布候选验证

截至 2026-11-23（Asia/Shanghai），以下候选均为未发布的 `0.1.174`。同一版本号包含不同字节，请按归档 SHA-256 选择证据。没有上传或部署生产；按用户要求暂缓 macOS 系统加密验证，未创建系统账号或启动桌面应用。

## 11 月 23 日：私有 POSIX npm 候选

| 候选 | 暂存树 SHA-256 | npm 归档 SHA-256 | 归档字节 |
| --- | --- | --- | ---: |
| v2：供应商成本、工作区预算 | `d43f940265fdb7498d8dcdd5f1693d8c3472fc189a32660fc0ed9362a0bfe2d9` | `a2c8fe2309a9630b6a9312363280bd95fd329f1c355a8b556e0138d4957f5617` | 23,008,625 |
| v3：品牌标语、支持链接与手动更新界面 | `94b6ecfd4b27c05201dd73b59c5effc2793699dcf19723c8d1e98fb497a7067b` | `eaf40140dd998af1bc55184681aa7e57911333597ae7916f4290391415ec64fb` | 23,008,523 |

[本轮核验收据](evidence/momo-release-2026-11-23/posix-candidates.json)记录了两个包的准确路径、真实归档字节与摘要、安装结果、源码摘要和浏览器清理。两份归档各有 2,271 个普通文件，逐个与对应暂存目录核对路径、大小和内容；`dist/` 外 1,971 个文件在两个包之间连权限也相同。用最终源码、空 Vite 环境目录在新目录重建，v3 的全部 300 个界面文件路径、字节和权限均与包内一致。原 `release/npm`、11 月 22 日的 macOS 目录包和此前的品牌证据均未替换。

- **实际安装。** 分别打包、安装 v2、v3 到临时目录，完成假引擎对话，确认预算和品牌经重启保留。另以 npm 11.6.2、Node 24.13.0 从 v3 再安装一次，让操作系统从隔离的 `PATH` 找到安装后的 `momobot`。`momobot --version` 返回 `0.1.174`，同一命令可启动和停止服务；两次监听进程的父进程和入口路径均匹配已安装的 CLI。测试在本机 POSIX 的 npm 本地安装目录执行，关闭 npm 安装脚本，未做系统级全局安装。
- **成本和预算。** 指定的 v3 同一轮运行 [BYOK 与跨月提醒](spend-cap.md) 和[工作区备份恢复](workspace-backups.md)，3/3 通过。供应商报价 0.018 USD、已在途的估算 0.0048 USD 和显式零价分开记录，新调用在重启前后均收到 `409 spend_cap`；两个 UTC 月各只提醒一次。此处费用只用于运行端预算，模型钱包实扣由 New API 负责。
- **品牌和更新。** 两个独立的 Chromium 页面显示各自的名称、Logo、颜色、图标、帮助链接及 About 标语，同时保留上游归属。当服务器仅返回本机版本、未给出发行源版本时，菜单显示手动更新、当前 `0.1.174` 且不可执行更新。另行验证托管公开页默认/无效配置回退及断联重启保留；Nuxt 控制台的两个账号有单独的设置保存与运行端确认记录。这些场景没有串成已登录托管端的完整链路。
- **实测范围。** 浏览器五组场景通过，未捕获的 JS 例外为 0。有 24 次预期的未登录请求返回 401，另有 6 次外部 favicon 请求被测试主动阻断；没有打开外部帮助站。最终清理核对了 7 个进程、12 个监听端口和临时目录。独立源码复核覆盖 11 份测试文件中的 121 项及另外 13 个边界（含八种安装方式、旧页面重载和中英文版本显示）。这些数字与 105 项定向结果有重合，不能相加。旧桌面 updater 专用路径本次未运行，当前 preload 不暴露此接口。

重放实际安装时必须传入本轮要验证的私有包绝对路径；下例不使用日常数据或默认端口：

```sh
node --experimental-strip-types --input-type=module -e \
  'import {qualifyNpmRuntime} from "./scripts/platform-release/npm-runtime-fixture.ts"; await qualifyNpmRuntime(process.argv[1])' \
  "$MOMO_NPM_CANDIDATE"
```

## 11 月 23 日：v4 记忆预算提示与安装

[v4 核验收据](evidence/momo-release-2026-11-23/posix-v4.json)记录新版私有运行包。暂存树 SHA-256 为 `2a0e1f228240dba74aaaa0472165322da0a0efc66e9e55b9d1265e911ef22441`，npm 归档为 23,010,049 字节，SHA-256 为 `b81db4df697d1fd245447fa997ac87d2035eeb57a886dee8192123bbfda4f114`。逐项复查了全部 2,271 个归档文件。与 v3 相比只有五个服务器输出改变，300 个界面文件的内容与权限相同；品牌和手动更新的 v3 界面证据保留。

在临时目录用 npm 11.6.2、Node 24.13.0 再安装 v4，通过隔离 `PATH` 调用已安装的 `momobot`。实际对话、两次启动、进程身份、重启后品牌保留和预算拒绝均通过。BYOK、两个 UTC 月各提醒一次，以及记忆步骤触顶后的停叫、中文和英文提示也在同一 v4 包上验证。详见[用量上限复现说明](spend-cap.md#installed-candidate-memory-upkeep)。

另有[独立 Linux v3 证据](evidence/momo-release-2026-11-23/isolated-workflows.json)：固定 Linux arm64 Node 24.19.0 容器，普通用户、断网、只读根。空 npm 缓存缺 `@1password/sdk`，离线安装失败。直接执行解包内的 CLI 通过版本、帮助、启动及回环健康页检查。容器与临时输入已按准确 ID 清理。该结果只说明解包后可以启动，本轮 Linux 不计为 npm 安装或 H5/Fleet 验收。

## 11 月 22 日：服务器与共享 npm 暂存

打包清理排除了Electron Node测试、fixture与五处过期服务器测试输出；编译排除覆盖嵌套的`server/**/testing/**`。旧产物被增强后的检查器拒绝，新服务器含1947个文件，npm暂存包含2271个文件。检查器只查显式规则和传入的合成密钥标记；本轮没有传入标记，不能据此声称扫描了任意秘密或完整源码来源。

```sh
node --experimental-strip-types --test scripts/platform-release/artifact-check.node-test.ts scripts/platform-release/npm-archive.node-test.ts
node --experimental-strip-types scripts/platform-release/artifact-check.ts npm /absolute/candidate/npm /absolute/evidence/npm-inventory.json
node --experimental-strip-types --test scripts/platform-release/npm-runtime.node-test.ts
```

11 月 22 日的实际安装夹具读取当时的 `release/npm`，私有复制、打包并比较归档内每个文件的大小与SHA256；用空HOME/config/cache和关闭安装脚本的官方npm安装，再比较安装字节。启动安装目录中的CLI，确认HTTP监听者为该CLI的直接子进程且入口位于安装包。假引擎完成一轮精确回复后，将正预算设为已消费金额的一半，验证重启前后均返回`409 spend_cap`，品牌与Bot保留。调用CLI通过当前Node执行安装脚本，未证明PATH命令的shebang或可执行位调用。

Linux实际工具进程预检发现，共享模型地址的第二个凭据别名仍可能保留原始凭据。修复让每个别名都读取原始地址并独立创建代理授权；58项定向测试和独立复核通过。旧候选的Home/Team预检失败记录保留，不能用旧npm安装通过记录认定Linux工具边界通过。

修复后重新构建的候选实际安装与行为验证1/1通过，用时40.98秒。归档为23,000,915字节，SHA256为`dda7cf0eab691bb76f7fa645fcd0f7976eb10c9cb1310c816fe320ded03c87df`。服务器暂存树SHA256为`a4f3721788f423f6ce11a2ae9c0fb8fee6552a753d01251ba8280332388341e9`，npm暂存树为`847ef44f5013ba25f4f025b46e0563048b17498c93bf18978a823e9aab307ca9`。文件数仍分别为1947和2271；新的打包服务器smoke也通过。

本轮同时验证了修复后的子进程收集与清理夹具：实际安装运行记录含两个服务器PID、十个退出0且管道自然关闭的直接子进程，没有超时或输出溢出，临时根已删除。独立核查重新计算了归档及全部2271个候选文件的摘要，并确认记录中的PID和临时根均已消失。夹具的12项定向用例、严格类型检查和lint通过，涵盖输出上限、继承管道、终止升级、写日志失败及所有者变化；无法确定管道或进程清理时保留临时根。该夹具不能枚举已重定向输出的脱离进程。

此前清理候选的归档`bea98527fbb150184fd485112aa617f8f81b678958a67f51bc3cd4feb1e6db58`及依赖安装120秒超时记录保留。新旧安装均记录依赖树和安装时lock摘要；lock随私有安装清理，事后无法重新读取其字节，也不保证将来registry依赖解析完全相同。后续源码改变需要重建并重新绑定受影响证据。

## 11 月 22 日：macOS 桌面内容（未启动）

本机使用已有Electron43.7.9构建了arm64目录候选，`--publish never`、禁用签名身份发现且未公证。Mach-O仅有链接器ad-hoc签名，没有开发者签名或发布资质。候选尚未启动。

```sh
node --test scripts/platform-release/desktop-content.node-test.mjs
node scripts/platform-release/desktop-content-check.mjs '/absolute/MoMo bot.app' /absolute/evidence/desktop.json
```

检查器绑定ASAR、独立UI、服务器树、Info.plist、可执行文件、macOS图标以及十份版权声明的字节。它验证MoMo名称、`com.onewhitepaper.momobot`标识、`momobot`协议、版本与Mach-O架构；拒绝缺失界面入口、HPKE声明、plist、图标或启动文件。界面和单个资源采用文件数、单文件及总字节上限，拒绝符号链接、多重硬链接和测试/私有文件。

修复凭据别名后重新构建的实际候选位于`/private/tmp/momo-r4-broker-mac-ed0y1n1f/output/mac-arm64/MoMo bot.app`，含325个ASAR文件、300个独立UI文件及1947个服务器文件。服务器字节与上述新候选逐项一致。ASAR SHA256仍为`5cfd8bb10c81c6b4a94304562fa18093151ce075ddab0f23d12b97919d8a7e54`，UI树仍为`cac2d179ed6a0874acbddb68a496bdda0d985b00a54b011364ffa7c992353240`；图标摘要与当前`build/icon.icns`一致。内容检查修复的9项回归测试及独立复核通过。检查器要求输入与报告目录在检查期间不被修改；内容检查不证明可执行行为、系统凭据存储、签名、公证、其他操作系统或vendor框架完整性。

## 未完成门槛

桌面实际启动、系统凭据存储、Linux Fleet完整运行包与生命周期、跨服务恢复及当前候选综合验收仍分别开放。支付和托管认证有独立未验收门槛。`enterprise/`仍保留，不能用上述包内排除或单项通过代替完整删除验收。
