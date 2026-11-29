# MoMo Linux arm64 离线用户目录交付件

2026-11-23（Asia/Shanghai），冻结 v4 npm 归档已装配为一份未发布的 Linux arm64 用户目录运行包。包内携带 Node 24.19.0、MoMo 原包及其固定 npm 依赖。目标安装器只写显式指定的全新用户目录；目标端无需 npm、系统 PATH 上的 Node 或网络。

本轮是 Fleet Task 3 的交付件子集。没有接入 Fleet 发行记录或执行工作区升级、回滚、服务管理、特权 runner 或 H5，也没有完成这些功能的验收。

## 固定身份

| 对象 | SHA-256 |
| --- | --- |
| v4 源 npm 归档（23,010,049 B） | `b81db4df697d1fd245447fa997ac87d2035eeb57a886dee8192123bbfda4f114` |
| 最终离线交付件（93,919,011 B） | `2592535f5ddc7759c30b93f0e4f186e8c7764cc3c4871ee41f6454b8bfac05d5` |
| 交付清单 `manifest.json` | `b15a4d3e2340af4ba05b315e98bbbc1e9f0cd4228ab066ff8159f9256126d3e9` |
| npm lock | `a004a35551964370f0a4d0598f035a266f38435907fbec6de466ebcb84041239` |
| 包内 Node | `3e53e5ff5eaa922f1b4308312d50da9091db62d40b87716ad36c60b347e7f984` |

源归档来自 `/private/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/momo-npm-evidence-Mn5oAe/artifacts/momobot-0.1.174.tgz`，始终只读。最终交付件位于本机 `.superpowers/sdd/2026-11-23-momo-linux-offline-v4/replay-2/momobot-linux-arm64.tgz`；`resolve-3` 中的独立构建归档与它完全相同。

实际构建、重放和目标镜像固定为 `sha256:c133efe216ffb6e785ed9a8be55a29fcb86775e8008ae0a9f0ed6af4f175bb03`，实际环境为 Linux arm64、Debian 12、glibc 2.36、Node 24.19.0、npm 11.17.0。没有拉取镜像或推送发行版。

## 构建与重放

[`linux-offline-run.py`](../../scripts/platform-release/linux-offline-run.py) 使用已存在的精确本机镜像和明确的 Docker Unix socket。三个阶段都使用专有容器及新目录、UID/GID 10001、只读根文件系统、无 capabilities、no-new-privileges、无发布端口、私有 HOME/cache 和只读输入。没有挂载用户 HOME、npm 配置、凭据或 Docker socket。

`resolve` 阶段允许构建容器通过官方 `https://registry.npmjs.org/` 获取依赖。npm 使用空配置、固定本地 MoMo 归档和 `--ignore-scripts --no-audit --no-fund`，先生成 lock，再核对全部 registry tarball 的 HTTPS 官方域名、精确版本和 SHA-512 SRI，之后才执行 `npm ci`。lock 包含 26 个 registry 条目，其中包含其他平台的 optional 条目；交付件只装入该 Linux arm64 环境选择的依赖。

`replay` 阶段使用第一次构建冻结的 lock 和专有缓存，在另一台 `network=none` 容器内运行 `npm ci --offline`。所有文件顺序、权限、tar 用户/组与时间、gzip 时间均固定，两份最终归档字节和摘要完全一致。MoMo 自身的 2,271 个文件在装配后逐个核对路径、大小和 SHA-256；交付清单共 2,712 个文件。包内保留 MoMo LICENSE/NOTICE、Node LICENSE 和依赖包自带文件。

在本机重放时，将下面变量设为实际的绝对路径；输出目录必须全新：

```sh
MOMO_SOURCE=/absolute/path/to/the/frozen/momobot-0.1.174.tgz
MOMO_IMAGE=sha256:c133efe216ffb6e785ed9a8be55a29fcb86775e8008ae0a9f0ed6af4f175bb03
MOMO_DOCKER_ENDPOINT=unix:///absolute/path/to/docker.sock
MOMO_RESOLVE=/absolute/new-resolve-output
MOMO_REPLAY=/absolute/new-replay-output

python3 scripts/platform-release/linux-offline-run.py resolve \
  --archive "$MOMO_SOURCE" \
  --archive-sha256 b81db4df697d1fd245447fa997ac87d2035eeb57a886dee8192123bbfda4f114 \
  --image "$MOMO_IMAGE" --endpoint "$MOMO_DOCKER_ENDPOINT" --output "$MOMO_RESOLVE"
python3 scripts/platform-release/linux-offline-run.py replay \
  --archive "$MOMO_SOURCE" \
  --archive-sha256 b81db4df697d1fd245447fa997ac87d2035eeb57a886dee8192123bbfda4f114 \
  --image "$MOMO_IMAGE" --endpoint "$MOMO_DOCKER_ENDPOINT" \
  --locked-source "$MOMO_RESOLVE" --output "$MOMO_REPLAY"
```

本机控制脚本使用 `/usr/local/bin/docker` 和 `/private/tmp`，没有将其宣称为任意构建宿主的通用安装器。目标运行包本身不依赖这些宿主路径。

## 普通用户安装

先根据独立发行记录核对交付件摘要，再解包。`MOMO_STAGE` 必须是全新解包目录；`MOMO_INSTALL` 的父目录必须已存在、归当前用户所有且不可被组或其他用户写入。

```sh
MOMO_DELIVERY=/absolute/path/to/momobot-linux-arm64.tgz
MOMO_STAGE=/absolute/new-extraction-directory
MOMO_INSTALL=/absolute/private-parent/momobot-v4
printf '%s  %s\n' \
  2592535f5ddc7759c30b93f0e4f186e8c7764cc3c4871ee41f6454b8bfac05d5 \
  "$MOMO_DELIVERY" | sha256sum --check -
mkdir -m 700 "$MOMO_STAGE"
tar -xzf "$MOMO_DELIVERY" -C "$MOMO_STAGE"
"$MOMO_STAGE/momo-linux-arm64/runtime/node" \
  "$MOMO_STAGE/momo-linux-arm64/linux-offline-install.mjs" \
  --destination "$MOMO_INSTALL"
"$MOMO_INSTALL/bin/momobot" --version
"$MOMO_INSTALL/bin/momobot" --help
```

安装器拒绝 root、错误平台、源目录内部的目标、已有目标目录、损坏清单、内容不匹配、符号链接及多重硬链接。写入失败会保留不完整目录，不覆盖旧安装或自动删除不明内容；包装命令需要完成收据且不存在安装中标记。安装期间应保持解包源不变。用户目录所在文件系统需要允许执行包内二进制。

版本更新应安装到另一个全新用户目录，再按自己的服务部署流程验证和切换。本脚本没有停止、覆盖或升级已有服务的权限或流程。

## 实际目标验收

最终 `target-4` 在独立禁网容器中完成 25 项检查。PATH 只有安装目录和基础系统命令目录，实际确认找不到系统 Node/npm；依赖缓存从开始到结束保持为空。

- 安装后的 `momobot` 从 PATH 解析到自己的包装命令；版本为 `0.1.174`，帮助页正常。
- `@duckdb/node-api` 实际创建内存数据库并查询出 `42`；resvg 实际将合成 SVG 转为 PNG；1Password SDK 与 WASM 实例加载成功，没有创建认证客户端或调用其服务。
- `momobot serve --local` 启动运行端。`/api/health` 的 PID 是该 CLI 的直接子进程，UID 为 10001，可执行路径是安装包内 `runtime/node`，服务器入口位于安装包内；本地 HTML 返回 200。
- CLI 正常停止后，直接运行端 PID 为 ESRCH，本地监听为 ECONNREFUSED；所有受控子进程的输出流关闭。安装前后清单与字节保持一致。

目标容器自己的 `/work` tmpfs 显式允许执行二进制；它仍然禁网、非 root、没有 capabilities，宿主输入保持只读。最终 resolve/replay/target 三个容器均按完整 ID 和 owner 标签检查后删除；再次 inspect 得到针对对应完整 ID 的不存在错误。各自临时输入逐个校验摘要后删除，父目录确认 ENOENT。

早期失败记录保留：第一次 Docker copy 无法读取工作 tmpfs；第一次目标探测假定 shell 缺失命令返回 1，而实际为 127；第二次目标因 tmpfs 默认 noexec 无法执行包内 Node。这些夹具问题均有独立失败记录和清理收据。先前 `12c5…` 归档也曾通过目标验证，但最终以表内 `259253…` 归档及其独立重放/目标记录为准，不合并两份候选的验收数字。

源码校验采用显式文件：

```sh
node --test scripts/platform-release/linux-offline.node-test.mjs
pnpm exec oxlint --deny-warnings \
  scripts/platform-release/linux-offline-core.mjs \
  scripts/platform-release/linux-offline-install.mjs \
  scripts/platform-release/linux-offline-build.mjs \
  scripts/platform-release/linux-offline-target.mjs \
  scripts/platform-release/linux-offline.node-test.mjs
```

8 项定向测试与上述 lint 通过。本轮只证明这份精确归档在记录的 Linux arm64/glibc 镜像内能离线安装、加载相关依赖并启动普通本地服务；没有验证其他架构/发行版、真实模型对话、支付、托管登录、桌面凭据存储或 Fleet 生命周期。验收使用的合成数据随精确容器删除；原 v4 源归档和共享 release 未改写。

## Fleet 候选首轮验证

2026-11-23，独立源码快照 `e0bf87f26fffb784b989e42a3177eff457d6b9c0` 生成带 Fleet 来源标记的 npm 候选，SHA-256 `b4aa81dd1c9ff4b2035c976d23f58ad70bbc6f9be8928abcc6973e29910cca3a`。用同一固定镜像分别执行 `resolve --fleet`、`replay --fleet` 和 `target --fleet`。装配与禁网重放都得到 94,060,623 字节、2,718 个文件的归档，SHA-256 `89df62cd3b24edfcd2bf7aa83159f595abc69e578da6b8aeb5a2d30c52c2d990`。

装配、重放和目标安装的历史记录路径分别为 `/private/tmp/momo-fleet-linux-candidate.5XEOq0/resolve/summary.json`、`/private/tmp/momo-fleet-linux-candidate.5XEOq0/replay/summary.json` 和 `/private/tmp/momo-fleet-linux-candidate.5XEOq0/target/result/target-report.json`。这些临时目录现已不存在，路径仅保留为历史来源说明。禁网目标以 UID 10001 使用包内 Node 启动本地服务，检查 PID 与页面，停止后确认进程和监听端口消失；三个容器及各自输入目录均已清理。同一归档另经过[Fleet 普通用户暂存](momo-fleet-bootstrap.md)。

本轮产物保留为验证样本。独立复核指出：源码标记未证明构建依赖来自冻结安装，验证器未绑定包内锁文件或实际加载 Fleet 原生模块，阶段输出中的 `fleet-release.json` 先于最终验收生成。上述记录不能作为 Fleet 可发布声明或主机安装许可。

## Fleet 离线发行本地验收

2026-11-23，源码快照 `7d03fef6675c205d9e070758ef013a5024b30f65` 从空依赖目录使用冻结的 pnpm 锁安装构建依赖，把运行时 npm 锁及原生来源记录随 npm 候选封存。`resolve --fleet` 和禁网 `replay --fleet` 的归档均为 **94,057,255 字节**，SHA-256 `8b71ba8e0d74d75256408f7246a1eccaa3f17cd6bcae94ac90a44c2f3690d68d`。两步均不生成发行描述。

独立目标容器以普通用户安装该重放归档，用包内 Node v24.19.0 加载经过摘要核对的 Fleet 原生模块并启动服务，28 项通过。`target --fleet` 只在最终目标检查与清理确认后生成本地发行描述。容器和临时输入目录均已按身份复核清理。三阶段记录的历史路径为 `/private/tmp/momo-fleet-offline-fixed.Ar33vh/verification.json`；该临时目录现已不存在，路径仅保留为历史来源说明。同一归档用于[私有持久安装及重试](momo-fleet-bootstrap.md#private-fleet-installation-and-retry)的独立测试，不能作为主机激活许可。
