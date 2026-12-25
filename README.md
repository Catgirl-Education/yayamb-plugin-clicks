# yayamb-plugin-clicks

为 [YAYAMB](https://github.com/Catgirl-Education/yayamb) 开发的独立 **左右键操作** 插件（按 YAYAMB 独立插件仓库规范实现，包含 `api.ts` / `runner.ts` / `web.tsx` 三端入口与 Open API v1 支持）。

## v1.1.5 与附身交接

- 普通手动点击、射线、瞄准和挂机预设沿用 `v1.1.0`（`eff54db`）的行为。保留 `v1.1.3` 的控端失联授权、操作代次与租约。
- **从 v1.1.2 或 v1.1.3 迁移机器挂机预设时，请先人工复核站位、视角和实际命中方块。** 旧预设可以直接读取，解析时忽略 `eyeHeight` 和 `targetBlock`。正常启动预设、手动续上和重连时均不按这些字段校验眼高或目标方块。
- 搭配支持目标预览的 `possess 1.1.0` 使用。进入附身、退出交还及左右键各自首次执行前，双方分别计算目标。插件只读预览实际点击射线，检查区块加载、射程、方块状态、命中面和实体身份。即使授权有效，任一侧无法确认同一目标也会保持暂停。首包前仍需核对双手、槽位及授权，期间断联或重启须人工确认。首次执行通过后恢复普通周期规则，不持续锁定方块。
- 睡眠时立即停点并松手，保留周期计划，起床后需手动续上。怪物模式转头后复核原实体和距离。盔甲架模式仅在确认攻击后才允许再次敲音符盒。
- 附身自动交还需要双端配套更新。仍在使用旧版附身插件时，建议先手动暂停左右键，退出后核对再续上。

## 功能一览

### 左键模式（仅主手，互相替换）

- **单次左键**：攻击准星 3 格内实体（含玩家）；对着方块或空气仅挥手，不发挖掘包。
- **周期左键**：按当前准星每隔指定 tick（1–1200）攻击一次，不自动瞄准、不挖掘。
- **盔甲架模式**：优先自动瞄准并攻击 3 格内最近盔甲架（忽略遮挡）；若 3 格内无盔甲架，主手右键最近可见的音符盒一次并等待盔甲架重新出现（默认 20 tick，可调 1–1200）。盔甲架模式下右键模式不可用。
- **怪物模式**：启动时先定位 3 格内最近敌对生物并转头一次，之后按设定间隔（默认 10 tick，可调 1–1200）沿准星攻击敌对生物（忽略方块遮挡，不移动、不追踪、不打玩家）。

### 右键模式（支持主手 / 副手 `offhand`）

- **单次右键**：准星对着实体交互，对着方块交互/放置（支持空手触发音符盒），对着空气使用手持物品并在下一 tick 自动松手。
- **周期右键**：按设定间隔（1–1200 tick）重复右键，每次在下一 tick 松手（不支持持续长按吃东西或蓄力）。

### 挂机预设与武器校准（按单只 Bot 独立持久化到 PostgreSQL）

- **保存预设**：保存当前 Bot 的维度、坐标、朝向（yaw/pitch）、快捷栏槽位、当前运行中的周期左右键配置，以及主手剑类武器指纹（忽略耐久损耗与铁砧惩罚）。
- **校准武器**：用当前主手持有的目标剑更新已有预设的武器指纹，不动坐标和左右键设置。
- **启动预设**：校验同维度且在保存点 1.5 格以内、未开窗（支持坐在矿车/船等载具上保存与启动），自动从背包/快捷栏装备匹配指纹的剑（或切换快捷栏）、恢复朝向并启动周期左右键；切换预设或续上失败若已改动朝向或手持物品且无法可靠还原，会直接停止旧动作并提示，避免沿用新物品或新方向误点。
- **在线定点保护**：仅对通过预设启动的定点挂机生效（暂停续上及掉线重连后仍保留此规则）；运行中若跨维度或偏离预设原点超过 1.5 格，将在下一次点击前自动暂停并保留原点供手动续上。普通手动开启的周期操作不加在线定点限制。
- **混合操作**分别记录左右键的来源。恢复期间停止一侧，另一侧继续恢复。续上手动动作会保留仍在运行的预设所需的物品和朝向。主手物品与预设指纹不符时，会在下次点击前自动暂停。
- **表隔离**：数据保存在插件专属表 `plugin_clicks_presets`，随 Bot 删除自动级联清理。

### 组合与安全规则

- **同 tick 冲突与互斥规则**：普通周期左键与周期右键可同时运行，同一 tick 冲突时右键优先（右键间隔 ≥ 2 tick 时普通周期左键会自动顺延 1 tick 错开；若右键设为 1 tick 且每 tick 持续命中，普通周期左键会被持续跳过，双侧并用建议右键间隔 ≥ 2 tick）；**盔甲架模式下右键模式不可用**（严格互斥，需先停掉一侧再开启另一侧）；怪物模式在独立右键开启期间自动暂停。
- **操作控制**：支持单侧停止、**暂停操作**（保留同一轮周期动作及坐标/朝向，先后单侧停止左右键可合并续上，成功切换预设后旧暂停记录作废）、**续上操作**（回到暂停点 1.5 格内自动恢复朝向并续上）、**取消操作**（停止并清除记录）以及查看**操作状态**；其他长任务（如仓库扫描、寻路或背包操作）占锁期间自动让路暂停。
- **平台动作协调**：周期点击通过 `runAction` 获取动作锁，API 指令直接使用宿主已持有的同一把锁。装备、转头等操作占锁时，状态可能来自上次读取。若暂停、取消或单侧停止返回 409，该指令未生效，原操作可能仍在继续。请在占锁任务结束后重试并核对左右键状态。
- **控端失联**：收到 Runner 暂停通知或本地连续 7 秒没有完整心跳时，立即停点并松开右键。只保留周期计划，单次操作不重放。收到含 `clicks` 的心跳后，仍须 API 按本次恢复令牌实时复核插件启用状态、Bot 在线期望、挂载、所有者权限和白名单。API 每 3 秒检查一次，单轮最多并发查询 4 个 Bot。令牌仅限本次恢复使用，从取出起 5 秒有效，装备或转头期间过期则转为手动续上。心跳、磁盘记录、定时器都不能自行续点。控制面板的宿主“等待指令”标记可能滞后，左右键以插件状态为准。
- **恢复校验**：同进程游戏意外重连也要重新授权。确认后才校验存活、窗口、同维度与原位 1.5 格范围、绑定物品与朝向。交互距离采用 API 最新配置。死亡、切维、位置或物品不符、频繁中断、切换预设途中失联时保守暂停，核对后可手动续上。盔甲架联动保留已敲过音符盒的阶段，怪物模式尚未定位时重新查找目标。
- **托管更新与重启**：`prepare` / `suspend` 冻结动作，原进程 `resume` 后等待新的完整心跳和 API 确认。跨进程更新若收到普通 `stop`，按主动停机清档。缺少本进程写入的恢复记录且无法核对 `launchId` 或 `pluginEpoch` 时，旧档只供人工核对续上。停用、卸载、主动停止和会话身份变化清除自动与手动计划。手动暂停、取消或停止的侧不会自动恢复。
- **模式兼容**：轻量挂机模式缺少地形和射线能力，不支持左右键。共享池若未提供独立 Bot 身份，不能发起自动恢复。未开启轻量模式但关闭物理位移时使用 50ms 定时器驱动。

## 本地接入方式

### 方式一：直接克隆到主仓库 `plugins/clicks/`

```bash
git clone https://github.com/Catgirl-Education/yayamb-plugin-clicks.git plugins/clicks
pnpm plugins:generate
pnpm build
```

### 方式二：通过 `DATA_DIR/plugins-local.json` 自动同步（无需改主仓库）

在 `DATA_DIR/plugins-local.json` 中加入：

```json
{
  "plugins": [
    {
      "id": "clicks",
      "name": "左右键操作",
      "description": "支持单次/周期左右键（含副手）、盔甲架联动音符盒、怪物定向、挂机预设与武器校准及掉线自动恢复",
      "scope": "bot",
      "repo": "Catgirl-Education/yayamb-plugin-clicks",
      "defaultRef": "main",
      "dependencies": [],
      "enabledByDefault": false
    }
  ]
}
```

随后运行 `pnpm plugins:sync && pnpm build`，在管理后台「插件管理」启用本插件，再在「Bot 插件」为指定 Bot 挂载即可。

## 本地测试

在 YAYAMB 主仓库根目录执行以下命令。子进程测试直接运行构建后的 `apps/runner/dist/child.js`，修改插件后需重新构建。

```bash
node scripts/build.mjs runner
node --import tsx --test "plugins/clicks/*.test.ts"
```

## API 接口

### Web 内部接口

- `GET /api/plugins/clicks/:botId/status`
- `POST /api/plugins/clicks/:botId/action`
- `GET /api/plugins/clicks/:botId/presets`
- `POST /api/plugins/clicks/:botId/presets`
- `POST /api/plugins/clicks/:botId/presets/:name/calibrate`
- `POST /api/plugins/clicks/:botId/presets/:name/start`
- `DELETE /api/plugins/clicks/:botId/presets/:name`

### Open API v1（供客户端 Mod / 脚本通过 Bearer Token 调用）

- `GET /api/v1/plugins/clicks/:botId/status`
- `POST /api/v1/plugins/clicks/:botId/action`
- `GET /api/v1/plugins/clicks/:botId/presets`
- `POST /api/v1/plugins/clicks/:botId/presets`
- `POST /api/v1/plugins/clicks/:botId/presets/:name/calibrate`
- `POST /api/v1/plugins/clicks/:botId/presets/:name/start`
- `DELETE /api/v1/plugins/clicks/:botId/presets/:name`

示例（`/api/v1/plugins/clicks/:botId/action`）：

```json
{ "action": "use_once", "offhand": false }
```
