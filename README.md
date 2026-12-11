# yayamb-plugin-clicks

为 [YAYAMB](https://github.com/Catgirl-Education/yayamb) 开发的独立 **左右键操作** 插件（按 YAYAMB 独立插件仓库规范实现，包含 `api.ts` / `runner.ts` / `web.tsx` 三端入口与 Open API v1 支持）。

## 功能一览

### 左键模式（仅主手，互相替换）
- **单次左键**（`attack once`）：攻击准星 3 格内实体（含玩家）；对着方块或空气仅挥手，不发挖掘包。
- **周期左键**（`attack interval <1–1200>`）：按当前准星每隔指定 tick 攻击一次，不自动瞄准、不挖掘。
- **盔甲架模式**（`attack armorstand [1–1200]`，默认 20 tick）：优先自动瞄准并攻击 3 格内最近盔甲架（忽略遮挡）；若 3 格内无盔甲架，主手右键最近可见的音符盒一次并等待盔甲架重新出现。
- **怪物模式**（`attack monster`）：启动时先定位 3 格内最近敌对生物并转头一次，之后每 10 tick 沿准星攻击敌对生物（忽略方块遮挡，不移动、不追踪、不打玩家）。

### 右键模式（支持主手 / 副手 `offhand`）
- **单次右键**（`use once [offhand]`）：准星对着实体交互，对着方块交互/放置（支持空手触发音符盒），对着空气使用手持物品并在下一 tick 自动松手。
- **周期右键**（`use interval <1–1200> [offhand]`）：按设定间隔重复右键，每次在下一 tick 松手（不支持持续长按吃东西或蓄力）。

### 组合与安全规则
- **同 tick 冲突**：普通周期左键与周期右键可同时运行，同一 tick 冲突时右键优先；盔甲架与怪物模式在独立右键开启期间自动暂停。
- **操作控制**：支持单侧停止、**暂停操作**（保留周期动作及坐标/朝向）、**续上操作**（回到暂停点 1.5 格内自动恢复朝向并续上）、**取消操作**（停止并清除记录）以及查看**操作状态**。
- **平台动作协调**：所有点击与瞄准通过 `runAction` 互斥执行，仓库扫描、寻路或背包操作运行期间自动让路，不抢占操作。
- **控制后端失联保护**：控制后端断联（触发 Runner 7 秒租约暂停）时立即停止所有周期点击，重启 API 重连后**不会自动续点**，等待新指令。
- **模式兼容**：开启「轻量挂机模式」时明确提示无法使用；关闭「物理位移」但未开轻量模式时自动回退 50ms 定时器驱动。

## 本地接入方式

### 方式一：直接克隆到主仓库 `plugins/clicks/`
```bash
git clone https://github.com/xiaodi23333/yayamb-plugin-clicks.git plugins/clicks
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
      "description": "支持单次/周期左右键（含副手）、盔甲架优先攻击联动音符盒、怪物定向攻击与暂停续上",
      "scope": "bot",
      "repo": "xiaodi23333/yayamb-plugin-clicks",
      "defaultRef": "main",
      "dependencies": [],
      "enabledByDefault": false
    }
  ]
}
```
随后运行 `pnpm plugins:sync && pnpm build`，在管理后台「插件管理」启用本插件，再在「Bot 插件」为指定 Bot 挂载即可。

## API 接口

### Web 内部接口
- `GET /api/plugins/clicks/:botId/status`
- `POST /api/plugins/clicks/:botId/action`
- `POST /api/plugins/clicks/:botId/command`

### Open API v1（供客户端 Mod / 脚本通过 Bearer Token 调用）
- `GET /api/v1/plugins/clicks/:botId/status`
- `POST /api/v1/plugins/clicks/:botId/action`
- `POST /api/v1/plugins/clicks/:botId/command`

示例（`/api/v1/plugins/clicks/:botId/command`）：
```json
{ "text": "attack armorstand 20" }
```
或使用结构化动作（`/api/v1/plugins/clicks/:botId/action`）：
```json
{ "action": "use_once", "offhand": false }
```
