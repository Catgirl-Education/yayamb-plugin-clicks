import type { Bot } from 'mineflayer';
import {
  DEFAULT_ARMOR_STAND_INTERVAL,
  DEFAULT_CLICK_REACH,
  DEFAULT_MONSTER_INTERVAL,
  MAX_CLICK_INTERVAL,
  MIN_CLICK_INTERVAL,
  PRESET_RADIUS,
  formatActionLabel,
  type ActiveClickSummary,
  type ClickActionResult,
  type ClickButton,
  type ClickMode,
  type ClickPresetData,
  type ClickStatusSnapshot,
  type PresetRepeatedClicks,
  type RunnerClickCommand,
  type SavedClickPlanSummary,
} from './model.js';
import { getEyePosition, targetAtCrosshair, type ClickEntity, type ClickTarget } from './target.js';
import {
  isPresetWeapon,
  matchesPresetWeapon,
  readPresetWeapon,
  weaponDisplayLabel,
  type InventoryItemLike,
} from './weapon.js';
import {
  isIntentionalDisconnectReason,
  type ReconnectRecoveryPlan,
  type ReconnectStore,
} from './reconnect.js';

type RunAction = <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T>;

type InternalAction = {
  mode: ClickMode;
  interval: number;
  remaining: number;
  offhand: boolean;
  armorStand?: boolean;
  noteTriggered?: boolean;
  monster?: ClickEntity | true;
  located?: boolean;
};

type BotClientLike = {
  write: (name: string, data: Record<string, unknown>) => void;
};

const BUSY_ERROR_RE = /正忙|正在执行动作|背包正在操作/;
const DISCONNECTED_CONTROL_RE = /控制连接尚未就绪|控制后端已断开|Bot 或控制连接尚未就绪/;
const FALLBACK_TICK_MS = 50;
const PHYSICS_STALE_MS = 150;
const LEASE_PROBE_MS = 2000;
const RECONNECT_DELAY_MS = 500;
const RECONNECT_RETRY_MS = 500;
const RECONNECT_MAX_RETRIES = 6;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal.aborted);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolveSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolveSleep(!signal.aborted);
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function toStoppedPlan(plan: ReconnectRecoveryPlan): SavedClickPlanSummary {
  return {
    ...(plan.clicks.attack ? { attack: { ...plan.clicks.attack } } : {}),
    ...(plan.clicks.use ? { use: { ...plan.clicks.use } } : {}),
    dimension: plan.dimension,
    x: plan.x,
    y: plan.y,
    z: plan.z,
    yaw: plan.yaw,
    pitch: plan.pitch,
    ...(plan.weapon ? { weapon: { ...plan.weapon } } : {}),
  };
}

function isBusyError(error: unknown): boolean {
  return error instanceof Error && BUSY_ERROR_RE.test(error.message);
}

function isControlDisconnectedError(error: unknown): boolean {
  return error instanceof Error && DISCONNECTED_CONTROL_RE.test(error.message);
}

function getBotClient(bot: Bot): BotClientLike | undefined {
  return (bot as Bot & { _client?: BotClientLike })._client;
}

export type DescribeItemFn = (
  item: NonNullable<Bot['inventory']['slots'][number]>,
  slot: number,
) => { displayName?: string };

export type ClickControllerOptions = {
  bot: Bot;
  signal: AbortSignal;
  runAction: RunAction;
  trace?: (message: string) => void;
  describeItem?: DescribeItemFn;
  reach?: number;
  leaseProbeMs?: number;
  fallbackTickMs?: number;
  reconnectKey?: string;
  reconnectStore?: ReconnectStore;
  reconnectDelayMs?: number;
  reconnectRetryMs?: number;
  reconnectMaxRetries?: number;
};

/**
 * 绑定到单次游戏连接的左右键点击引擎：
 * - 完整移植小狄版 4 种左键（单次/周期/盔甲架联动音符盒/怪物定向）+ 2 种右键（单次/周期，含副手）；
 * - 普通周期左键与周期右键可同时开启，同 tick 冲突右键优先；盔甲架/怪物模式在独立右键开启期间暂停；
 * - 每次发包与转头通过 YAYAMB 的 runAction 协调，仓库扫描/背包/寻路期间自动让路不抢操作；
 * - 游戏意外掉线重连后自动校验位置（1.5 格内）与预设武器指纹，恢复朝向和周期左右键；
 * - 控制后端失联触发 pause 或主动停止 Bot 时立即清空动作，恢复后绝不自动续点。
 */
export class ClickController {
  private readonly bot: Bot;
  private readonly signal: AbortSignal;
  private readonly runAction: RunAction;
  private readonly trace?: (message: string) => void;
  private readonly describeItem?: DescribeItemFn;
  private readonly leaseProbeMs: number;
  private readonly fallbackTickMs: number;
  private readonly reconnectKey: string;
  private readonly reconnectStore?: ReconnectStore;
  private readonly reconnectDelayMs: number;
  private readonly reconnectRetryMs: number;
  private readonly reconnectMaxRetries: number;

  private reach: number;
  private actions: Partial<Record<ClickButton, InternalAction>> = {};
  private stoppedPlan: SavedClickPlanSummary | null = null;
  private activeWeapon: ReconnectRecoveryPlan['weapon'];
  private runningSnapshot: ReconnectRecoveryPlan | null = null;
  private pendingReconnect: ReconnectRecoveryPlan | null = null;
  private preserveReconnectOnDispose = false;
  private ownUse = false;
  private pausedByWindow = false;
  private pausedByBusy = false;
  private aiming = false;
  private tickInFlight = false;
  private disposed = false;
  private reason = '';
  private attached = false;
  private lastPhysicsTickAt = 0;
  private fallbackTimer?: ReturnType<typeof setInterval>;
  private leaseProbeTimer?: ReturnType<typeof setInterval>;

  constructor(options: ClickControllerOptions) {
    this.bot = options.bot;
    this.signal = options.signal;
    this.runAction = options.runAction;
    this.trace = options.trace;
    this.describeItem = options.describeItem;
    this.reach = options.reach ?? DEFAULT_CLICK_REACH;
    this.leaseProbeMs = options.leaseProbeMs ?? LEASE_PROBE_MS;
    this.fallbackTickMs = options.fallbackTickMs ?? FALLBACK_TICK_MS;
    this.reconnectKey = options.reconnectKey ?? this.deriveBotKey(options.bot);
    this.reconnectStore = options.reconnectStore;
    this.reconnectDelayMs = options.reconnectDelayMs ?? RECONNECT_DELAY_MS;
    this.reconnectRetryMs = options.reconnectRetryMs ?? RECONNECT_RETRY_MS;
    this.reconnectMaxRetries = options.reconnectMaxRetries ?? RECONNECT_MAX_RETRIES;

    this.signal.addEventListener('abort', this.onAbort, { once: true });
    // Prepend so accidental disconnects save recovery state before host plugins.close() disposes us.
    const emitter = this.bot as Bot & {
      prependListener?: (event: 'end', listener: (reason: string) => void) => unknown;
    };
    if (typeof emitter.prependListener === 'function') {
      emitter.prependListener('end', this.onConnectionEnded);
    } else {
      this.bot.on('end', this.onConnectionEnded);
    }
  }

  private deriveBotKey(bot: Bot): string {
    const b = bot as Bot & {
      _client?: { uuid?: string };
      player?: { uuid?: string };
      username?: string;
    };
    return b._client?.uuid || b.player?.uuid || b.username || 'default';
  }

  private readonly onAbort = (): void => {
    this.dispose();
  };

  setReach(reach: number): void {
    if (Number.isFinite(reach) && reach >= 1 && reach <= 6) {
      this.reach = reach;
    }
  }

  isActive(): boolean {
    return Boolean(this.actions.attack || this.actions.use);
  }

  /** 统一指令入口（在 RunnerPlugin.execute 内调用，此时已处于 withPluginAction 锁内）。 */
  async handle(request: RunnerClickCommand, reach?: number): Promise<ClickActionResult> {
    if (reach !== undefined) this.setReach(reach);
    switch (request.action) {
      case 'status':
        return { ok: true, message: this.status().summary, status: this.status() };
      case 'attack_once':
        return this.executeOnce('attack', false);
      case 'attack_interval':
        return this.start('attack', 'interval', request.interval, false);
      case 'attack_armorstand':
        return this.startArmorStand(request.interval ?? DEFAULT_ARMOR_STAND_INTERVAL);
      case 'attack_monster':
        return this.startMonster(request.interval ?? DEFAULT_MONSTER_INTERVAL);
      case 'attack_stop':
        return this.stop('attack', request.remember ?? true);
      case 'use_once':
        return this.executeOnce('use', Boolean(request.offhand));
      case 'use_interval':
        return this.start('use', 'interval', request.interval, Boolean(request.offhand));
      case 'use_stop':
        return this.stop('use', request.remember ?? true);
      case 'pause':
        return this.pauseAll();
      case 'resume':
        return this.resumeStopped();
      case 'cancel':
        return this.cancelAll();
      case 'preset_capture':
        return this.capturePreset();
      case 'preset_read_weapon':
        return this.readHeldWeapon();
      case 'preset_apply':
        return this.applyPreset(request.preset, request.name);
    }
  }

  /** 对当前连接做前置能力与状态检查。 */
  private checkReadyForClick(): string | null {
    if (this.disposed || this.signal.aborted) return '插件会话已结束';
    if (!this.bot.entity?.position) return 'Bot 尚未完全进入世界';
    if (typeof this.bot.blockAt !== 'function' || typeof (this.bot.world as { raycast?: unknown } | undefined)?.raycast !== 'function') {
      return '当前 Bot 已开启轻量挂机模式（缺少地形与射线能力），请关闭轻量模式并重启 Bot 后再使用左右键插件';
    }
    if (typeof this.bot.health === 'number' && this.bot.health <= 0) return 'Bot 当前处于死亡状态';
    if (this.bot.game?.gameMode === 'spectator') return '旁观模式不能执行左右键操作';
    if (this.bot.currentWindow || (this.bot.usingHeldItem && !this.ownUse)) {
      return '请先关闭当前窗口或等待物品使用结束';
    }
    return null;
  }

  /** 立即执行单次左键或右键，直接回执命中目标，便于验证空手右键音符盒等交互。 */
  executeOnce(button: ClickButton, offhand = false): ClickActionResult {
    if (button === 'attack' && offhand) {
      return { ok: false, message: '左键只支持主手，不支持副手', status: this.status() };
    }
    const blocked = this.checkReadyForClick();
    if (blocked) return { ok: false, message: blocked, status: this.status() };

    try {
      this.releaseUse();
      if (button === 'attack') {
        const target = targetAtCrosshair(this.bot, this.reach);
        if (target.kind === 'entity') {
          this.bot.attack(target.entity);
          const name = target.entity.username || target.entity.name || '实体';
          this.reason = '';
          return { ok: true, message: `已单次左键攻击：${name}`, status: this.status() };
        }
        this.bot.swingArm('right');
        this.reason = '';
        return {
          ok: true,
          message:
            target.kind === 'block'
              ? `已单次左键挥手（准星对着方块 ${this.blockNameAt(target)}，不挖掘）`
              : '已单次左键挥手（准星未对准实体）',
          status: this.status(),
        };
      }

      const target = targetAtCrosshair(this.bot, this.reach);
      const handLabel = offhand ? '副手' : '主手';
      const triggered = this.performUse(target, offhand);
      this.reason = '';
      if (this.ownUse) this.ensureAttached();
      if (target.kind === 'entity') {
        const name = target.entity.username || target.entity.name || '实体';
        return { ok: true, message: `已${handLabel}单次右键实体：${name}`, status: this.status() };
      }
      if (target.kind === 'block') {
        const blockName = this.blockNameAt(target);
        const pos = target.position;
        return {
          ok: true,
          message: `已${handLabel}单次右键方块：${blockName} (${pos.x}, ${pos.y}, ${pos.z})`,
          status: this.status(),
        };
      }
      if (triggered) {
        return { ok: true, message: `已使用${handLabel}手持物品（下一 tick 松手）`, status: this.status() };
      }
      return {
        ok: true,
        message: `准星 ${this.reach} 格内未对准方块或实体，且${handLabel}为空，未触发交互`,
        status: this.status(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.reason = `单次${button === 'attack' ? '左键' : '右键'}失败：${msg}`;
      return { ok: false, message: this.reason, status: this.status() };
    }
  }

  /** 启动单次排程或周期动作（单次模式也可由 tick 调度，保留小狄版同 tick 冲突规则）。 */
  start(
    button: ClickButton,
    mode: ClickMode,
    interval = 1,
    offhand = false,
    initial?: Pick<InternalAction, 'armorStand' | 'monster' | 'located'> & { remaining?: number },
  ): ClickActionResult {
    if (
      (button !== 'attack' && button !== 'use') ||
      (mode !== 'once' && mode !== 'interval') ||
      !Number.isInteger(interval) ||
      interval < MIN_CLICK_INTERVAL ||
      interval > MAX_CLICK_INTERVAL ||
      (button === 'attack' && offhand)
    ) {
      return {
        ok: false,
        message: `参数无效：间隔必须为 ${MIN_CLICK_INTERVAL}–${MAX_CLICK_INTERVAL} tick；左键只支持主手`,
        status: this.status(),
      };
    }
    const blocked = this.checkReadyForClick();
    if (blocked) return { ok: false, message: blocked, status: this.status() };

    if (button === 'use') this.releaseUse();
    if (button === 'attack') {
      this.aiming = false;
      this.activeWeapon = undefined;
    }

    const period = mode === 'interval' ? interval : 1;
    this.actions[button] = {
      mode,
      interval: period,
      remaining: initial?.remaining ?? period,
      offhand,
      armorStand: initial?.armorStand,
      monster: initial?.monster,
      located: initial?.located,
    };
    this.pendingReconnect = null;
    this.reason = '';
    this.pausedByBusy = false;
    this.syncRunningSnapshot(true);
    this.ensureAttached();

    const side = button === 'attack' ? '左键' : '右键';
    const handText = offhand ? '（副手）' : '';
    const msg =
      mode === 'interval'
        ? `已开启周期${side}${handText}，每 ${interval} tick 执行一次`
        : `已安排单次${side}${handText}`;
    this.trace?.(`[clicks] ${msg}`);
    return { ok: true, message: msg, status: this.status() };
  }

  startArmorStand(interval = DEFAULT_ARMOR_STAND_INTERVAL): ClickActionResult {
    const result = this.start('attack', 'interval', interval, false, { armorStand: true });
    if (result.ok && this.actions.attack) {
      return {
        ok: true,
        message: `已开启盔甲架模式，每 ${interval} tick 检查；${this.reach} 格内无盔甲架时主手右键最近可见音符盒一次`,
        status: this.status(),
      };
    }
    return result;
  }

  startMonster(interval = DEFAULT_MONSTER_INTERVAL): ClickActionResult {
    if (!Number.isInteger(interval) || interval < MIN_CLICK_INTERVAL || interval > MAX_CLICK_INTERVAL) {
      return {
        ok: false,
        message: `参数无效：间隔必须为 ${MIN_CLICK_INTERVAL}–${MAX_CLICK_INTERVAL} tick`,
        status: this.status(),
      };
    }
    const blocked = this.checkReadyForClick();
    if (blocked) return { ok: false, message: blocked, status: this.status() };

    const monster = Object.values(this.bot.entities ?? {})
      .map((e) => e as ClickEntity)
      .filter((entity) => this.isMonster(entity) && this.entityInReach(entity))
      .sort(
        (a, b) =>
          a.position.distanceTo(this.bot.entity.position as never) -
          b.position.distanceTo(this.bot.entity.position as never),
      )[0];

    if (!monster) {
      return {
        ok: false,
        message: `${this.reach} 格内没有可定位的怪物，未更改左键模式`,
        status: this.status(),
      };
    }

    const result = this.start('attack', 'interval', interval, false, {
      monster,
      located: false,
      remaining: 1,
    });
    if (result.ok && this.actions.attack) {
      return {
        ok: true,
        message: `已开启怪物模式：单次瞄准目标后每 ${interval} tick 攻击（忽略方块遮挡，不移动追踪）`,
        status: this.status(),
      };
    }
    return result;
  }

  stop(button: ClickButton, remember = true): ClickActionResult {
    const saved = remember ? this.rememberStopped(button) : false;
    this.pendingReconnect = null;
    if (button === 'attack') {
      this.aiming = false;
      this.activeWeapon = undefined;
    }
    if (button === 'use') this.releaseUse();
    delete this.actions[button];
    this.syncRunningSnapshot(true);
    if (!this.isActive() && !this.ownUse) this.detach();
    const side = button === 'attack' ? '左键' : '右键';
    const message = `已停止${side}${saved ? '（已保留记录，可续上操作）' : ''}`;
    this.trace?.(`[clicks] ${message}`);
    return { ok: true, message, status: this.status() };
  }

  pauseAll(): ClickActionResult {
    const saved = this.rememberStopped();
    this.clearRunningActions();
    this.activeWeapon = undefined;
    this.clearReconnectPlan();
    const message = saved ? '已暂停操作（已保留周期动作，可续上操作）' : '已停止当前操作';
    this.trace?.(`[clicks] ${message}`);
    return { ok: true, message, status: this.status() };
  }

  cancelAll(): ClickActionResult {
    this.clearRunningActions();
    this.stoppedPlan = null;
    this.activeWeapon = undefined;
    this.clearReconnectPlan();
    this.reason = '';
    this.trace?.('[clicks] 已取消操作并清除保留记录');
    return { ok: true, message: '已取消操作并清除保留记录', status: this.status() };
  }

  async resumeStopped(): Promise<ClickActionResult> {
    const plan = this.stoppedPlan;
    if (!plan) {
      return { ok: false, message: '没有可续上的已暂停动作', status: this.status() };
    }
    const blocked = this.checkReadyForClick();
    if (blocked) return { ok: false, message: blocked, status: this.status() };

    if (!this.atPlan(plan)) {
      return {
        ok: false,
        message: `请先回到 ${plan.dimension} (${plan.x.toFixed(1)}, ${plan.y.toFixed(1)}, ${plan.z.toFixed(1)}) 的 1.5 格内再续上操作`,
        status: this.status(),
      };
    }

    try {
      const weapon = plan.attack ? plan.weapon : undefined;
      if (weapon) {
        if (!isPresetWeapon(weapon)) {
          return { ok: false, message: '已保留动作的武器指纹无效，请重新启动预设', status: this.status() };
        }
        const equipErr = await this.ensureMatchedWeapon(weapon);
        if (equipErr) {
          return { ok: false, message: equipErr, status: this.status() };
        }
        if (this.disposed || this.signal.aborted || !this.atPlan(plan)) {
          return { ok: false, message: '装备武器期间状态或位置已变化，已取消续上', status: this.status() };
        }
      } else {
        this.releaseUse();
      }
      await this.bot.look(plan.yaw, plan.pitch, true);
      if (this.disposed || this.signal.aborted) {
        return { ok: false, message: '恢复朝向期间连接已断开', status: this.status() };
      }
      if (!this.atPlan(plan)) {
        return { ok: false, message: '恢复朝向后位置已偏离暂停点，已取消续上', status: this.status() };
      }
      if (weapon && !matchesPresetWeapon(this.bot.heldItem as InventoryItemLike | null | undefined, weapon)) {
        return {
          ok: false,
          message: `已取消续上：主手武器与「${weaponDisplayLabel(weapon)}」不匹配`,
          status: this.status(),
        };
      }
      this.pendingReconnect = null;
      if (plan.attack) {
        this.actions.attack = {
          mode: 'interval',
          interval: plan.attack.interval,
          remaining: plan.attack.interval,
          offhand: false,
          armorStand: plan.attack.target === 'armorstand' || undefined,
          monster: plan.attack.target === 'monster' ? true : undefined,
          located: plan.attack.target === 'monster' || undefined,
        };
      }
      if (plan.use) {
        this.actions.use = {
          mode: 'interval',
          interval: plan.use.interval,
          remaining: plan.use.interval,
          offhand: plan.use.offhand,
        };
      }
      this.activeWeapon = weapon;
      this.reason = '';
      this.pausedByBusy = false;
      this.syncRunningSnapshot(true);
      this.ensureAttached();
      const message = weapon
        ? `已校验武器「${weaponDisplayLabel(weapon)}」并续上上次暂停的周期操作`
        : '已续上上次暂停的周期操作';
      this.trace?.(`[clicks] ${message}`);
      return { ok: true, message, status: this.status() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.reason = `续上操作失败：${msg}`;
      return { ok: false, message: this.reason, status: this.status() };
    }
  }

  private resolveItemDisplayName(item: InventoryItemLike | null | undefined, slot: number): string | undefined {
    if (!item) return undefined;
    if (this.describeItem) {
      try {
        const described = this.describeItem(
          item as NonNullable<Bot['inventory']['slots'][number]>,
          slot,
        );
        if (described?.displayName) return described.displayName;
      } catch {
        // Fall back to item displayName/name if describer is unavailable in tests.
      }
    }
    return item.displayName || undefined;
  }

  private snapshotRepeatedClicks(): PresetRepeatedClicks {
    const clicks: PresetRepeatedClicks = {};
    if (this.actions.attack?.mode === 'interval') {
      clicks.attack = {
        mode: 'interval',
        interval: this.actions.attack.interval,
        ...(this.actions.attack.armorStand
          ? { target: 'armorstand' as const }
          : this.actions.attack.monster
            ? { target: 'monster' as const }
            : {}),
      };
    }
    if (this.actions.use?.mode === 'interval') {
      clicks.use = {
        mode: 'interval',
        interval: this.actions.use.interval,
        offhand: this.actions.use.offhand,
      };
    }
    return clicks;
  }

  capturePreset(): ClickActionResult {
    const blocked = this.checkReadyForClick();
    if (blocked) return { ok: false, message: blocked, status: this.status() };
    const clicks = this.snapshotRepeatedClicks();
    if (!clicks.attack && !clicks.use) {
      return {
        ok: false,
        message: '请先开启至少一种周期左键或周期右键模式，再保存挂机预设',
        status: this.status(),
      };
    }
    const pos = this.bot.entity.position;
    const { yaw, pitch } = this.bot.entity;
    const dimension = this.bot.game?.dimension;
    const slot = this.bot.quickBarSlot;
    if (
      !dimension ||
      ![pos.x, pos.y, pos.z, yaw, pitch].every(Number.isFinite) ||
      !Number.isInteger(slot) ||
      slot < 0 ||
      slot > 8
    ) {
      return { ok: false, message: '尚未取得有效的坐标、朝向或快捷栏位置', status: this.status() };
    }

    const held = this.bot.heldItem as InventoryItemLike | null | undefined;
    const weapon = readPresetWeapon(held, this.resolveItemDisplayName(held, 36 + slot));
    const capture: ClickPresetData = {
      dimension,
      x: pos.x,
      y: pos.y,
      z: pos.z,
      yaw,
      pitch,
      slot,
      clicks,
      ...(weapon ? { weapon } : {}),
    };
    return {
      ok: true,
      message: weapon
        ? `已采集当前挂机状态并记录武器「${weaponDisplayLabel(weapon)}」`
        : `已采集当前挂机状态（快捷栏第 ${slot + 1} 格）`,
      status: this.status(),
      capture,
    };
  }

  readHeldWeapon(): ClickActionResult {
    if (this.disposed || this.signal.aborted) {
      return { ok: false, message: '插件会话已结束', status: this.status() };
    }
    if (!this.bot.entity?.position || (typeof this.bot.health === 'number' && this.bot.health <= 0)) {
      return { ok: false, message: 'Bot 未就绪或处于死亡状态', status: this.status() };
    }
    if (this.bot.currentWindow) {
      return { ok: false, message: 'Bot 正在操作容器，请先关闭窗口再校准武器', status: this.status() };
    }
    const slot = Number.isInteger(this.bot.quickBarSlot) ? this.bot.quickBarSlot : 0;
    const held = this.bot.heldItem as InventoryItemLike | null | undefined;
    const weapon = readPresetWeapon(held, this.resolveItemDisplayName(held, 36 + slot));
    if (!weapon) {
      return {
        ok: false,
        message: '请先让 Bot 主手拿目标剑（如钻石剑、下界合金剑），再校准预设武器',
        status: this.status(),
      };
    }
    return {
      ok: true,
      message: `已识别主手武器：${weaponDisplayLabel(weapon)}`,
      status: this.status(),
      weapon,
    };
  }

  async applyPreset(preset: ClickPresetData, name?: string): Promise<ClickActionResult> {
    const blocked = this.checkReadyForClick();
    if (blocked) return { ok: false, message: blocked, status: this.status() };
    if (!preset.clicks.attack && !preset.clicks.use) {
      return { ok: false, message: '预设不包含可运行的周期动作', status: this.status() };
    }
    if (preset.weapon !== undefined && !isPresetWeapon(preset.weapon)) {
      return { ok: false, message: '预设武器指纹无效，请重新校准武器', status: this.status() };
    }
    const atSpot = (): boolean => {
      const p = this.bot.entity?.position;
      return Boolean(
        p &&
          this.bot.game?.dimension === preset.dimension &&
          Math.hypot(p.x - preset.x, p.y - preset.y, p.z - preset.z) <= PRESET_RADIUS,
      );
    };
    if (!atSpot()) {
      return {
        ok: false,
        message: `请先让 Bot 回到 ${preset.dimension} (${preset.x.toFixed(1)}, ${preset.y.toFixed(1)}, ${preset.z.toFixed(1)}) 的 ${PRESET_RADIUS} 格内，再启动预设`,
        status: this.status(),
      };
    }

    const canStillApply = (): boolean =>
      !this.disposed &&
      !this.signal.aborted &&
      (typeof this.bot.health !== 'number' || this.bot.health > 0) &&
      this.bot.game?.gameMode !== 'spectator' &&
      !this.bot.currentWindow &&
      (!this.bot.usingHeldItem || this.ownUse) &&
      atSpot();

    try {
      const weapon = preset.weapon;
      if (weapon) {
        const held = this.bot.heldItem as InventoryItemLike | null | undefined;
        if (!matchesPresetWeapon(held, weapon)) {
          const items = (this.bot.inventory?.items?.() ?? []) as InventoryItemLike[];
          const matched = items.find((item) => matchesPresetWeapon(item, weapon));
          if (!matched) {
            return {
              ok: false,
              message: `背包和快捷栏找不到与预设匹配的「${weaponDisplayLabel(weapon)}」`,
              status: this.status(),
            };
          }
          this.releaseUse();
          await this.bot.equip(matched as never, 'hand');
          if (!canStillApply()) {
            return {
              ok: false,
              message: '启动预设已取消：装备武器期间 Bot 状态或位置发生变化',
              status: this.status(),
            };
          }
          if (!matchesPresetWeapon(this.bot.heldItem as InventoryItemLike | null | undefined, weapon)) {
            return {
              ok: false,
              message: `启动预设已取消：主手武器与「${weaponDisplayLabel(weapon)}」不匹配`,
              status: this.status(),
            };
          }
        }
      } else {
        this.releaseUse();
        this.bot.setQuickBarSlot(preset.slot);
      }

      await this.bot.look(preset.yaw, preset.pitch, true);
      if (!canStillApply()) {
        return {
          ok: false,
          message: '启动预设已取消：恢复朝向期间 Bot 状态或位置发生变化',
          status: this.status(),
        };
      }
      if (
        weapon &&
        !matchesPresetWeapon(this.bot.heldItem as InventoryItemLike | null | undefined, weapon)
      ) {
        return {
          ok: false,
          message: `启动预设已取消：主手武器与「${weaponDisplayLabel(weapon)}」不匹配`,
          status: this.status(),
        };
      }

      this.pendingReconnect = null;
      this.clearRunningActions(true);
      if (preset.clicks.attack) {
        const atk = preset.clicks.attack;
        this.actions.attack = {
          mode: 'interval',
          interval: atk.interval,
          remaining: atk.interval,
          offhand: false,
          armorStand: atk.target === 'armorstand' || undefined,
          monster: atk.target === 'monster' ? true : undefined,
          located: atk.target === 'monster' || undefined,
        };
      }
      if (preset.clicks.use) {
        const use = preset.clicks.use;
        this.actions.use = {
          mode: 'interval',
          interval: use.interval,
          remaining: use.interval,
          offhand: use.offhand,
        };
      }
      this.activeWeapon = preset.clicks.attack ? weapon : undefined;
      this.reason = '';
      this.pausedByBusy = false;
      this.syncRunningSnapshot(true);
      this.ensureAttached();

      const label = name ? `「${name}」` : '';
      const equipDesc = weapon
        ? `已装备「${weaponDisplayLabel(weapon)}」`
        : `已切至快捷栏第 ${preset.slot + 1} 格`;
      const message = `已启动预设${label}：恢复朝向、${equipDesc}并开启周期操作`;
      this.trace?.(`[clicks] ${message}`);
      return { ok: true, message, status: this.status() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, message: `启动预设失败：${msg}`, status: this.status() };
    }
  }

  status(): ClickStatusSnapshot {
    const attack = this.toSummary(this.actions.attack);
    const use = this.toSummary(this.actions.use);
    const attackPausedByUse = Boolean(
      this.actions.use && (this.actions.attack?.armorStand || this.actions.attack?.monster),
    );
    const paused = this.pausedByWindow || this.pausedByBusy;

    const pauseHints: string[] = [];
    if (this.pausedByWindow) pauseHints.push('窗口/物品使用期间暂停');
    if (this.pausedByBusy) pauseHints.push('其他任务运行期间自动让路');

    const parts: string[] = [
      `左键：${formatActionLabel(attack)}${attackPausedByUse && !paused ? '（独立右键开启期间暂停）' : ''}`,
      `右键：${formatActionLabel(use)}`,
    ];
    if (pauseHints.length) parts.push(pauseHints.join('、'));
    if (this.reason) parts.push(this.reason);
    if (this.stoppedPlan && !attack && !use) parts.push('有已保留动作，可续上操作');

    const compactParts = [
      attack
        ? `左:${formatActionLabel(attack, true)}${attackPausedByUse && !paused ? '（暂停）' : ''}`
        : '',
      use ? `右:${formatActionLabel(use, true)}` : '',
    ].filter(Boolean);
    const compactSummary = compactParts.length
      ? `${compactParts.join(' | ')}${paused ? '（暂停）' : ''}`
      : this.stoppedPlan
        ? '已暂停（可续上）'
        : '未运行';

    return {
      active: Boolean(attack || use),
      attack,
      use,
      paused,
      pausedByWindow: this.pausedByWindow,
      pausedByBusy: this.pausedByBusy,
      attackPausedByUse,
      aiming: this.aiming,
      reach: this.reach,
      hasStoppedPlan: Boolean(this.stoppedPlan),
      stoppedPlan: this.stoppedPlan ? { ...this.stoppedPlan } : null,
      reason: this.reason,
      summary: parts.join('；'),
      compactSummary,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * 掉线重连进入世界后自动检查并恢复此前正在运行的周期左右键：
   * - 核对维度与 1.5 格位置（防止被传回大厅/出生点误点）；
   * - 若掉线前绑定了预设剑类武器指纹，先核对并在背包/快捷栏中自动装备匹配的剑；
   * - 恢复朝向并重新启动周期左键/右键；条件不满足时转为「已暂停（可续上）」不盲点；
   * - 若控制后端离线（runAction 持续报控制连接未就绪），绝不自动续点。
   */
  async scheduleReconnectRecovery(): Promise<void> {
    if (!this.reconnectStore || this.disposed || this.signal.aborted || this.isActive()) return;
    const plan = this.reconnectStore.load(this.reconnectKey);
    if (!plan) return;
    this.pendingReconnect = plan;

    if (this.reconnectDelayMs > 0) {
      const ok = await sleepAbortable(this.reconnectDelayMs, this.signal);
      if (!ok || this.disposed || this.signal.aborted || this.pendingReconnect !== plan || this.isActive()) {
        return;
      }
    }

    for (let attempt = 0; attempt <= this.reconnectMaxRetries; attempt++) {
      if (this.disposed || this.signal.aborted || this.pendingReconnect !== plan || this.isActive()) {
        return;
      }
      try {
        await this.runAction(async (actionSignal) => {
          actionSignal.throwIfAborted();
          if (this.disposed || this.signal.aborted || this.pendingReconnect !== plan || this.isActive()) {
            return;
          }
          this.pendingReconnect = null;
          this.reconnectStore?.clear(this.reconnectKey);
          await this.applyReconnectPlan(plan, actionSignal);
        });
        return;
      } catch (err) {
        const retryable = isControlDisconnectedError(err) || isBusyError(err);
        if (retryable && attempt < this.reconnectMaxRetries) {
          const ok = await sleepAbortable(this.reconnectRetryMs, this.signal);
          if (!ok) return;
          continue;
        }
        if (this.pendingReconnect !== plan || this.disposed || this.signal.aborted || this.isActive()) {
          return;
        }
        this.pendingReconnect = null;
        this.reconnectStore?.clear(this.reconnectKey);
        if (isBusyError(err)) {
          this.stoppedPlan = toStoppedPlan(plan);
          this.reason = '掉线重连后未自动恢复：Bot 正在执行其他任务（可稍后点击续上操作）';
          this.trace?.(`[clicks] ${this.reason}`);
        } else {
          // Control backend disconnected or unexpected failure -> never auto-resume silently.
          this.trace?.(
            `[clicks] 掉线重连放弃自动恢复：${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }
    }
  }

  private async ensureMatchedWeapon(weapon: NonNullable<ReconnectRecoveryPlan['weapon']>): Promise<string | null> {
    const held = this.bot.heldItem as InventoryItemLike | null | undefined;
    if (matchesPresetWeapon(held, weapon)) return null;
    const items = (this.bot.inventory?.items?.() ?? []) as InventoryItemLike[];
    const matched = items.find((item) => matchesPresetWeapon(item, weapon));
    if (!matched) {
      return `背包和快捷栏找不到与预设匹配的「${weaponDisplayLabel(weapon)}」`;
    }
    this.releaseUse();
    await this.bot.equip(matched as never, 'hand');
    if (!matchesPresetWeapon(this.bot.heldItem as InventoryItemLike | null | undefined, weapon)) {
      return `主手武器与「${weaponDisplayLabel(weapon)}」不匹配`;
    }
    return null;
  }

  private async applyReconnectPlan(
    plan: ReconnectRecoveryPlan,
    actionSignal: AbortSignal,
  ): Promise<void> {
    const fallbackToStopped = (detail: string) => {
      this.stoppedPlan = toStoppedPlan(plan);
      this.reason = `掉线重连后未自动恢复：${detail}`;
      this.trace?.(`[clicks] ${this.reason}`);
    };

    const blocked = this.checkReadyForClick();
    if (blocked) {
      fallbackToStopped(blocked);
      return;
    }
    const atSpot = (): boolean => {
      const p = this.bot.entity?.position;
      return Boolean(
        p &&
          this.bot.game?.dimension === plan.dimension &&
          Math.hypot(p.x - plan.x, p.y - plan.y, p.z - plan.z) <= PRESET_RADIUS,
      );
    };
    if (!atSpot()) {
      fallbackToStopped(
        `位置已偏离原挂机点 ${plan.dimension} (${plan.x.toFixed(1)}, ${plan.y.toFixed(1)}, ${plan.z.toFixed(1)}) 的 ${PRESET_RADIUS} 格范围（回到原位可点击续上操作）`,
      );
      return;
    }

    const canStillApply = (): boolean =>
      !this.disposed &&
      !this.signal.aborted &&
      !actionSignal.aborted &&
      !this.isActive() &&
      (typeof this.bot.health !== 'number' || this.bot.health > 0) &&
      this.bot.game?.gameMode !== 'spectator' &&
      !this.bot.currentWindow &&
      (!this.bot.usingHeldItem || this.ownUse) &&
      atSpot();

    try {
      const weapon = plan.clicks.attack ? plan.weapon : undefined;
      if (weapon) {
        if (!isPresetWeapon(weapon)) {
          fallbackToStopped('记录的武器指纹无效');
          return;
        }
        const equipErr = await this.ensureMatchedWeapon(weapon);
        if (equipErr) {
          fallbackToStopped(equipErr);
          return;
        }
        if (!canStillApply()) {
          fallbackToStopped('装备武器期间 Bot 状态或位置发生变化');
          return;
        }
      }

      await this.bot.look(plan.yaw, plan.pitch, true);
      if (!canStillApply()) {
        fallbackToStopped('恢复朝向期间 Bot 状态或位置发生变化');
        return;
      }
      if (
        weapon &&
        !matchesPresetWeapon(this.bot.heldItem as InventoryItemLike | null | undefined, weapon)
      ) {
        fallbackToStopped(`主手武器与「${weaponDisplayLabel(weapon)}」不匹配`);
        return;
      }

      if (plan.clicks.attack) {
        const atk = plan.clicks.attack;
        this.actions.attack = {
          mode: 'interval',
          interval: atk.interval,
          remaining: atk.interval,
          offhand: false,
          armorStand: atk.target === 'armorstand' || undefined,
          monster: atk.target === 'monster' ? true : undefined,
          located: atk.target === 'monster' || undefined,
        };
      }
      if (plan.clicks.use) {
        const use = plan.clicks.use;
        this.actions.use = {
          mode: 'interval',
          interval: use.interval,
          remaining: use.interval,
          offhand: use.offhand,
        };
      }
      this.activeWeapon = weapon;
      this.pausedByBusy = false;
      this.reason = weapon
        ? `掉线重连后已校验武器「${weaponDisplayLabel(weapon)}」并自动恢复周期操作`
        : '掉线重连后已自动恢复周期操作';
      this.syncRunningSnapshot(true);
      this.ensureAttached();
      this.trace?.(`[clicks] ${this.reason}`);
    } catch (err) {
      fallbackToStopped(err instanceof Error ? err.message : String(err));
    }
  }

  private buildCurrentReconnectPlan(): ReconnectRecoveryPlan | null {
    const clicks = this.snapshotRepeatedClicks();
    if (!clicks.attack && !clicks.use) return null;
    const pos = this.bot.entity?.position;
    const yaw = this.bot.entity?.yaw;
    const pitch = this.bot.entity?.pitch;
    const dimension = this.bot.game?.dimension;
    if (!pos || !dimension || ![pos.x, pos.y, pos.z, yaw, pitch].every(Number.isFinite)) {
      return null;
    }
    const weapon = clicks.attack ? this.activeWeapon : undefined;
    return {
      clicks,
      dimension,
      x: pos.x,
      y: pos.y,
      z: pos.z,
      yaw,
      pitch,
      ...(weapon ? { weapon: { ...weapon } } : {}),
      savedAt: new Date().toISOString(),
    };
  }

  private syncRunningSnapshot(persist: boolean): void {
    const plan = this.buildCurrentReconnectPlan();
    this.runningSnapshot = plan;
    if (!persist || !this.reconnectStore) return;
    if (plan) {
      this.reconnectStore.save(this.reconnectKey, plan);
    } else {
      this.reconnectStore.clear(this.reconnectKey);
    }
  }

  private clearReconnectPlan(): void {
    this.runningSnapshot = null;
    this.pendingReconnect = null;
    this.reconnectStore?.clear(this.reconnectKey);
  }

  /** 手动驱动一次 tick（主要用于单元测试，正常运行时由 physicsTick / 兜底定时器自动调用）。 */
  async stepTickForTest(): Promise<void> {
    await this.runTick();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.signal.removeEventListener('abort', this.onAbort);
    this.bot.off('end', this.onConnectionEnded);
    if (!this.preserveReconnectOnDispose) {
      this.clearReconnectPlan();
    } else {
      this.pendingReconnect = null;
    }
    this.clearRunningActions(false);
    this.stoppedPlan = null;
    this.activeWeapon = undefined;
  }

  private toSummary(action?: InternalAction): ActiveClickSummary | null {
    if (!action) return null;
    return {
      mode: action.mode,
      interval: action.interval,
      offhand: action.offhand,
      target: action.armorStand ? 'armorstand' : action.monster ? 'monster' : undefined,
      located: action.monster ? Boolean(action.located) : undefined,
      noteTriggered: action.armorStand ? Boolean(action.noteTriggered) : undefined,
    };
  }

  private rememberStopped(button?: ClickButton): boolean {
    const attack =
      (!button || button === 'attack') && this.actions.attack?.mode === 'interval'
        ? {
            mode: 'interval' as const,
            interval: this.actions.attack.interval,
            target: this.actions.attack.armorStand
              ? ('armorstand' as const)
              : this.actions.attack.monster
                ? ('monster' as const)
                : undefined,
          }
        : undefined;
    const use =
      (!button || button === 'use') && this.actions.use?.mode === 'interval'
        ? {
            mode: 'interval' as const,
            interval: this.actions.use.interval,
            offhand: this.actions.use.offhand,
          }
        : undefined;
    if (!attack && !use) return false;

    const pos = this.bot.entity?.position;
    const yaw = this.bot.entity?.yaw;
    const pitch = this.bot.entity?.pitch;
    const dimension = this.bot.game?.dimension;
    if (!pos || !dimension || ![pos.x, pos.y, pos.z, yaw, pitch].every(Number.isFinite)) {
      return false;
    }

    this.stoppedPlan = {
      ...(attack ? { attack } : {}),
      ...(use ? { use } : {}),
      dimension,
      x: pos.x,
      y: pos.y,
      z: pos.z,
      yaw,
      pitch,
      ...(attack && this.activeWeapon ? { weapon: { ...this.activeWeapon } } : {}),
    };
    return true;
  }

  private atPlan(plan: SavedClickPlanSummary): boolean {
    const p = this.bot.entity?.position;
    if (!p || this.bot.game?.dimension !== plan.dimension) return false;
    return Math.hypot(p.x - plan.x, p.y - plan.y, p.z - plan.z) <= 1.5;
  }

  private clearRunningActions(releasePacket = true): void {
    if (releasePacket) {
      this.releaseUse();
    } else {
      this.ownUse = false;
    }
    this.actions = {};
    this.aiming = false;
    this.pausedByWindow = false;
    this.pausedByBusy = false;
    this.detach();
  }

  private ensureAttached(): void {
    if (this.attached || this.disposed) return;
    this.attached = true;
    this.lastPhysicsTickAt = Date.now();
    this.bot.on('physicsTick', this.onPhysicsTick);
    this.bot.on('death', this.onLifeChanged);
    this.bot.on('respawn', this.onLifeChanged);

    if (this.fallbackTickMs > 0) {
      this.fallbackTimer = setInterval(() => {
        if (this.disposed || !this.attached) return;
        const physicsOff = this.bot.physicsEnabled === false;
        const stale = Date.now() - this.lastPhysicsTickAt > PHYSICS_STALE_MS;
        if (physicsOff || stale) {
          void this.runTick();
        }
      }, this.fallbackTickMs);
      this.fallbackTimer.unref?.();
    }

    if (this.leaseProbeMs > 0) {
      this.leaseProbeTimer = setInterval(() => {
        void this.probeControlLease();
      }, this.leaseProbeMs);
      this.leaseProbeTimer.unref?.();
    }
  }

  private detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.bot.off('physicsTick', this.onPhysicsTick);
    this.bot.off('death', this.onLifeChanged);
    this.bot.off('respawn', this.onLifeChanged);
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = undefined;
    }
    if (this.leaseProbeTimer) {
      clearInterval(this.leaseProbeTimer);
      this.leaseProbeTimer = undefined;
    }
    this.pausedByWindow = false;
    this.pausedByBusy = false;
    this.aiming = false;
  }

  private readonly onPhysicsTick = (): void => {
    this.lastPhysicsTickAt = Date.now();
    void this.runTick();
  };

  private readonly onConnectionEnded = (reason?: unknown): void => {
    if (this.disposed) return;
    if (isIntentionalDisconnectReason(reason)) {
      this.preserveReconnectOnDispose = false;
      this.clearReconnectPlan();
      this.clearRunningActions(false);
      this.activeWeapon = undefined;
      this.reason = '游戏连接已主动断开，动作已停止';
      return;
    }
    const plan = this.buildCurrentReconnectPlan() ?? this.runningSnapshot ?? this.pendingReconnect;
    if (plan && this.reconnectStore) {
      this.preserveReconnectOnDispose = true;
      this.reconnectStore.save(this.reconnectKey, plan);
      this.trace?.('[clicks] 游戏连接意外断开，已保留周期左右键状态以便重连后自动恢复');
    } else {
      this.preserveReconnectOnDispose = false;
      this.clearReconnectPlan();
    }
    this.clearRunningActions(false);
    this.activeWeapon = undefined;
    this.reason = plan
      ? '游戏连接意外断开，重连后将校验位置并自动恢复周期操作'
      : '游戏连接已断开，动作已停止；重连后等待新指令';
  };

  private readonly onLifeChanged = (): void => {
    const saved = this.rememberStopped();
    this.clearRunningActions(false);
    this.activeWeapon = undefined;
    this.clearReconnectPlan();
    this.reason = saved
      ? '角色死亡或切换维度，已停止操作（回到原位 1.5 格内可续上）'
      : '角色死亡或切换维度，已停止操作';
  };

  /**
   * 周期性探测控制端租约：
   * - 若控制后端失联超过 7 秒触发 child.ts pause()，runAction 会立刻拒绝并报错；
   * - 此时立即清空动作且不自动续点，确保停 API 再启动绝不会自动继续点击；
   * - 若因仓库扫描等长任务占用导致「Bot 动作正忙」，说明控制端仍在线，仅记录让路状态不停止动作。
   */
  private async probeControlLease(): Promise<void> {
    if (this.disposed || this.signal.aborted || !this.isActive() || this.tickInFlight || this.aiming) {
      return;
    }
    try {
      await this.runAction(async () => undefined);
      this.pausedByBusy = false;
    } catch (err) {
      if (isControlDisconnectedError(err)) {
        this.handleControlDisconnected();
      } else if (isBusyError(err)) {
        this.pausedByBusy = true;
      }
    }
  }

  private handleControlDisconnected(): void {
    this.preserveReconnectOnDispose = false;
    this.clearRunningActions(true);
    this.activeWeapon = undefined;
    this.clearReconnectPlan();
    this.reason = '控制后端失联，已停止动作；恢复连接后等待新指令';
    this.trace?.(`[clicks] ${this.reason}`);
  }

  private releaseUse(): void {
    if (this.ownUse) {
      try {
        if (this.bot.usingHeldItem) this.bot.deactivateItem();
      } catch (err) {
        this.trace?.(`[clicks] 释放右键失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.ownUse = false;
  }

  private async runTick(): Promise<void> {
    if (this.disposed || this.signal.aborted || this.tickInFlight || this.aiming) return;
    if (!this.isActive() && !this.ownUse) {
      this.detach();
      return;
    }

    if (typeof this.bot.health === 'number' && this.bot.health <= 0) {
      this.onLifeChanged();
      return;
    }
    if (this.bot.game?.gameMode === 'spectator') {
      this.clearRunningActions(true);
      this.reason = '旁观模式，已停止操作';
      return;
    }

    const needsRelease = this.ownUse;
    if (this.bot.currentWindow || (this.bot.usingHeldItem && !this.ownUse)) {
      if (needsRelease) this.releaseUse();
      this.pausedByWindow = true;
      for (const action of Object.values(this.actions)) {
        if (action) action.remaining = action.interval;
      }
      return;
    }
    this.pausedByWindow = false;

    const left = this.actions.attack;
    const right = this.actions.use;
    const leftDeferred = left?.mode === 'once' && left.remaining === 0;

    let rightDue = false;
    if (right) {
      if (leftDeferred && right.remaining <= 1) {
        // 上一 tick 为右键让路的单次左键优先一次，避免每 tick 的周期右键将它饿死。
      } else if (--right.remaining <= 0) {
        right.remaining = right.interval;
        rightDue = true;
      }
    }

    let leftDue = false;
    if (left) {
      if (--left.remaining <= 0) {
        left.remaining = left.interval;
        leftDue = true;
      }
    }

    if (!needsRelease && !rightDue && !leftDue) return;

    this.tickInFlight = true;
    try {
      await this.runAction(async (actionSignal) => {
        actionSignal.throwIfAborted();
        if (this.disposed || this.signal.aborted) return;

        this.pausedByBusy = false;
        // 单次与周期右键都在下一 tick 松手。
        this.releaseUse();

        if (this.bot.currentWindow || this.bot.usingHeldItem) {
          this.pausedByWindow = true;
          for (const action of Object.values(this.actions)) {
            if (action) action.remaining = action.interval;
          }
          return;
        }

        let used = false;
        if (rightDue && right && this.actions.use === right) {
          used = this.performUse(targetAtCrosshair(this.bot, this.reach), right.offhand);
          if (right.mode === 'once') delete this.actions.use;
        }

        if (leftDue && left && this.actions.attack === left) {
          if (used || this.bot.currentWindow) {
            if (left.mode === 'once') left.remaining = 0;
          } else if (left.monster) {
            if (!this.actions.use) {
              if (!left.located) {
                await this.locateMonster(left, actionSignal);
              } else {
                const target = targetAtCrosshair(this.bot, this.reach, undefined, true);
                if (target.kind === 'entity' && this.isMonster(target.entity)) {
                  this.bot.attack(target.entity);
                } else {
                  this.bot.swingArm('right');
                }
              }
            }
          } else if (left.armorStand) {
            if (!this.actions.use) {
              await this.attackArmorStand(left, actionSignal);
            }
          } else {
            const target = targetAtCrosshair(this.bot, this.reach);
            if (target.kind === 'entity') {
              this.bot.attack(target.entity);
            } else {
              // 普通左键仅攻击实体，绝不发挖掘包。
              this.bot.swingArm('right');
            }
            if (left.mode === 'once') delete this.actions.attack;
          }
        }

        if (this.isActive()) {
          this.syncRunningSnapshot(false);
        } else if (!this.ownUse) {
          this.detach();
        }
      });
    } catch (err) {
      if (isControlDisconnectedError(err)) {
        this.handleControlDisconnected();
      } else if (isBusyError(err)) {
        // 仓库扫描 / 寻路 / 背包操作占用动作锁期间礼貌让路，不打断也不抢操作。
        this.pausedByBusy = true;
      } else if (err instanceof Error && err.name === 'AbortError') {
        if (this.signal.aborted) {
          this.clearRunningActions(false);
        } else {
          this.handleControlDisconnected();
        }
      } else {
        this.clearRunningActions(true);
        this.reason = `交互异常，已停止：${err instanceof Error ? err.message : String(err)}`;
        this.trace?.(`[clicks] ${this.reason}`);
      }
    } finally {
      this.tickInFlight = false;
    }
  }

  private canAutoInteract(action: InternalAction, actionSignal: AbortSignal): boolean {
    return (
      !this.disposed &&
      !this.signal.aborted &&
      !actionSignal.aborted &&
      this.actions.attack === action &&
      (typeof this.bot.health !== 'number' || this.bot.health > 0) &&
      this.bot.game?.gameMode !== 'spectator' &&
      !this.bot.currentWindow &&
      !this.bot.usingHeldItem &&
      !this.actions.use
    );
  }

  private async attackArmorStand(action: InternalAction, actionSignal: AbortSignal): Promise<void> {
    this.aiming = true;
    try {
      const candidates = Object.values(this.bot.entities ?? {})
        .map((e) => e as ClickEntity)
        .filter((entity) => this.armorStandInReach(entity))
        .sort(
          (a, b) =>
            a.position.distanceTo(this.bot.entity.position as never) -
            b.position.distanceTo(this.bot.entity.position as never),
        );

      if (candidates.length > 0) action.noteTriggered = false;

      for (const entity of candidates) {
        const aim = entity.position.offset(0, entity.height / 2, 0);
        await this.bot.lookAt(aim as never, true);
        if (!this.canAutoInteract(action, actionSignal)) return;
        if (this.bot.entities[entity.id] === entity && this.armorStandInReach(entity)) {
          this.bot.attack(entity);
        }
        return;
      }

      if (!action.noteTriggered) {
        await this.useNearestNoteBlock(action, actionSignal);
      }
    } catch (err) {
      if (this.actions.attack === action && !actionSignal.aborted) {
        this.stop('attack', false);
        this.reason = `盔甲架自动瞄准失败，已停止：${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      this.aiming = false;
    }
  }

  private async locateMonster(action: InternalAction, actionSignal: AbortSignal): Promise<void> {
    this.aiming = true;
    try {
      const entity = action.monster;
      if (!entity || entity === true) return;
      if (
        this.bot.entities[entity.id] !== entity ||
        !this.isMonster(entity) ||
        !this.entityInReach(entity)
      ) {
        this.stop('attack', false);
        this.reason = '定位目标已消失或超出距离，请重新开启怪物模式';
        return;
      }

      await this.bot.lookAt(entity.position.offset(0, entity.height / 2, 0) as never, true);
      if (this.actions.attack !== action) return;
      if (!this.canAutoInteract(action, actionSignal)) {
        this.stop('attack', false);
        this.reason = '怪物定位被打断，请重新开启';
        return;
      }

      action.located = true;
      action.remaining = action.interval;
    } catch (err) {
      if (this.actions.attack === action && !actionSignal.aborted) {
        this.stop('attack', false);
        this.reason = `怪物定位失败：${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      this.aiming = false;
    }
  }

  private async useNearestNoteBlock(
    action: InternalAction,
    actionSignal: AbortSignal,
  ): Promise<void> {
    const noteId = this.bot.registry?.blocksByName?.note_block?.id;
    if (noteId === undefined || !this.canAutoInteract(action, actionSignal)) return;

    const eye = getEyePosition(this.bot);
    // 搜索范围略大于交互距离，再用射线交点严格限制在 reach 格以内。
    const blocks = this.bot.findBlocks({
      matching: noteId,
      maxDistance: Math.ceil(this.reach) + 2,
      count: 1024,
    });

    const visible = blocks
      .map((position) => {
        const pos = position as unknown as ReturnType<typeof getEyePosition>;
        const aim = pos.offset(0.5, 0.5, 0.5);
        const hit = targetAtCrosshair(this.bot, this.reach, aim);
        return { position: pos, aim, hit };
      })
      .filter(
        (candidate) =>
          candidate.hit.kind === 'block' && candidate.hit.position.equals(candidate.position),
      )
      .sort(
        (a, b) =>
          (a.hit.kind === 'block' ? eye.distanceTo(a.hit.hit) : Infinity) -
          (b.hit.kind === 'block' ? eye.distanceTo(b.hit.hit) : Infinity),
      );

    for (const candidate of visible) {
      await this.bot.lookAt(candidate.aim as never, true);
      if (!this.canAutoInteract(action, actionSignal)) return;
      // 转头期间如果新刷出盔甲架，交给下一 tick 优先攻击，不右键音符盒。
      if (Object.values(this.bot.entities ?? {}).some((e) => this.armorStandInReach(e as ClickEntity))) {
        return;
      }
      const hit = targetAtCrosshair(this.bot, this.reach);
      if (
        hit.kind === 'block' &&
        hit.position.equals(candidate.position) &&
        this.bot.blockAt(candidate.position as never)?.name === 'note_block'
      ) {
        if (this.performUse(hit, false)) {
          action.noteTriggered = true;
          this.trace?.(`[clicks] 3 格内无盔甲架，已主手右键音符盒 (${candidate.position.x}, ${candidate.position.y}, ${candidate.position.z})`);
        }
      }
      return;
    }
  }

  private isMonster(entity: ClickEntity | undefined): boolean {
    if (!entity) return false;
    return (
      entity.isValid !== false &&
      entity.type !== 'player' &&
      (entity.type === 'hostile' || entity.kind === 'Hostile mobs')
    );
  }

  /** 自动盔甲架模式仅检查眼睛到碰撞箱距离，忽略墙体与其他实体遮挡。 */
  private armorStandInReach(entity: ClickEntity | undefined): boolean {
    return Boolean(entity && entity.name === 'armor_stand' && this.entityInReach(entity));
  }

  private entityInReach(entity: ClickEntity): boolean {
    if (
      entity === (this.bot.entity as unknown as ClickEntity) ||
      entity.id === this.bot.entity?.id ||
      entity.isValid === false ||
      !entity.position ||
      !Number.isFinite(entity.width) ||
      !Number.isFinite(entity.height) ||
      entity.width <= 0 ||
      entity.height <= 0
    ) {
      return false;
    }
    const eye = getEyePosition(this.bot);
    const half = entity.width / 2;
    const dx = Math.max(Math.abs(eye.x - entity.position.x) - half, 0);
    const dy = Math.max(entity.position.y - eye.y, eye.y - entity.position.y - entity.height, 0);
    const dz = Math.max(Math.abs(eye.z - entity.position.z) - half, 0);
    return Math.hypot(dx, dy, dz) <= this.reach;
  }

  private blockNameAt(target: Extract<ClickTarget, { kind: 'block' }>): string {
    return (
      target.blockName ||
      this.bot.blockAt?.(target.position as never)?.name ||
      'block'
    );
  }

  private performUse(target: ClickTarget, offhand: boolean): boolean {
    const client = getBotClient(this.bot);
    if (!client) throw new Error('游戏连接不可用');
    const hand = offhand ? 1 : 0;
    const sneaking = Boolean(this.bot.getControlState?.('sneak'));

    if (target.kind === 'entity') {
      const hit = target.hit.minus(target.entity.position);
      if (this.bot.supportFeature('useEntityHasLocation')) {
        client.write('use_entity', {
          target: target.entity.id,
          hand,
          sneaking,
          location: { x: hit.x, y: hit.y, z: hit.z },
        });
      } else {
        client.write('use_entity', {
          target: target.entity.id,
          mouse: 2,
          hand,
          sneaking,
          x: hit.x,
          y: hit.y,
          z: hit.z,
        });
        client.write('use_entity', {
          target: target.entity.id,
          mouse: 0,
          hand,
          sneaking,
        });
      }
      this.bot.swingArm(offhand ? 'left' : 'right');
      return true;
    }

    if (target.kind === 'block') {
      if (!this.bot.supportFeature('blockPlaceHasInsideBlock')) {
        throw new Error('此右键实现需要 Minecraft 1.14 或更新协议');
      }
      const hit = target.hit.minus(target.position);
      client.write('block_place', {
        location: target.position,
        direction: target.face,
        hand,
        cursorX: hit.x,
        cursorY: hit.y,
        cursorZ: hit.z,
        insideBlock: false,
        sequence: 0,
        worldBorderHit: false,
      });
      this.bot.swingArm(offhand ? 'left' : 'right');
      return true;
    }

    const item = offhand ? this.bot.inventory?.slots?.[45] : this.bot.heldItem;
    if (!item) return false;
    this.bot.activateItem(offhand);
    this.ownUse = true;
    return true;
  }
}
