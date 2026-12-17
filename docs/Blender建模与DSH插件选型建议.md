# Blender 建模与 DSH 插件选型建议

调研时间：2026-12-17 20:21（Asia/Shanghai）；安装记录更新时间：2026-12-17 20:28。首轮只调研和推荐，没有安装插件。用户随后选定 sixtysevenlf 的 dsh-blender-plugin，实际安装稳定版 3.0.6 与配套 Blender 扩展的结果见文末；未生成模型，没有改游戏代码，版本仍为 v3.8.62_2026-12-16。

## 结论

方案可行。Blender 作为离线的建模与导出工具，前端继续使用原来的 Three.js 管线；Blender 及其插件不进入游戏运行时，也不成为玩家设备的依赖。资产可以是机体、舰船、建筑、组件或地图；最先适合落地的是外形独立的建筑、道具和外部机体，座舱和地形需要同时保留交互器件、碰撞与高度采样，风险最高。

现有环境能满足纯脚本路线的起点。本机已安装 Blender 5.3.1，程序位于 `D:\ProgramData\Blender_5_3\blender.exe`，不在 PATH 中。只读执行 `blender --background --factory-startup --version` 成功；最小 `bpy` 无头检查输出 `DSH_BPY_SMOKE_OK 5.3.1`；工厂启动环境存在内置的 glTF 2.0 导出操作。当前运行 DSH 0.3.0-rc.3，Desktop 配置，内置运行时 Node 24.22.3。因此不需要额外安装付费插件或第三方建模插件才能开始导出；DSH 插件主要提供结构化的操作工具、预览质检、作业管理与技能说明。

以下均为社区第三方插件，不是 DeepSeek 或 Blender Foundation 的官方插件。本机已加载的官方可选插件目录没有 Blender 相关条目。版本、星标和下载量只是 2026-12-17 的发布信息快照，不等于安全审计或本机兼容认证。

## 候选插件

| 候选 | 发布与维护信号 | 主要能力 | 用在本机前要知道 |
| --- | --- | --- | --- |
| [dsh-blender-plugin（sixtysevenlf）](https://github.com/sixtysevenlf/dsh-blender-plugin)，[npm](https://www.npmjs.com/package/dsh-blender-plugin)，[发布资产](https://github.com/sixtysevenlf/dsh-blender-plugin/releases) | npm 稳定标签 3.0.6，预发布标签 3.1.0-alpha.1；GitHub 约 2544 星，npm 上月 14242 次下载；BSD-3-Clause，附带 Blender 扩展为 GPL-3.0-or-later | 社区热度与迭代最充分的一类。GUI 优先，在打开的 Blender 会话中查看场景、运行持久 `bpy`、截视口、参数化建模、装配检查、质检及导出 GLB、FBX、OBJ；无 GUI 时可提交后台作业 | README 注明 Blender 4.2 LTS 为已验证版本，4.x 可能可用，5.x 尚未验证；你的 5.3.1 属于未验证范围。需要先安装它随仓库发布的 `dsh_blender_bridge.zip`，且不要与其他 Blender 智能体桥接同时启用。当前主分支 README 讲的是 3.1 alpha，安装时不要默认把 alpha 当稳定版 |
| [dsh-blender-studio（STARDUSTLC666）](https://github.com/STARDUSTLC666/dsh-blender-studio)，[npm](https://www.npmjs.com/package/dsh-blender-studio) | npm 稳定版 0.6.2，2026-12-12 发布；GitHub 约 3 星，npm 上月 4046 次下载；MIT | 定位是建模、布光、质检、渲染到导出的生产工作台。7 个工具、9 个技能，支持无头脚本、四视角质检、多机位渲染、GLB 查看，以及 GLB、FBX、OBJ、STL、`.blend` 导出；实时 Live Bridge 为可选功能 | README 声明支持 Blender 3.6 至 5.x，并称在 Blender 5.3.0 实渲验证，和本机 5.3.1 最接近，但未在本机实测。插件更新时间较近、社区规模小，功能面更大，审阅和排障成本也更高。默认关闭的在线资产检索不符合本项目只用自有或原创素材的原则，继续保持关闭 |
| [dsh-blender-mcp-bridge（XuezuoYS）](https://github.com/XuezuoYS/dsh-blender-mcp-bridge)，[npm](https://www.npmjs.com/package/dsh-blender-mcp-bridge) | npm 稳定版 0.1.6，2026-12-12 发布；GitHub 约 5 星，npm 上月 1681 次下载；MIT | 面向已经采用 Blender MCP Add-on 的路线，把官方 Blender MCP Add-on 包装成 DSH 可用的桥接，并附带建模技能 | README 要求 Blender 5.1 以上和 Blender MCP Add-on，且安装插件后会识别 Blender 的 Python 并调用 pip 安装辅助环境。本机 5.3.1 满足版本门槛，但还缺这个 Blender Add-on，额外依赖和授权面比纯无头路线大 |
| [Blender for DeepSeek Harness（sweetpoints）](https://github.com/sweetpoints/dsh-blender-plugin) | 仓库 HEAD 标记 1.1.1；无 GitHub Release，也不是同名 npm 包；约 0 星；GitHub 未识别到许可证 | 轻量无头路线，提供读取 `.blend` 摘要、运行 `bpy`、渲染单帧和四视图质检，并随包提供技能 | 每次工具调用都新起一个 `blender --background`，调用间不保留状态，必须保存工程或重建场景。作者只在 macOS 的 Blender 5.3 验证。成熟度、许可与 Windows 验证均不足，只列为实验性备选，不建议作为第一轮生产接入 |

## 如何选择

1. 现有 Blender 5.3.1 不打算再装别的版本，先审阅 dsh-blender-studio。它的功能覆盖建模、可视质检、渲染和 GLB 导出，官方声明兼容范围包含本机版本，但要用小场景实测后才能确认。
2. 更看重成熟的实时建模交互，且愿意使用其验证过的 Blender 4.2 LTS，或接受在 5.3.1 上先做兼容验证，审阅 sixtysevenlf 的 dsh-blender-plugin。若选择它，先讨论采用稳定版 3.0.6 还是明确同意尝试 3.1.0-alpha.1；本轮不替你决定。
3. 已经准备使用 Blender 官方 MCP Add-on，再考虑 XuezuoYS 的桥接。它多一层 Python 环境自动安装，不能当成只装一个 npm 包就结束。
4. sweetpoints 仅用于愿意承担实验风险的轻量无头尝试，不作为默认选择。

第一轮只选一套主桥接，避免同时启用两套会操作 Blender 的扩展。用户已明确选择 sixtysevenlf 的 dsh-blender-plugin，因此本轮只安装这一套的稳定版和配套扩展，未安装其他候选；实际结果见文末。

## 前端读取与打包路线

以下为建议方案，尚未写代码或验证。

当前前端没有直接读取 GLB 的能力。`index.html` 通过普通 `<script>` 按序加载 `lib/three.min.js` 和 `src` 下各脚本，只有 Three.js r149 UMD 与 Toy 类型声明，没有 GLTFLoader；源码也没有 GLB 或 glTF 的读取路径。现有 `assets/` 只放图片和标志，3D 外形主要由各原版类在运行时生成。

建议仍以 `.blend` 保存可编辑源文件，以嵌入贴图的 `.glb` 作为 Blender 到项目的中间产物。导出时应用变换、清理节点命名、去掉影棚灯光相机和背景，只保留游戏真正需要的网格、UV、材质参数和必要节点信息。原版前端优先增加一个统一的资产读取适配层，在构建阶段或入库前把模型整理成普通脚本可加载的几何缓冲与材质数据；运行时继续使用现有 Three.js r149，避免依赖在线服务，也避免 `file://` 下直接 `fetch` 模型跨域失败。直接引入匹配 r149 的 GLTFLoader 并读取外部 `.glb` 也是一条路，但必须单独验证 `file://`、手机 WebView 和包体上传限制，目前均未验证。

`tests/pack-release.py` 会把发布目录下的文件都收进 zip，本身没有按扩展名拦截；平台上传对 `.glb` 之类新后缀是否接受未验证。即使 GLB 能上传，也仍要解决运行时读取问题，不能把导出成功等同前端可用。模型应进入成品仓和最终发布包，资源地址用相对路径，不设运行时下载。

## 必须保留的共用入口

| 资产类别 | 当前共用入口 | 接入时必须保持的内容 |
| --- | --- | --- |
| 敌机、友机、僚机与远程玩家代理 | `src/09-enemy.js` 的 `AC.Aircraft`；单人及 AI 由 `src/12-game.js` 生成，多人代理也调用同一个类，见 `src/24-mp-battle.js` | 在同一个原版类里替换或加载外形，单人与多人自动共用。机体局部轴、尺度、原点、损伤判定、灯光昼夜、解体碎片与尾焰发射点 `AC.Cockpit.NOZZLES` 不得因换模型失真 |
| 海面与陆地的舰船 | `src/18-sea.js` 的 `AC.Ship`，单人海战与联机海岸线的舰队都使用它 | 舰艏和舷侧朝向、甲板边界、弹射道、炮塔可命中位置、近防炮控制对象和沉没表现属于玩法几何，不可被一张外观网格覆盖。把外观零件挂回原节点，不改变权威逻辑的位置 |
| 海岸线、岛屿与场景建筑 | `src/05-world.js` 的 `_buildSea`、`_buildCoast` 等原版世界构建流程 | 地形不仅要看起来正确，还要与 `groundHeightAt` 的地面高度、出生点、空气墙、雷达和弹着判定一致。重复小建筑、树木优先沿用实例化批次，新增贴图与材质仍要服从昼夜和材质档 |
| 座舱与仪表 | `src/06-cockpit.js` 的 `build`、`buildTail`、`updateInstruments` 及 HUD 投影链 | 它与相机眼位、HUD 玻璃、仪表屏幕、摇杆和按键动画强耦合。适合先把静态内饰或外部装饰做成独立零件再挂回原节点，不能直接把整个座舱换成不可交互的导入网格 |

同一资产只能有一份内容源。多人层不得另造简版模型或另挂一套材质；替换必须在原版共享构建函数内生效，这样单人和多人会同步换装，也符合项目第 1 至 3 条原则。

## 验证与资产底线

- 调研阶段已验证：三份必读文件已读；无待处理的旧请求；本机 Blender 5.3.1 可无头启动并执行只读 `bpy`；工厂启动下有 glTF 2.0 导出；DSH 运行时版本与 npm 发布元数据已核对。
- 调研阶段尚未验证，其中安装与连接部分已在文末补验：候选插件在本机的安装、启用和权限；选定的 3.0.6 与本机 Blender 5.3.1 的真实连接；实际建模、渲染、导出效果；GLB 经适配后在桌面和手机上的显示、性能、包体大小及平台上传；任何模型替换后的单人与多人回归。其他候选未安装、未验证。
- 只使用本项目自有或原创生成的网格、贴图与说明图，不下载第三方模型或素材包来补资产。插件即使提供 CC0 检索也保持关闭，除非项目规则另行明确允许。
- 首个试点建议选体量小、边界清楚且不牵动飞控与命中的原创资产，先打通从 `.blend` 到导出、前端读取、单人与多人共用、昼夜与材质档、移动端性能和成品同步的整条链路，再扩展到机体和完整地图。

## 安装与验收结果

用户于 2026-12-17 20:26 选定 [sixtysevenlf/dsh-blender-plugin](https://github.com/sixtysevenlf/dsh-blender-plugin)。按仓库当前 npm 标签安装稳定版 `dsh-blender-plugin@3.0.6`，没有安装 `3.1.0-alpha.1`。

- DSH 侧：通过插件管理器安装，返回 `enabled: true`、`application: applied`。Desktop 配置的依赖已是 `dsh-blender-plugin: 3.0.6`，bundle 列表已包含 `dsh-blender-plugin`。当前会话已动态注册直连、场景、计划、作业、事务等 `blender_rt_*` 与 `blender_viewport` 工具，以及 `blender-modeling` 技能；后端报告插件 v3.0.6，运行时文件哈希与磁盘一致。
- Blender 侧：安装 npm 包内随附的 `addon/dsh_blender_bridge.zip`。其 SHA-256 为 `3d08939f2fc0efe1d744887f928140a4d7333a88965c9e564058298042b43684`，与 GitHub `v3.0.6` 的 `SHA256SUMS` 一致。使用 Blender 5.3.1 自带的 `extension install-file -r user_default -e` 安装并启用，落在当前用户的 `AppData\Roaming\Blender Foundation\Blender\5.3\scripts\addons\dsh_blender_bridge`，同时更新了该用户的 `userpref.blend`。
- 联调验收：新启动一个空白 GUI Blender 实例并自动连接，后端监听 `127.0.0.1:9877`，addon 监听 `127.0.0.1:9876`。`blender_viewport(op="doctor")` 返回 `kind: "ok"` 和“通道健康：TCP + ping + bpy 往返都通”；`get_addon_info` 报告 Blender 5.3.1、DSH Blender Bridge 1.11、协议 11。只读 `bpy` 查询返回默认场景 `Scene`、3 个对象、未保存文件路径，没有改动场景。
- 隐私与素材开关：`get_telemetry_consent` 返回 `false`。PolyHaven、Hyper3D、Sketchfab、Poly Pizza、Hunyuan3D 五个在线素材集成均为关闭状态，15 条相关命令被挡住；后续不启用这些素材源。

已验证插件已安装、启用且本机连接可用。尚未验证 DSH 重启后的持久加载、实际建模、渲染、导出与前端读取；本轮未生成模型，也未改项目源码或游戏版本。测试用 GUI Blender 由本轮打开并保持连接，可直接继续使用；若它被关闭，可用 `blender_viewport(op="launch")` 重新拉起并连接。
