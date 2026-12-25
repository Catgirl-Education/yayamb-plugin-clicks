import { randomUUID } from 'node:crypto';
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
  type ClicksControlCommand,
  type SavedRepeatedClicks,
  type RunnerClickCommand,
  type SavedClickPlanSummary,
} from './model.js';
import {
  clickTargetSignature,
  getEyePosition,
  targetAtCrosshair,
  type ClickEntity,
  type ClickTarget,
} from './target.js';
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

// 仅供进程内的 possess 使用，不经 Web、命令输入或存档传递回调。
type PossessHandoff = {
  expectedTarget: string;
  reach: number;
  verify: (actual: string | null) => boolean;
};

type InternalAction = {
  mode: ClickMode;
  interval: number;
  remaining: number;
  offhand: boolean;
  firstClick?: PossessHandoff;
  sendingNote?: boolean;
  armorStand?: boolean;
  noteTriggered?: boolean;
  monster?: ClickEntity | true;
  located?: boolean;
  fromPreset?: boolean;
  usesWeapon?: boolean;
};

type BotClientLike = {
  write: (name: string, data: Record<string, unknown>) => void;
};

const BUSY_ERROR_RE = /正忙|正在执行动作|背包正在操作/;
const DISCONNECTED_CONTROL_RE = /控制连接尚未就绪|控制后端已断开|Bot 或控制连接尚未就绪/;
const FALLBACK_TICK_MS = 50;
const PHYSICS_STALE_MS = 150;
const LEASE_PROBE_MS = 1000;
const CONTROL_LEASE_MS = 7000;
const CHALLENGE_TTL_MS = 5000;
const RECONNECT_DELAY_MS = 500;
const RECONNECT_RETRY_MS = 500;
const RECONNECT_MAX_RETRIES = 6;
type Transition = { epoch: number; before: ReconnectRecoveryPlan | null };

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

function isBusyError(error: unknown): boolean {
  return error instanceof Error && BUSY_ERROR_RE.test(error.message);
}

function isControlDisconnectedError(error: unknown): boolean {
  return error instanceof Error && DISCONNECTED_CONTROL_RE.test(error.message);
}

function isPluginSuspended(error: unknown): boolean {
  return error instanceof Error && error.message.includes('插件已暂停');
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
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
  launchId?: string;
  pluginEpoch?: number;
  leaseProbeMs?: number;
  fallbackTickMs?: number;
  reconnectKey?: string;
  reconnectStore?: ReconnectStore;
  reconnectDelayMs?: number;
  reconnectRetryMs?: number;
  reconnectMaxRetries?: number;
  /** Runner 进程中的所有读档都必须经 API 实时授权，覆盖游戏掉线期间的控端失联。 */
  requireRecoveryApproval?: boolean;
};

/**
 * 绑定到单次游戏连接的左右键点击引擎：
 * - 完整移植小狄版 4 种左键（单次/周期/盔甲架联动音符盒/怪物定向）+ 2 种右键（单次/周期，含副手）；
 * - 普通周期左键与周期右键可同时开启，同 tick 冲突右键优先；盔甲架/怪物模式在独立右键开启期间暂停；
 * - 每次发包与转头通过 YAYAMB 的 runAction 协调，仓库扫描/背包/寻路期间自动让路不抢操作；
 * - 游戏意外掉线重连后自动校验位置（1.5 格内）与预设武器指纹，恢复朝向和周期左右键；
 * - 控端失联立即松手，完整心跳后仍需 API 针对本次恢复重新授权，定时器不得启动点击；
 * - 主动停止 Bot、手动暂停/取消、单次点击、死亡/切维或停用插件绝不自动续点。
 */
export class ClickController {
  private readonly bot: Bot;
  private readonly signal: AbortSignal;
  private readonly runAction: RunAction;
  private readonly trace?: (message: string) => void;
  private readonly describeItem?: DescribeItemFn;
  private readonly leaseProbeMs: number;
  private readonly fallbackTickMs: number;
  private readonly launchId?: string;
  private readonly pluginEpoch?: number;
  private readonly reconnectKey: string;
  private readonly reconnectStore?: ReconnectStore;
  private readonly reconnectDelayMs: number;
  private readonly reconnectRetryMs: number;
  private readonly reconnectMaxRetries: number;

  private reach: number;
  private reachSyncedFromApi = false;
  private actions: Partial<Record<ClickButton, InternalAction>> = {};
  private stoppedPlan: SavedClickPlanSummary | null = null;
  private stoppedPlanEpoch = 0;
  private sessionEpoch = 0;
  private sleepSignal?: boolean;
  private controlEpoch = 0;
  private anchorSpot: { dimension: string; x: number; y: number; z: number } | null = null;
  private anchorLook: { yaw: number; pitch: number } | null = null;
  private activeSlot: number | undefined;
  private activeWeapon: ReconnectRecoveryPlan['weapon'];
  private runningSnapshot: ReconnectRecoveryPlan | null = null;
  private pendingReconnect: ReconnectRecoveryPlan | null = null;
  private pendingRecoveryKind: 'reconnect' | 'control' | null = null;
  private readonly requireRecoveryApproval: boolean;
  private suspended = false;
  private transition?: Transition;
  private recoveryInFlight?: ReconnectRecoveryPlan;
  private recoveryBefore?: {
    plan: ReconnectRecoveryPlan;
    yaw: number;
    pitch: number;
    slot: number | undefined;
    held: Bot['heldItem'];
  };
  private recoveryChallenge?: { token: string; expiresAt?: number };
  private controlRecoveryBusyRetries = 0;
  private recoveryAbortRetries = 0;
  private lastBusyFailureAt?: number;
  private controlRecoveryTimer?: ReturnType<typeof setInterval>;
  private probingRecovery?: ReconnectRecoveryPlan;
  private leaseDeadline?: number;
  private lastHeartbeatAt?: number;
  private leaseTimer?: ReturnType<typeof setTimeout>;
  private preserveReconnectOnDispose = false;
  private connectionEnded = false;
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
    this.launchId = options.launchId;
    this.pluginEpoch = options.pluginEpoch;
    this.leaseProbeMs = options.leaseProbeMs ?? LEASE_PROBE_MS;
    this.fallbackTickMs = options.fallbackTickMs ?? FALLBACK_TICK_MS;
    this.reconnectKey = options.reconnectKey ?? this.deriveBotKey(options.bot);
    this.reconnectStore = options.reconnectStore;
    this.reconnectDelayMs = options.reconnectDelayMs ?? RECONNECT_DELAY_MS;
    this.reconnectRetryMs = options.reconnectRetryMs ?? RECONNECT_RETRY_MS;
    this.reconnectMaxRetries = options.reconnectMaxRetries ?? RECONNECT_MAX_RETRIES;

    this.requireRecoveryApproval = options.requireRecoveryApproval ?? false;
    // 首次挂载可能恰好在本轮 IPC 之后。宽限一轮租约，但没有收到完整帧前不签发挑战。
    if (this.requireRecoveryApproval) this.armLeaseWatchdog();
    this.watchSleep(true);
    this.bot.on('death', this.onLifeChanged);
    this.bot.on('respawn', this.onLifeChanged);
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

  private get sessionEnded(): boolean {
    return this.disposed || this.connectionEnded || this.signal.aborted;
  }

  setReach(reach: number): void {
    if (this.sessionEnded) return;
    if (Number.isFinite(reach) && reach >= 1 && reach <= 6) {
      const changed = this.reach !== reach;
      this.reach = reach;
      if (changed && this.isActive()) {
        this.syncRunningSnapshot(true);
      }
      // 收到有效 API reach 时，同步原地更新 pendingReconnect 并持久化，保持对象引用身份不变。
      if (
        this.pendingReconnect &&
        this.reachSyncedFromApi &&
        this.pendingReconnect.reach !== reach
      ) {
        this.pendingReconnect.reach = reach;
        this.reconnectStore?.save(this.reconnectKey, this.pendingReconnect);
      }
    }
  }

  private get isPresetGuarded(): boolean {
    return Boolean(this.actions.attack?.fromPreset || this.actions.use?.fromPreset);
  }

  private get hasWeaponBoundAction(): boolean {
    return Boolean(this.actions.attack?.usesWeapon || this.actions.use?.usesWeapon);
  }

  isActive(): boolean {
    return Boolean(this.actions.attack || this.actions.use);
  }

  /** 只读预览。指定朝向只用于检查原视线，不修改 Bot 或改变普通点击的选取规则。 */
  previewClickTarget(look?: { yaw: number; pitch: number }): string | null {
    if (
      this.sessionEnded ||
      this.suspended ||
      this.isRuntimeLiteMode() ||
      this.sleeping() ||
      !Number.isFinite((look ?? this.bot.entity)?.yaw) ||
      !Number.isFinite((look ?? this.bot.entity)?.pitch)
    )
      return null;
    try {
      const target = targetAtCrosshair(this.bot, this.reach, undefined, false, look);
      return clickTargetSignature(this.bot, this.reach, target, look);
    } catch {
      return null;
    }
  }

  private get awaitingFirstClick(): boolean {
    return Boolean(this.actions.attack?.firstClick || this.actions.use?.firstClick);
  }

  private periodicTarget(action: InternalAction): ClickTarget | null {
    if (!action.firstClick) return targetAtCrosshair(this.bot, this.reach);
    let target: ClickTarget | null = null;
    try {
      target = targetAtCrosshair(this.bot, this.reach);
    } catch {
      // 未加载或异常交点必须保留人工暂停记录，不能按 miss 使用物品。
    }
    return this.confirmFirstClick(action, target) ? target : null;
  }

  private confirmFirstClick(action: InternalAction, target: ClickTarget | null): boolean {
    const guard = action.firstClick;
    if (!guard) return true;
    try {
      const signature =
        target && this.reach === guard.reach && this.anchorSpot && this.atSpot(this.anchorSpot)
          ? clickTargetSignature(this.bot, this.reach, target)
          : null;
      if (guard.verify(signature) && signature !== null && signature === guard.expectedTarget)
        return true;
    } catch {
      // 插件卸载、区块读取异常等情况都不能放行首包。
    }
    if (!this.sessionEnded && (this.actions.use === action || this.actions.attack === action)) {
      this.pauseAll();
      this.reason = '附身交还后首次点击前位置、目标、物品或授权已变化，已暂停，请人工核对';
      this.trace?.('[clicks] ' + this.reason);
    }
    return false;
  }

  private finishFirstClick(action: InternalAction): void {
    if (
      !action.firstClick ||
      this.sessionEnded ||
      (this.actions.use !== action && this.actions.attack !== action)
    )
      return;
    delete action.firstClick;
    if (!this.awaitingFirstClick) this.syncRunningSnapshot(true);
  }

  private watchSleep(enable: boolean): void {
    const method = enable ? 'on' : 'off';
    this.bot[method]('entitySleep', this.onSleep);
    this.bot[method]('entityWake', this.onWake);
    this.bot._client?.[method]?.('entity_metadata', this.onMetadata);
  }

  private metadataIndex(name: string, fallback: number): number {
    const keys = (
      this.bot.registry?.entitiesByName?.player as { metadataKeys?: string[] } | undefined
    )?.metadataKeys;
    const index = Array.isArray(keys) ? keys.indexOf(name) : -1;
    return index < 0 ? fallback : index;
  }

  private sleeping(): boolean {
    if (this.sleepSignal !== undefined) return this.sleepSignal;
    const meta = this.bot.entity?.metadata;
    const pose: unknown =
      meta && typeof meta === 'object' ? meta[this.metadataIndex('pose', 6)] : undefined;
    return (
      pose === 2 ||
      (typeof pose === 'string' && pose.toLowerCase() === 'sleeping') ||
      Boolean(this.bot.isSleeping)
    );
  }

  private readonly onSleep = (entity: { id: number }) => {
    if (!entity || entity.id !== this.bot.entity?.id) return;
    this.sleepSignal = true;
    this.pauseForSleep();
  };

  private readonly onWake = (entity: { id: number }) => {
    if (entity && entity.id === this.bot.entity?.id) this.sleepSignal = false;
  };

  private readonly onMetadata = (packet: {
    entityId: number;
    metadata?: { key: number; value: unknown }[];
  }) => {
    if (packet.entityId !== this.bot.entity?.id || !Array.isArray(packet.metadata)) return;
    const raw = packet.metadata.find((e) => e?.key === this.metadataIndex('pose', 6))?.value;
    const pose = typeof raw === 'string' ? raw.toLowerCase() : raw;
    const bed = packet.metadata.find((e) => e?.key === this.metadataIndex('sleeping_pos', 14));
    // 同包显式姿态优先；仅在缺少姿态时使用床位置增量。
    if (pose === 2 || pose === 'sleeping') this.onSleep(this.bot.entity);
    else if (pose != null || (bed && bed.value == null)) this.onWake(this.bot.entity);
    else if (bed?.value) this.onSleep(this.bot.entity);
  };

  private pauseForSleep(): boolean {
    if (!this.sleeping()) return false;
    if (
      !this.sessionEnded &&
      (this.isActive() || this.pendingReconnect || this.transition || this.ownUse)
    ) {
      this.pauseAll();
      this.reason = 'Bot 正在睡眠，已暂停左右键，请起床后手动续上';
      this.trace?.('[clicks] ' + this.reason);
    }
    return true;
  }

  private isRuntimeLiteMode(): boolean {
    return (
      typeof this.bot.blockAt !== 'function' ||
      typeof (this.bot.world as { raycast?: unknown } | undefined)?.raycast !== 'function'
    );
  }

  private readValidQuickBarSlot(): number | undefined {
    const slot = this.bot.quickBarSlot;
    return Number.isInteger(slot) && slot >= 0 && slot <= 8 ? slot : undefined;
  }

  private readCurrentSpot(): { dimension: string; x: number; y: number; z: number } | null {
    const pos = this.bot.entity?.position;
    const dimension = this.bot.game?.dimension;
    if (!pos || !dimension || ![pos.x, pos.y, pos.z].every(Number.isFinite)) return null;
    return { dimension, x: pos.x, y: pos.y, z: pos.z };
  }

  /** 进程内控制接口。宿主 IPC 仍须经过 withPluginAction 动作锁。 */
  handleControl(request: ClicksControlCommand, reach?: number): ClickActionResult {
    if (this.sessionEnded) return { ok: false, message: '插件会话已结束', status: this.status() };
    if (reach !== undefined && Number.isFinite(reach) && reach >= 1 && reach <= 6) {
      this.reachSyncedFromApi = true;
      this.setReach(reach);
    }
    switch (request.action) {
      case 'status':
        return { ok: true, message: this.status().summary, status: this.status() };
      case 'attack_stop':
        return this.stop('attack', request.remember ?? true);
      case 'use_stop':
        return this.stop('use', request.remember ?? true);
      case 'pause':
        return this.pauseAll();
      case 'cancel':
        return this.cancelAll();
    }
  }

  /** 统一指令入口（在 RunnerPlugin.execute 内调用，此时已处于 withPluginAction 锁内）。 */
  async handle(
    request: RunnerClickCommand,
    reach?: number,
    taskSignal?: AbortSignal,
  ): Promise<ClickActionResult> {
    if (this.sessionEnded || this.suspended)
      return {
        ok: false,
        message: this.sessionEnded ? '插件会话已结束' : '插件已暂停',
        status: this.status(),
      };
    this.checkHeartbeatGap();
    if (reach !== undefined && Number.isFinite(reach) && reach >= 1 && reach <= 6) {
      this.reachSyncedFromApi = true;
      this.setReach(reach);
    }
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
        return this.resumeStopped(taskSignal);
      case 'cancel':
        return this.cancelAll();
      case 'preset_capture':
        return this.capturePreset();
      case 'preset_read_weapon':
        return this.readHeldWeapon();
      case 'preset_apply':
        return this.applyPreset(request.preset, request.name, taskSignal);
    }
  }

  /** 对当前连接做前置能力与状态检查。 */
  private checkReadyForClick(): string | null {
    if (this.sessionEnded) return '插件会话已结束';
    if (this.suspended) return '插件已暂停';
    this.checkHeartbeatGap();
    if (this.requireRecoveryApproval && this.leaseDeadline === undefined)
      return '尚未收到完整控端心跳，请稍后再试';
    if (!this.bot.entity?.position) return 'Bot 尚未完全进入世界';
    if (this.pauseForSleep()) return 'Bot 正在睡眠，请起床后手动续上';
    if (this.isRuntimeLiteMode()) {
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
    if (button === 'use' && this.actions.attack?.armorStand) {
      return {
        ok: false,
        message: '盔甲架模式下右键模式不可用，请先停止左键盔甲架模式',
        status: this.status(),
      };
    }

    try {
      this.releaseUse();
      if (button === 'attack') {
        const target = targetAtCrosshair(this.bot, this.reach);
        if (this.pauseForSleep())
          return { ok: false, message: 'Bot 正在睡眠，请先起床', status: this.status() };
        if (target.kind === 'entity') {
          this.bot.attack(target.entity);
          const name = target.entity.username || target.entity.name || '实体';
          if (!this.pendingReconnect) this.reason = '';
          return { ok: true, message: `已单次左键攻击：${name}`, status: this.status() };
        }
        this.bot.swingArm('right');
        if (!this.pendingReconnect) this.reason = '';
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
      if (this.pauseForSleep())
        return { ok: false, message: 'Bot 正在睡眠，请先起床', status: this.status() };
      const triggered = this.performUse(target, offhand);
      if (!this.pendingReconnect) this.reason = '';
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
        return {
          ok: true,
          message: `已使用${handLabel}手持物品（下一 tick 松手）`,
          status: this.status(),
        };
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

    if (button === 'use' && this.actions.attack?.armorStand) {
      return {
        ok: false,
        message: '盔甲架模式下右键模式不可用，请先停止左键盔甲架模式',
        status: this.status(),
      };
    }
    if (button === 'attack' && initial?.armorStand && this.actions.use) {
      return {
        ok: false,
        message: '右键模式运行中，无法开启盔甲架模式，请先停止右键',
        status: this.status(),
      };
    }

    if (button === 'use' || initial?.armorStand) this.releaseUse();
    if (button === 'attack') {
      this.aiming = false;
    }

    this.controlEpoch++;
    this.transition = undefined;
    const wasIdle = !this.isActive();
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
    if (!this.isPresetGuarded) {
      this.anchorLook = null;
    }
    if (!this.hasWeaponBoundAction) {
      this.activeWeapon = undefined;
    }
    if (mode === 'interval') {
      if (wasIdle) {
        // 新一轮手动周期开始时作废上一轮旧暂停计划，防止跨轮续上把受保护预设迁移到别处。
        this.stoppedPlan = null;
        this.stoppedPlanEpoch = 0;
        this.sessionEpoch += 1;
        this.anchorSpot = this.readCurrentSpot();
        this.anchorLook = null;
      } else if (!this.anchorSpot) {
        this.anchorSpot = this.readCurrentSpot();
      }
      this.activeSlot = this.readValidQuickBarSlot();
    }
    this.clearPendingRecoveryState();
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
    if (
      !Number.isInteger(interval) ||
      interval < MIN_CLICK_INTERVAL ||
      interval > MAX_CLICK_INTERVAL
    ) {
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
    if (this.sessionEnded) return { ok: false, message: '插件会话已结束', status: this.status() };
    this.controlEpoch += 1;
    if (this.transition) {
      // 切换物品/朝向时插入停止，其他侧也不能继续使用不确定的主手或视线。
      const before = this.transition.before;
      this.transition = undefined;
      if (before && !remember) delete before.clicks[button];
      const saved = this.rememberStopped(undefined, before);
      this.clearActivePlan();
      this.reason = saved ? '已中止切换，请核对主手和朝向后手动续上' : '';
      return { ok: true, message: this.reason || '已中止切换并停止操作', status: this.status() };
    }
    if (button === 'use') this.releaseUse();
    const saved = remember && this.rememberStopped(button);
    const side = button === 'attack' ? '左键' : '右键';
    const message = `已停止${side}${saved ? '（已保留记录，可续上操作）' : ''}`;
    const pending = this.pendingReconnect;
    if (pending) {
      // 恢复任务在等待或转头期间仍持有同一个计划对象，提交时只读取剩余侧。
      delete pending.clicks[button];
      const remaining = pending.clicks.attack ?? pending.clicks.use;
      if (remaining) {
        if (!remaining.usesWeapon) delete pending.weapon;
        if (!remaining.fromPreset) delete pending.presetGuarded;
        this.reconnectStore?.save(this.reconnectKey, pending);
      } else {
        this.clearReconnectPlan();
        this.reason = '';
        if (!this.ownUse) this.detach();
      }
      this.trace?.(`[clicks] ${message}`);
      return { ok: true, message, status: this.status() };
    }
    if (button === 'attack') {
      this.aiming = false;
    }
    delete this.actions[button];
    if (!this.isPresetGuarded) {
      this.anchorLook = null;
    }
    if (!this.hasWeaponBoundAction) {
      this.activeWeapon = undefined;
    }
    if (!this.isActive()) {
      this.reason = '';
      this.anchorSpot = null;
      this.anchorLook = null;
      this.activeSlot = undefined;
      this.activeWeapon = undefined;
    }
    this.syncRunningSnapshot(true);
    if (!this.isActive() && !this.ownUse) this.detach();
    this.trace?.(`[clicks] ${message}`);
    return { ok: true, message, status: this.status() };
  }

  private clearActivePlan(): void {
    this.clearRunningActions();
    this.activeWeapon = undefined;
    this.activeSlot = undefined;
    this.anchorSpot = null;
    this.anchorLook = null;
    this.clearReconnectPlan();
  }

  pauseAll(): ClickActionResult {
    if (this.sessionEnded) return { ok: false, message: '插件会话已结束', status: this.status() };
    this.controlEpoch += 1;
    const saved = this.rememberStopped();
    const pausedRecovering = !this.isActive() && Boolean(this.pendingReconnect);
    this.transition = undefined;
    this.clearActivePlan();
    this.reason = '';
    const message = pausedRecovering
      ? '已暂停自动恢复（已保留动作，可续上操作）'
      : saved
        ? '已暂停操作（已保留周期动作，可续上操作）'
        : '已停止当前操作';
    this.trace?.(`[clicks] ${message}`);
    return { ok: true, message, status: this.status() };
  }

  cancelAll(): ClickActionResult {
    if (this.sessionEnded) return { ok: false, message: '插件会话已结束', status: this.status() };
    this.transition = undefined;
    this.controlEpoch += 1;
    this.clearRunningActions();
    this.stoppedPlan = null;
    this.stoppedPlanEpoch = 0;
    this.activeWeapon = undefined;
    this.activeSlot = undefined;
    this.anchorSpot = null;
    this.anchorLook = null;
    this.clearReconnectPlan();
    this.reason = '';
    this.trace?.('[clicks] 已取消操作并清除保留记录');
    return { ok: true, message: '已取消操作并清除保留记录', status: this.status() };
  }

  private beginTransition(): Transition {
    const before =
      this.pendingReconnect ?? this.buildCurrentReconnectPlan() ?? this.runningSnapshot;
    this.transition = {
      epoch: ++this.controlEpoch,
      before: before ? structuredClone(before) : null,
    };
    return this.transition;
  }

  private ownsTransition(transition: Transition): boolean {
    this.checkHeartbeatGap();
    return (
      !this.sessionEnded &&
      !this.suspended &&
      this.transition === transition &&
      this.controlEpoch === transition.epoch
    );
  }

  private stopAfterFailedTransition(
    transition: Transition,
    baseMessage: string,
    hadActive: boolean,
    mutatedItem: boolean,
    mutatedLook: boolean,
    prevSlot: number | undefined,
  ): ClickActionResult {
    // 已暂停、断线、取消或切到下一轮时，迟到的 equip/look 不得操作槽位、松手或清盘。
    if (!this.ownsTransition(transition))
      return { ok: false, message: baseMessage, status: this.status() };
    // 只要朝向或手持物品已经变更且原会话有运行中动作（含部分清理后抛错），必须彻底停止并清理存档以防误点或旧快照复活。
    if ((this.isActive() || hadActive) && (mutatedItem || mutatedLook)) {
      if (!mutatedItem && prevSlot !== undefined && this.bot.quickBarSlot !== prevSlot) {
        try {
          this.bot.setQuickBarSlot(prevSlot);
        } catch {
          // Best-effort restore slot before stopping active actions.
        }
      }
      this.clearRunningActions(!this.connectionEnded);
      this.activeWeapon = undefined;
      this.activeSlot = undefined;
      this.anchorSpot = null;
      this.anchorLook = null;
      this.clearReconnectPlan();
      const msg = `${baseMessage}；因朝向或手持物品已变更且无法可靠还原，已停止原操作以防误点`;
      this.reason = msg;
      this.trace?.(`[clicks] ${msg}`);
      return { ok: false, message: msg, status: this.status() };
    }
    if (!this.isActive() && hadActive) {
      this.activeWeapon = undefined;
      this.activeSlot = undefined;
      this.anchorSpot = null;
      this.anchorLook = null;
      this.clearReconnectPlan();
    }
    return { ok: false, message: baseMessage, status: this.status() };
  }

  async resumeStopped(
    taskSignal?: AbortSignal,
    handoff?: PossessHandoff,
  ): Promise<ClickActionResult> {
    const plan = this.stoppedPlan;
    if (!plan) {
      return { ok: false, message: '没有可续上的已暂停动作', status: this.status() };
    }
    if (this.pendingReconnect) {
      return { ok: false, message: '另一侧正在自动恢复，请稍后再续上', status: this.status() };
    }
    if (taskSignal?.aborted) {
      return { ok: false, message: '续上操作已取消', status: this.status() };
    }
    const blocked = this.checkReadyForClick();
    if (blocked) return { ok: false, message: blocked, status: this.status() };

    if (this.isActive() && this.stoppedPlanEpoch !== this.sessionEpoch) {
      return {
        ok: false,
        message: '已保留动作属于上一轮操作，请先暂停或取消当前操作后再续上',
        status: this.status(),
      };
    }

    if (
      handoff &&
      (this.isActive() ||
        plan.attack?.target ||
        this.previewClickTarget(plan) !== handoff.expectedTarget ||
        this.reach !== handoff.reach)
    ) {
      return {
        ok: false,
        message: '无法确认附身交还的原目标，请人工核对后续上',
        status: this.status(),
      };
    }

    const nextAttackIsArmorStand = Boolean(
      plan.attack ? plan.attack.target === 'armorstand' : this.actions.attack?.armorStand,
    );
    const nextHasUse = Boolean(plan.use || this.actions.use);
    if (nextAttackIsArmorStand && nextHasUse) {
      return {
        ok: false,
        message: '盔甲架模式下右键模式不可用，无法合并续上',
        status: this.status(),
      };
    }

    if (!this.atPlan(plan)) {
      return {
        ok: false,
        message: `请先回到 ${plan.dimension} (${plan.x.toFixed(1)}, ${plan.y.toFixed(1)}, ${plan.z.toFixed(1)}) 的 1.5 格内再续上操作`,
        status: this.status(),
      };
    }

    const transition = this.beginTransition();
    const hadActive = this.isActive();
    const prevSlot = this.readValidQuickBarSlot();
    let mutatedItem = false;
    let mutatedLook = false;

    const canStillResume = (): boolean =>
      this.ownsTransition(transition) &&
      !this.pauseForSleep() &&
      !taskSignal?.aborted &&
      (typeof this.bot.health !== 'number' || this.bot.health > 0) &&
      this.bot.game?.gameMode !== 'spectator' &&
      !this.bot.currentWindow &&
      (!this.bot.usingHeldItem || this.ownUse) &&
      this.atPlan(plan);

    try {
      const activeWeapon = this.hasWeaponBoundAction ? this.activeWeapon : undefined;
      if (
        activeWeapon &&
        plan.weapon &&
        (plan.weapon.name !== activeWeapon.name ||
          plan.weapon.fingerprint !== activeWeapon.fingerprint)
      ) {
        return {
          ok: false,
          message: '已暂停动作和运行中动作绑定的物品不同，无法同时续上',
          status: this.status(),
        };
      }
      const weapon = plan.weapon ?? activeWeapon;
      if (weapon) {
        if (!isPresetWeapon(weapon)) {
          return {
            ok: false,
            message: '已保留动作的武器指纹无效，请重新启动预设',
            status: this.status(),
          };
        }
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
          mutatedItem = true;
          this.releaseUse();
          await this.bot.equip(matched as never, 'hand');
          if (!canStillResume()) {
            return this.stopAfterFailedTransition(
              transition,
              '装备武器期间状态、位置或控制连接已变化，已取消续上',
              hadActive,
              mutatedItem,
              mutatedLook,
              prevSlot,
            );
          }
          if (
            !matchesPresetWeapon(this.bot.heldItem as InventoryItemLike | null | undefined, weapon)
          ) {
            return this.stopAfterFailedTransition(
              transition,
              `已取消续上：主手武器与「${weaponDisplayLabel(weapon)}」不匹配`,
              hadActive,
              mutatedItem,
              mutatedLook,
              prevSlot,
            );
          }
        }
      }

      mutatedLook = true;
      const look = this.anchorLook ?? plan;
      await this.bot.look(look.yaw, look.pitch, true);
      if (!canStillResume()) {
        return this.stopAfterFailedTransition(
          transition,
          '恢复朝向期间状态、位置或控制连接已变化，已取消续上',
          hadActive,
          mutatedItem,
          mutatedLook,
          prevSlot,
        );
      }
      if (
        weapon &&
        !matchesPresetWeapon(this.bot.heldItem as InventoryItemLike | null | undefined, weapon)
      ) {
        return this.stopAfterFailedTransition(
          transition,
          `已取消续上：主手武器与「${weaponDisplayLabel(weapon)}」不匹配`,
          hadActive,
          mutatedItem,
          mutatedLook,
          prevSlot,
        );
      }

      // 全部异步校验通过后再同步切槽位并提交新状态，避免失败时污染旧动作。
      this.releaseUse();
      if (!weapon && plan.slot !== undefined) {
        mutatedItem = true;
        this.bot.setQuickBarSlot(plan.slot);
      }
      if (!canStillResume()) {
        return this.stopAfterFailedTransition(
          transition,
          '切换槽位时状态已变化，已取消续上',
          hadActive,
          mutatedItem,
          mutatedLook,
          prevSlot,
        );
      }
      this.clearPendingRecoveryState();
      if (!hadActive) {
        this.sessionEpoch += 1;
      }
      const guarded = Boolean(plan.presetGuarded);
      this.restoreActions(plan);
      if (handoff) {
        for (const action of Object.values(this.actions)) {
          if (action) action.firstClick = handoff;
        }
      }
      this.activeWeapon = this.hasWeaponBoundAction ? weapon : undefined;
      this.stoppedPlan = null;
      this.stoppedPlanEpoch = 0;
      if (guarded || !this.anchorSpot) {
        this.anchorSpot = {
          dimension: plan.dimension,
          x: plan.x,
          y: plan.y,
          z: plan.z,
        };
      }
      if (guarded) {
        this.anchorLook = { yaw: plan.yaw, pitch: plan.pitch };
      }
      this.activeSlot = this.readValidQuickBarSlot() ?? plan.slot;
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
      return this.stopAfterFailedTransition(
        transition,
        `续上操作失败：${msg}`,
        hadActive,
        mutatedItem,
        mutatedLook,
        prevSlot,
      );
    } finally {
      if (this.transition === transition) this.transition = undefined;
    }
  }

  private resolveItemDisplayName(
    item: InventoryItemLike | null | undefined,
    slot: number,
  ): string | undefined {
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

  private restoreActions({ attack, use }: SavedRepeatedClicks): void {
    if (attack) {
      this.actions.attack = {
        mode: 'interval',
        interval: attack.interval,
        remaining: attack.interval,
        offhand: false,
        armorStand: attack.target === 'armorstand' || undefined,
        monster: attack.target === 'monster' || undefined,
        located: attack.target === 'monster' ? (attack.located ?? true) : undefined,
        noteTriggered: attack.target === 'armorstand' ? Boolean(attack.noteTriggered) : undefined,
        fromPreset: attack.fromPreset,
        usesWeapon: attack.usesWeapon,
      };
    }
    if (use) {
      this.actions.use = {
        mode: 'interval',
        interval: use.interval,
        remaining: use.interval,
        offhand: use.offhand,
        fromPreset: use.fromPreset,
        usesWeapon: use.usesWeapon,
      };
    }
  }

  private snapshotRepeatedClicks(saveOrigin = false): SavedRepeatedClicks {
    const clicks: SavedRepeatedClicks = {};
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
    if (saveOrigin) {
      if (clicks.attack?.target === 'armorstand')
        clicks.attack.noteTriggered = Boolean(
          this.actions.attack?.noteTriggered || this.actions.attack?.sendingNote,
        );
      if (clicks.attack?.target === 'monster')
        clicks.attack.located = Boolean(this.actions.attack?.located);
      for (const button of ['attack', 'use'] as const) {
        const saved = clicks[button];
        if (!saved) continue;
        saved.fromPreset = Boolean(this.actions[button]?.fromPreset);
        saved.usesWeapon = Boolean(this.actions[button]?.usesWeapon);
      }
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
    if (
      !this.bot.entity?.position ||
      (typeof this.bot.health === 'number' && this.bot.health <= 0)
    ) {
      return { ok: false, message: 'Bot 未就绪或处于死亡状态', status: this.status() };
    }
    if (this.bot.currentWindow) {
      return {
        ok: false,
        message: 'Bot 正在操作容器，请先关闭窗口再校准武器',
        status: this.status(),
      };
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

  async applyPreset(
    preset: ClickPresetData,
    name?: string,
    taskSignal?: AbortSignal,
  ): Promise<ClickActionResult> {
    if (taskSignal?.aborted) {
      return { ok: false, message: '启动预设已取消', status: this.status() };
    }
    const blocked = this.checkReadyForClick();
    if (blocked) return { ok: false, message: blocked, status: this.status() };
    if (!preset.clicks.attack && !preset.clicks.use) {
      return { ok: false, message: '预设不包含可运行的周期动作', status: this.status() };
    }
    if (preset.clicks.attack?.target === 'armorstand' && preset.clicks.use) {
      return {
        ok: false,
        message: '盔甲架模式下右键模式不可用，请删除并重新保存该预设',
        status: this.status(),
      };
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

    const transition = this.beginTransition();
    const hadActive = this.isActive();
    const prevSlot = this.readValidQuickBarSlot();
    let mutatedItem = false;
    let mutatedLook = false;

    const canStillApply = (): boolean =>
      this.ownsTransition(transition) &&
      !this.pauseForSleep() &&
      !taskSignal?.aborted &&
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
          mutatedItem = true;
          this.releaseUse();
          await this.bot.equip(matched as never, 'hand');
          if (!canStillApply()) {
            return this.stopAfterFailedTransition(
              transition,
              '启动预设已取消：装备武器期间 Bot 状态、位置或控制连接发生变化',
              hadActive,
              mutatedItem,
              mutatedLook,
              prevSlot,
            );
          }
          if (
            !matchesPresetWeapon(this.bot.heldItem as InventoryItemLike | null | undefined, weapon)
          ) {
            return this.stopAfterFailedTransition(
              transition,
              `启动预设已取消：主手武器与「${weaponDisplayLabel(weapon)}」不匹配`,
              hadActive,
              mutatedItem,
              mutatedLook,
              prevSlot,
            );
          }
        }
      }

      mutatedLook = true;
      await this.bot.look(preset.yaw, preset.pitch, true);
      if (!canStillApply()) {
        return this.stopAfterFailedTransition(
          transition,
          '启动预设已取消：恢复朝向期间 Bot 状态、位置或控制连接发生变化',
          hadActive,
          mutatedItem,
          mutatedLook,
          prevSlot,
        );
      }
      if (
        weapon &&
        !matchesPresetWeapon(this.bot.heldItem as InventoryItemLike | null | undefined, weapon)
      ) {
        return this.stopAfterFailedTransition(
          transition,
          `启动预设已取消：主手武器与「${weaponDisplayLabel(weapon)}」不匹配`,
          hadActive,
          mutatedItem,
          mutatedLook,
          prevSlot,
        );
      }

      // 全部校验通过后再先切槽位（若抛错走统一清理防止旧快照复活），再清旧动作并提交新预设。
      if (!weapon) {
        mutatedItem = true;
        this.releaseUse();
        this.bot.setQuickBarSlot(preset.slot);
      }
      if (!canStillApply()) {
        return this.stopAfterFailedTransition(
          transition,
          '切换槽位时状态已变化，已取消预设',
          hadActive,
          mutatedItem,
          mutatedLook,
          prevSlot,
        );
      }
      this.clearPendingRecoveryState();
      this.clearRunningActions(true);
      this.stoppedPlan = null;
      this.stoppedPlanEpoch = 0;
      this.sessionEpoch += 1;
      const boundWeapon = Boolean(weapon);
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
          fromPreset: true,
          usesWeapon: boundWeapon || undefined,
        };
      }
      if (preset.clicks.use) {
        const use = preset.clicks.use;
        this.actions.use = {
          mode: 'interval',
          interval: use.interval,
          remaining: use.interval,
          offhand: use.offhand,
          fromPreset: true,
          usesWeapon: boundWeapon || undefined,
        };
      }
      this.activeWeapon = weapon;
      this.activeSlot = this.readValidQuickBarSlot() ?? preset.slot;
      this.anchorSpot = {
        dimension: preset.dimension,
        x: preset.x,
        y: preset.y,
        z: preset.z,
      };
      this.anchorLook = { yaw: preset.yaw, pitch: preset.pitch };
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
      return this.stopAfterFailedTransition(
        transition,
        `启动预设失败：${msg}`,
        hadActive,
        mutatedItem,
        mutatedLook,
        prevSlot,
      );
    } finally {
      if (this.transition === transition) this.transition = undefined;
    }
  }

  status(): ClickStatusSnapshot {
    const attack = this.toSummary(this.actions.attack);
    const use = this.toSummary(this.actions.use);
    const attackPausedByUse = Boolean(this.actions.use && this.actions.attack?.monster);
    const paused = this.pausedByWindow || this.pausedByBusy;

    const pauseHints: string[] = [];
    if (this.pausedByWindow) pauseHints.push('窗口/物品使用期间暂停');
    if (this.pausedByBusy) pauseHints.push('其他任务运行期间自动让路');

    const parts: string[] = [
      `左键：${formatActionLabel(attack)}${attackPausedByUse && !paused ? '（独立右键开启期间暂停）' : ''}`,
      `右键：${formatActionLabel(use)}`,
    ];
    const recovering = Boolean(this.pendingReconnect && !attack && !use);
    if (pauseHints.length) parts.push(pauseHints.join('、'));
    if (recovering) {
      parts.push(
        this.pendingRecoveryKind === 'control'
          ? this.suspended
            ? '插件更新已冻结，等待重新授权'
            : '等待完整心跳和 API 授权…'
          : '掉线重连自动恢复中…',
      );
    }
    if (this.reason) parts.push(this.reason);
    if (this.stoppedPlan && !attack && !use && !recovering) parts.push('有已保留动作，可续上操作');

    const compactParts = [
      attack
        ? `左:${formatActionLabel(attack, true)}${attackPausedByUse && !paused ? '（暂停）' : ''}`
        : '',
      use ? `右:${formatActionLabel(use, true)}` : '',
    ].filter(Boolean);
    const compactSummary = compactParts.length
      ? `${compactParts.join(' | ')}${paused ? '（暂停）' : ''}`
      : recovering
        ? '自动恢复中…'
        : this.stoppedPlan
          ? '已暂停（可续上）'
          : '未运行';

    return {
      active: Boolean(attack || use),
      recovering,
      ...(recovering && this.pendingReconnect
        ? {
            recoveringSides: (['attack', 'use'] as const).filter((button) =>
              Boolean(this.pendingReconnect?.clicks[button]),
            ),
          }
        : {}),
      liteMode: this.isRuntimeLiteMode(),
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
   * - Runner 读档必须再次收到完整 IPC 心跳和 API 确认，跨进程无连续性证明则只允许人工续上。
   */
  async scheduleReconnectRecovery(
    source: 'startup' | 'update' | 'rollback' | 'reconnect' = 'reconnect',
  ): Promise<void> {
    if (
      !this.reconnectStore ||
      this.sessionEnded ||
      this.suspended ||
      this.isActive() ||
      this.pendingReconnect
    )
      return;
    const plan = this.reconnectStore.load(this.reconnectKey);
    if (!plan) return;
    // 当前宿主不保证提供启动身份。首次 spawn 若在 setup 前已断开，下一次
    // 虽标为 reconnect，也必须核对同一进程是否真正写过此档。
    if (
      (this.launchId !== undefined && plan.launchId !== this.launchId) ||
      (this.pluginEpoch !== undefined && plan.pluginEpoch !== this.pluginEpoch)
    ) {
      this.reconnectStore.clear(this.reconnectKey);
      this.trace?.('[clicks] 检测到 Bot 重启或插件已停用/重新授权，已作废旧的掉线恢复记录');
      return;
    }

    this.normalizePlanOrigins(plan);
    this.sessionEpoch += 1;
    this.pendingReconnect = plan;
    this.pendingRecoveryKind = 'reconnect';
    if (this.pauseForSleep()) return;
    if (plan.requiresManualReview) {
      this.pausePending('附身交还后的首次点击尚未核验，请人工确认后续上');
      return;
    }
    const sameProcess =
      source === 'reconnect' &&
      (!this.requireRecoveryApproval ||
        this.reconnectStore.hasLocalSnapshot?.(this.reconnectKey) === true);
    if (!sameProcess && (!this.launchId || !this.pluginEpoch)) {
      this.pausePending('无法确认与上次启动为同一会话，已保留动作，请核对后手动续上');
      return;
    }
    if (this.reconnectDelayMs > 0 && !(await sleepAbortable(this.reconnectDelayMs, this.signal)))
      return;
    if (!this.ownsRecovery(plan)) return;
    if (this.requireRecoveryApproval || plan.requiresControlApproval) {
      this.enterControlRecoveryWait(plan);
      return;
    }

    for (let attempt = 0; attempt <= this.reconnectMaxRetries; attempt++) {
      if (!this.ownsRecovery(plan)) return;
      try {
        await this.runAction(async (actionSignal) => {
          actionSignal.throwIfAborted();
          if (!this.ownsRecovery(plan)) return;
          await this.applyReconnectPlan(plan, actionSignal, 'reconnect');
        });
        return;
      } catch (err) {
        if (!this.ownsRecovery(plan)) return;
        if (isPluginSuspended(err)) return this.suspendForUpdate();
        if (isControlDisconnectedError(err)) return this.handleControlDisconnected();
        if ((isBusyError(err) || isAbortError(err)) && attempt < this.reconnectMaxRetries) {
          if (!(await sleepAbortable(this.reconnectRetryMs, this.signal))) return;
          continue;
        }
        this.pausePending(
          isBusyError(err)
            ? '掉线重连后未自动恢复：Bot 正在执行其他任务（可稍后点击续上操作）'
            : '掉线重连后未自动恢复：' +
                (isAbortError(err) ? '动作多次中断，请手动续上' : String(err)),
        );
        return;
      }
    }
  }

  private normalizePlanOrigins(plan: ReconnectRecoveryPlan): void {
    // 旧档仅有整组标记。新档中显式的 false 必须保留。
    for (const action of Object.values(plan.clicks)) {
      if (!action) continue;
      action.fromPreset ??= Boolean(plan.presetGuarded);
      action.usesWeapon ??= Boolean(plan.weapon);
    }
    // 旧档缺阶段时不假定怪物已定位，也不补敲可能已触发过的音符盒。
    const attack = plan.clicks.attack;
    if (attack?.target === 'monster') attack.located ??= false;
    if (attack?.target === 'armorstand') attack.noteTriggered ??= true;
  }

  private pausePending(reason: string): void {
    if (!this.pendingReconnect || this.sessionEnded) return;
    this.rememberStopped();
    this.clearReconnectPlan();
    this.reason = reason;
    this.trace?.(`[clicks] ${reason}`);
  }

  private enterControlRecoveryWait(plan: ReconnectRecoveryPlan): void {
    if (this.sessionEnded) return;
    this.clearPendingRecoveryState();
    this.normalizePlanOrigins(plan);
    plan.requiresControlApproval = true;
    this.runningSnapshot = plan;
    this.pendingReconnect = plan;
    this.pendingRecoveryKind = 'control';
    this.recoveryChallenge = { token: randomUUID() };
    this.reconnectStore?.save(this.reconnectKey, plan);
    this.reason = '控制后端失联或游戏重连，已暂停动作，等待完整心跳和 API 实时授权';
    this.ensureControlRecoveryWatch();
    this.trace?.(`[clicks] ${this.reason}`);
  }

  // 单侧停止保留计划对象。取消、暂停、停用和新启动都会取消其所有权。
  private ownsRecovery(plan: ReconnectRecoveryPlan): boolean {
    return (
      !this.sessionEnded && !this.suspended && this.pendingReconnect === plan && !this.isActive()
    );
  }

  private async ensureMatchedWeapon(
    weapon: NonNullable<ReconnectRecoveryPlan['weapon']>,
  ): Promise<string | null> {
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
    kind: 'reconnect' | 'control' = 'reconnect',
    approvalExpiresAt?: number,
  ): Promise<true | void> {
    const stillOwnsRecovery = () => {
      this.checkHeartbeatGap();
      if (!this.ownsRecovery(plan) || this.pauseForSleep()) return false;
      if (actionSignal.aborted) throw new DOMException('恢复任务已中止', 'AbortError');
      if (approvalExpiresAt !== undefined && Date.now() >= approvalExpiresAt) {
        this.pausePending('装备或转头期间恢复授权已过期，请核对后手动续上');
        return false;
      }
      return true;
    };
    const failPrefix = kind === 'control' ? '控制后端恢复连接后未自动续上' : '掉线重连后未自动恢复';
    const fallbackToStopped = (detail: string) => {
      if (!stillOwnsRecovery()) return;
      this.pausePending(`${failPrefix}：${detail}`);
    };

    if (!stillOwnsRecovery()) return;
    const blocked = this.checkReadyForClick();
    if (blocked) {
      fallbackToStopped(blocked);
      return;
    }
    if (plan.clicks.attack?.target === 'armorstand' && plan.clicks.use) {
      fallbackToStopped('盔甲架模式下右键模式不可用');
      return;
    }
    const atSpot = (): boolean => this.atSpot(plan);
    if (!atSpot()) {
      fallbackToStopped(
        `位置已偏离原挂机点 ${plan.dimension} (${plan.x.toFixed(1)}, ${plan.y.toFixed(1)}, ${plan.z.toFixed(1)}) 的 ${PRESET_RADIUS} 格范围（回到原位可点击续上操作）`,
      );
      return;
    }

    const canStillApply = (): boolean =>
      stillOwnsRecovery() &&
      (typeof this.bot.health !== 'number' || this.bot.health > 0) &&
      this.bot.game?.gameMode !== 'spectator' &&
      !this.bot.currentWindow &&
      (!this.bot.usingHeldItem || this.ownUse) &&
      atSpot();

    const before = {
      plan,
      yaw: this.bot.entity.yaw,
      pitch: this.bot.entity.pitch,
      slot: this.readValidQuickBarSlot(),
      held: this.bot.heldItem,
    };
    this.recoveryBefore = before;
    try {
      // 最新 API 下发的 reach 优先，存档 reach 仅在尚未收到 API 同步时作为兜底。
      if (!this.reachSyncedFromApi && plan.reach !== undefined) {
        this.setReach(plan.reach);
      }
      const weapon = plan.weapon;
      if (weapon) {
        if (!isPresetWeapon(weapon)) {
          fallbackToStopped('记录的武器指纹无效');
          return;
        }
        const equipErr = await this.ensureMatchedWeapon(weapon);
        if (equipErr && plan.weapon) {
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
        plan.weapon &&
        !matchesPresetWeapon(this.bot.heldItem as InventoryItemLike | null | undefined, plan.weapon)
      ) {
        fallbackToStopped(`主手武器与「${weaponDisplayLabel(plan.weapon)}」不匹配`);
        return;
      }

      if (!plan.weapon && plan.slot !== undefined) {
        this.releaseUse();
        this.bot.setQuickBarSlot(plan.slot);
      }
      if (!stillOwnsRecovery()) return;

      const guarded = Boolean(plan.presetGuarded);
      this.restoreActions(plan.clicks);
      this.activeWeapon = plan.weapon;
      this.activeSlot = this.readValidQuickBarSlot() ?? plan.slot;
      this.anchorSpot = {
        dimension: plan.dimension,
        x: plan.x,
        y: plan.y,
        z: plan.z,
      };
      this.anchorLook = guarded ? { yaw: plan.yaw, pitch: plan.pitch } : null;
      this.pausedByBusy = false;
      this.reason =
        kind === 'control'
          ? plan.weapon
            ? `控制后端恢复连接后已校验武器「${weaponDisplayLabel(plan.weapon)}」并自动续上周期操作`
            : '控制后端恢复连接后已自动续上周期操作'
          : plan.weapon
            ? `掉线重连后已校验武器「${weaponDisplayLabel(plan.weapon)}」并自动恢复周期操作`
            : '掉线重连后已自动恢复周期操作';
      // 先覆写新快照再清理等待恢复状态，绝不误删刚刚落盘的新快照。
      this.syncRunningSnapshot(true);
      this.clearPendingRecoveryState();
      this.ensureAttached();
      this.trace?.(`[clicks] ${this.reason}`);
      return true;
    } catch (err) {
      if (
        isControlDisconnectedError(err) ||
        isPluginSuspended(err) ||
        isAbortError(err) ||
        isBusyError(err)
      ) {
        throw err;
      }
      fallbackToStopped(err instanceof Error ? err.message : String(err));
    } finally {
      if (this.recoveryBefore === before) this.recoveryBefore = undefined;
    }
  }

  private buildCurrentReconnectPlan(): ReconnectRecoveryPlan | null {
    const clicks = this.snapshotRepeatedClicks(true);
    if (!clicks.attack && !clicks.use) return null;
    const guarded = this.isPresetGuarded;
    const spot = this.anchorSpot ?? this.readCurrentSpot();
    const yaw = guarded && this.anchorLook ? this.anchorLook.yaw : this.bot.entity?.yaw;
    const pitch = guarded && this.anchorLook ? this.anchorLook.pitch : this.bot.entity?.pitch;
    if (!spot || ![yaw, pitch].every(Number.isFinite)) {
      return null;
    }
    const weapon = this.hasWeaponBoundAction ? this.activeWeapon : undefined;
    const slot = this.activeSlot ?? this.readValidQuickBarSlot();
    return {
      clicks,
      dimension: spot.dimension,
      x: spot.x,
      y: spot.y,
      z: spot.z,
      yaw,
      pitch,
      ...(slot !== undefined ? { slot } : {}),
      reach: this.reach,
      ...(weapon ? { weapon: { ...weapon } } : {}),
      ...(guarded ? { presetGuarded: true } : {}),
      ...(this.awaitingFirstClick ? { requiresManualReview: true } : {}),
      ...(this.launchId !== undefined ? { launchId: this.launchId } : {}),
      ...(this.pluginEpoch !== undefined ? { pluginEpoch: this.pluginEpoch } : {}),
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

  private clearPendingRecoveryState(): void {
    this.pendingReconnect = null;
    this.pendingRecoveryKind = null;
    this.controlRecoveryBusyRetries = 0;
    this.recoveryAbortRetries = 0;
    this.lastBusyFailureAt = undefined;
    this.recoveryBefore = undefined;
    this.recoveryInFlight = undefined;
    this.recoveryChallenge = undefined;
    this.probingRecovery = undefined;
    this.detachControlRecoveryWatch();
  }

  private clearReconnectPlan(): void {
    this.runningSnapshot = null;
    this.clearPendingRecoveryState();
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
    this.transition = undefined;
    this.stopHeartbeatWatch();
    this.watchSleep(false);
    this.bot.off('death', this.onLifeChanged);
    this.bot.off('respawn', this.onLifeChanged);
    if (!this.preserveReconnectOnDispose && (this.runningSnapshot || this.pendingReconnect)) {
      this.clearReconnectPlan();
    } else {
      this.clearPendingRecoveryState();
    }
    this.clearRunningActions(!this.connectionEnded);
    this.stoppedPlan = null;
    this.stoppedPlanEpoch = 0;
    this.anchorSpot = null;
    this.anchorLook = null;
    this.activeSlot = undefined;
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

  private rememberStopped(
    button?: ClickButton,
    plan = this.transition?.before ?? this.pendingReconnect ?? this.buildCurrentReconnectPlan(),
  ): boolean {
    if (!plan) return false;
    const attack = button === 'use' ? undefined : plan.clicks.attack;
    const use = button === 'attack' ? undefined : plan.clicks.use;
    if (!attack && !use) return false;

    const prev =
      this.stoppedPlan &&
      this.stoppedPlanEpoch === this.sessionEpoch &&
      this.sameSpot(plan, this.stoppedPlan)
        ? this.stoppedPlan
        : null;
    const mergedAttack = attack ?? prev?.attack;
    const mergedUse = use ?? prev?.use;
    const guarded = Boolean(mergedAttack?.fromPreset || mergedUse?.fromPreset);
    const anchor =
      guarded && prev?.presetGuarded && !attack?.fromPreset && !use?.fromPreset ? prev : plan;
    const weapon =
      attack?.usesWeapon || use?.usesWeapon
        ? plan.weapon
        : mergedAttack?.usesWeapon || mergedUse?.usesWeapon
          ? prev?.weapon
          : undefined;
    this.stoppedPlan = {
      ...(mergedAttack ? { attack: { ...mergedAttack } } : {}),
      ...(mergedUse ? { use: { ...mergedUse } } : {}),
      dimension: anchor.dimension,
      x: anchor.x,
      y: anchor.y,
      z: anchor.z,
      yaw: anchor.yaw,
      pitch: anchor.pitch,
      slot: anchor.slot ?? plan.slot ?? prev?.slot,
      ...(weapon ? { weapon: { ...weapon } } : {}),
      ...(guarded ? { presetGuarded: true } : {}),
    };
    this.stoppedPlanEpoch = this.sessionEpoch;
    return true;
  }

  private sameSpot(
    a: { dimension: string; x: number; y: number; z: number },
    b: { dimension: string; x: number; y: number; z: number },
  ): boolean {
    if (a.dimension !== b.dimension) return false;
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= PRESET_RADIUS;
  }

  private atSpot(spot: { dimension: string; x: number; y: number; z: number }): boolean {
    const p = this.bot.entity?.position;
    if (!p || this.bot.game?.dimension !== spot.dimension) return false;
    return Math.hypot(p.x - spot.x, p.y - spot.y, p.z - spot.z) <= PRESET_RADIUS;
  }

  private atPlan(plan: SavedClickPlanSummary): boolean {
    return this.atSpot(plan);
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
    if (this.attached || this.sessionEnded || this.suspended) return;
    this.attached = true;
    this.lastPhysicsTickAt = Date.now();
    this.bot.on('physicsTick', this.onPhysicsTick);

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
    if (this.sessionEnded) return;
    this.connectionEnded = true;
    this.stopHeartbeatWatch();
    this.watchSleep(false);
    this.bot.off('death', this.onLifeChanged);
    this.bot.off('respawn', this.onLifeChanged);
    if (isIntentionalDisconnectReason(reason)) {
      this.preserveReconnectOnDispose = false;
      this.clearReconnectPlan();
      this.clearRunningActions(false);
      this.activeWeapon = undefined;
      this.activeSlot = undefined;
      this.anchorSpot = null;
      this.anchorLook = null;
      this.reason = '游戏连接已主动断开，动作已停止';
      return;
    }
    const plan =
      this.transition?.before ??
      this.buildCurrentReconnectPlan() ??
      this.runningSnapshot ??
      this.pendingReconnect;
    // 尚未接管恢复档时断线，留给下一次连接读取。
    if (plan && this.reconnectStore) {
      // 仅在收到过有效 API reach 时用当前 reach 同步待恢复计划；否则保留存档原 reach，绝不以初始化默认值覆盖。
      if (plan === this.pendingReconnect && this.reachSyncedFromApi) {
        plan.reach = this.reach;
      }
      this.preserveReconnectOnDispose = true;
      this.reconnectStore.save(this.reconnectKey, plan);
      this.trace?.('[clicks] 游戏连接意外断开，已保留周期左右键状态以便重连后自动恢复');
    }
    this.clearPendingRecoveryState();
    this.clearRunningActions(false);
    this.activeWeapon = undefined;
    this.activeSlot = undefined;
    this.anchorSpot = null;
    this.anchorLook = null;
    this.reason = plan
      ? '游戏连接意外断开，重连后将校验位置并自动恢复周期操作'
      : '游戏连接已断开，动作已停止；重连后等待新指令';
  };

  private readonly onLifeChanged = (): void => {
    this.sleepSignal = undefined;
    if (
      this.sessionEnded ||
      (!this.isActive() && !this.pendingReconnect && !this.ownUse && !this.transition)
    )
      return;
    this.controlEpoch++;
    const saved = this.rememberStopped();
    this.transition = undefined;
    this.clearRunningActions(true);
    this.activeWeapon = undefined;
    this.activeSlot = undefined;
    this.anchorSpot = null;
    this.anchorLook = null;
    this.clearReconnectPlan();
    this.reason = saved
      ? '角色死亡或切换维度，已停止操作（回到原位 1.5 格内可续上）'
      : '角色死亡或切换维度，已停止操作';
  };

  private detachControlRecoveryWatch(): void {
    if (this.controlRecoveryTimer) {
      clearInterval(this.controlRecoveryTimer);
      this.controlRecoveryTimer = undefined;
    }
  }

  private ensureControlRecoveryWatch(): void {
    if (
      this.sessionEnded ||
      this.suspended ||
      this.pendingRecoveryKind !== 'control' ||
      !this.pendingReconnect
    )
      return;
    if (this.leaseProbeMs > 0 && !this.controlRecoveryTimer) {
      this.controlRecoveryTimer = setInterval(() => {
        void this.probeRecoveryLock();
      }, this.leaseProbeMs);
      this.controlRecoveryTimer.unref?.();
    }
  }

  /**
   * 周期性探测控制端租约：
   * - 若控制后端失联超过 7 秒触发 child.ts pause()，runAction 会立刻拒绝并报错；
   * - 此时停止动作并松开按键，保留周期计划等待完整心跳和 API 实时授权；
   * - 若因仓库扫描等长任务占用导致「Bot 动作正忙」，说明控制端仍在线，仅记录让路状态不停止动作。
   */
  private async probeControlLease(): Promise<void> {
    if (
      this.sessionEnded ||
      this.suspended ||
      this.checkHeartbeatGap() ||
      !this.isActive() ||
      this.tickInFlight ||
      this.aiming
    ) {
      return;
    }
    const epoch = this.controlEpoch;
    try {
      await this.runAction(async () => undefined);
      if (epoch === this.controlEpoch) this.pausedByBusy = false;
    } catch (err) {
      if (this.sessionEnded || epoch !== this.controlEpoch) return;
      if (isPluginSuspended(err)) return this.suspendForUpdate();
      if (isControlDisconnectedError(err)) {
        this.handleControlDisconnected();
      } else if (isBusyError(err)) {
        this.pausedByBusy = true;
      }
    }
  }

  private armLeaseWatchdog(receivedAt = Date.now()): void {
    clearTimeout(this.leaseTimer);
    this.leaseDeadline = receivedAt + CONTROL_LEASE_MS;
    const expire = () => {
      if (this.sessionEnded || this.suspended || this.leaseDeadline === undefined) return;
      if (!this.checkHeartbeatGap()) {
        this.leaseTimer = setTimeout(expire, Math.max(1, this.leaseDeadline - Date.now()));
        this.leaseTimer.unref?.();
      }
    };
    this.leaseTimer = setTimeout(expire, CONTROL_LEASE_MS);
    this.leaseTimer.unref?.();
  }

  private stopHeartbeatWatch(): void {
    clearTimeout(this.leaseTimer);
    this.leaseTimer = undefined;
    this.leaseDeadline = undefined;
    this.lastHeartbeatAt = undefined;
    this.recoveryChallenge = undefined;
  }

  private checkHeartbeatGap(now = Date.now()): boolean {
    if (
      this.leaseDeadline === undefined ||
      (now < this.leaseDeadline && now >= this.leaseDeadline - CONTROL_LEASE_MS)
    )
      return false;
    this.handleControlDisconnected();
    return true;
  }

  handleControlDisconnected(): void {
    if (this.sessionEnded) return;
    this.stopHeartbeatWatch();
    // 即使重复 pause，也必须释放等待期间单次使用的物品。
    this.releaseUse();
    if ((this.isActive() || this.pendingReconnect || this.transition) && this.pauseForSleep())
      return;
    if (this.awaitingFirstClick) {
      this.pauseAll();
      this.reason = '附身交还后首次点击前失联，请手动核对后续上';
      return;
    }
    this.controlEpoch++;
    const before = this.recoveryBefore;
    if (
      before &&
      this.pendingReconnect === before.plan &&
      (this.bot.entity?.yaw !== before.yaw ||
        this.bot.entity?.pitch !== before.pitch ||
        this.readValidQuickBarSlot() !== before.slot ||
        this.bot.heldItem !== before.held)
    ) {
      this.detach();
      this.pausePending('恢复途中控制后端失联，主手或朝向已发生变化，请核对后手动续上');
      return;
    }
    if (this.transition) {
      const saved = this.rememberStopped(undefined, this.transition.before);
      this.transition = undefined;
      this.clearActivePlan();
      this.reason =
        saved || this.stoppedPlan
          ? '控制后端失联，切换途中主手或朝向可能已改变，请核对后手动续上'
          : '控制后端失联，已中止切换';
      return;
    }
    if (
      this.pendingRecoveryKind === 'control' &&
      this.pendingReconnect &&
      !this.recoveryInFlight &&
      !this.probingRecovery
    ) {
      this.detach();
      return;
    }
    const plan = this.buildCurrentReconnectPlan() ?? this.pendingReconnect ?? this.runningSnapshot;
    this.clearRunningActions();
    this.activeWeapon = undefined;
    this.activeSlot = undefined;
    this.anchorSpot = null;
    this.anchorLook = null;
    if (plan) {
      // 在途确认仍持有旧对象，后续提交与 finally 都必须核对对象身份。
      this.enterControlRecoveryWait(structuredClone(plan));
      return;
    }
    // 首次 resume 尚未读档时不能清除未接管的记录。
    if (!this.stoppedPlan) this.reason = '控制后端失联，已停止动作，等待新指令';
  }

  /** 此方法只能记下含 clicks 的完整心跳，不得在这里申请动作锁或开始恢复。 */
  handleControlReconnected(): void {
    if (this.sessionEnded || this.suspended) return;
    const receivedAt = Date.now();
    this.checkHeartbeatGap(receivedAt);
    this.lastHeartbeatAt = receivedAt;
    this.armLeaseWatchdog(receivedAt);
  }

  private canChallenge(): boolean {
    this.checkHeartbeatGap();
    if (this.pendingReconnect && this.pauseForSleep()) return false;
    return (
      !this.sessionEnded &&
      !this.suspended &&
      this.lastHeartbeatAt !== undefined &&
      this.pendingRecoveryKind === 'control' &&
      Boolean(this.pendingReconnect) &&
      !this.recoveryInFlight &&
      !this.ownUse &&
      !this.transition &&
      !this.isActive()
    );
  }

  /** 仅内部 IPC 可取，一轮探测只签发一个短期令牌。不写入状态、存档或日志。 */
  getRecoveryToken(): string | null {
    if (!this.canChallenge()) return null;
    // 新探测使尚未返回的旧探测失效，计时从交给 API 时开始。
    const token =
      this.recoveryChallenge && this.recoveryChallenge.expiresAt === undefined
        ? this.recoveryChallenge.token
        : randomUUID();
    this.recoveryChallenge = { token, expiresAt: Date.now() + CHALLENGE_TTL_MS };
    return token;
  }

  /** 宿主已经通过 withPluginAction 持有该 Bot 的动作锁，禁止嵌套 runAction。 */
  async confirmRecovery(token: string, signal: AbortSignal, reach?: number): Promise<boolean> {
    if (!this.canChallenge()) return false;
    const plan = this.pendingReconnect;
    const challenge = this.recoveryChallenge;
    if (
      !plan ||
      !challenge?.expiresAt ||
      token !== challenge.token ||
      Date.now() >= challenge.expiresAt
    )
      return false;
    this.recoveryChallenge = undefined;
    this.recoveryInFlight = plan;
    try {
      if (reach !== undefined) {
        this.reachSyncedFromApi = true;
        this.setReach(reach);
      }
      const committed = await this.applyReconnectPlan(plan, signal, 'control', challenge.expiresAt);
      return committed === true && this.isActive() && !this.sessionEnded && !this.suspended;
    } catch (err) {
      if (this.ownsRecovery(plan)) this.recoveryError(err);
      return false;
    } finally {
      if (this.recoveryInFlight === plan) this.recoveryInFlight = undefined;
    }
  }

  // 心跳不计重试，唯一的定时探测只检查互斥锁，不得触发恢复或复用授权。
  private async probeRecoveryLock(): Promise<void> {
    const plan = this.pendingReconnect;
    if (!plan || !this.canChallenge() || this.probingRecovery || this.ownUse) return;
    this.probingRecovery = plan;
    try {
      await this.runAction(async () => undefined);
      // 空任务成功不代表实际装备已能执行，不能重置被装备错误消耗的恢复次数。
    } catch (err) {
      if (this.ownsRecovery(plan) && !this.recoveryInFlight) this.recoveryError(err);
    } finally {
      if (this.probingRecovery === plan) this.probingRecovery = undefined;
    }
  }

  private recoveryError(error: unknown): void {
    if (isPluginSuspended(error)) return this.suspendForUpdate();
    if (isControlDisconnectedError(error)) return this.handleControlDisconnected();
    if (this.checkHeartbeatGap()) return;
    if (isBusyError(error)) {
      const now = Date.now();
      if (this.lastBusyFailureAt !== undefined && now - this.lastBusyFailureAt < this.leaseProbeMs)
        return;
      this.lastBusyFailureAt = now;
      if (++this.controlRecoveryBusyRetries <= this.reconnectMaxRetries) return;
      return this.pausePending('Bot 正在执行其他任务，未自动续上，请稍后手动续上');
    }
    if (isAbortError(error)) {
      if (++this.recoveryAbortRetries <= this.reconnectMaxRetries) return;
      return this.pausePending('恢复动作多次中断，已停止自动尝试，请手动续上');
    }
    this.pausePending('未自动续上：' + String(error));
  }

  suspendForUpdate(): void {
    if (this.sessionEnded || this.suspended) return;
    this.suspended = true;
    this.handleControlDisconnected();
    this.detachControlRecoveryWatch();
    this.preserveReconnectOnDispose = true;
    this.reason = '插件已暂停，更新结束后需重新确认授权';
  }

  resumeAfterUpdate(): void {
    if (this.sessionEnded || !this.suspended) return;
    this.suspended = false;
    this.preserveReconnectOnDispose = false;
    this.reason = this.pendingReconnect ? '等待完整心跳和 API 实时授权' : '';
    this.ensureControlRecoveryWatch();
  }

  handlePlatformStop(): void {
    if (this.disposed) return;
    this.controlEpoch++;
    this.preserveReconnectOnDispose = false;
    this.clearActivePlan();
    this.dispose();
    this.reason = 'Bot 停止、插件停用或会话身份变更，已终止操作';
  }

  /** 供宿主生命周期在意外断线或托管更新/回滚切换前落盘并保留待恢复计划。 */
  preserveReconnectForRestart(): void {
    if (this.sessionEnded) return;
    const plan = this.pendingReconnect ?? this.runningSnapshot ?? this.buildCurrentReconnectPlan();
    if (plan) {
      this.runningSnapshot = plan;
      this.reconnectStore?.save(this.reconnectKey, plan);
    }
    this.preserveReconnectOnDispose = true;
  }

  /** 新控制器在线启用时丢弃未接管的档，已运行的旧控制器由 handlePlatformStop 终止。 */
  invalidateReconnectPlan(): void {
    if (this.sessionEnded) return;
    this.preserveReconnectOnDispose = false;
    this.clearReconnectPlan();
  }

  private pauseOnPresetDrift(): boolean {
    if (!this.isPresetGuarded || !this.anchorSpot || this.atSpot(this.anchorSpot)) {
      return false;
    }
    const spot = this.anchorSpot;
    this.rememberStopped();
    this.clearRunningActions(!this.connectionEnded);
    this.activeWeapon = undefined;
    this.activeSlot = undefined;
    this.anchorSpot = null;
    this.anchorLook = null;
    this.clearReconnectPlan();
    this.reason = `已偏离预设挂机点 ${spot.dimension} (${spot.x.toFixed(1)}, ${spot.y.toFixed(1)}, ${spot.z.toFixed(1)}) 超过 ${PRESET_RADIUS} 格，已自动暂停（回到原位可手动续上）`;
    this.trace?.(`[clicks] ${this.reason}`);
    return true;
  }

  private pauseOnItemChange(): boolean {
    if (!this.hasWeaponBoundAction) return false;
    if (
      this.activeWeapon &&
      matchesPresetWeapon(
        this.bot.heldItem as InventoryItemLike | null | undefined,
        this.activeWeapon,
      )
    )
      return false;
    this.pauseAll();
    this.reason = '主手物品与预设不匹配，已自动暂停，请检查物品后续上';
    this.trace?.(`[clicks] ${this.reason}`);
    return true;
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
    if (
      this.sessionEnded ||
      this.suspended ||
      this.checkHeartbeatGap() ||
      this.tickInFlight ||
      this.aiming ||
      this.transition
    )
      return;
    if (this.pauseForSleep()) return;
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
      this.activeWeapon = undefined;
      this.activeSlot = undefined;
      this.anchorSpot = null;
      this.anchorLook = null;
      this.clearReconnectPlan();
      this.reason = '旁观模式，已停止操作';
      return;
    }

    if (this.pauseOnPresetDrift()) {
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

    const epoch = this.controlEpoch;
    this.tickInFlight = true;
    try {
      await this.runAction(async (actionSignal) => {
        actionSignal.throwIfAborted();
        if (
          this.sessionEnded ||
          this.suspended ||
          this.checkHeartbeatGap() ||
          epoch !== this.controlEpoch
        )
          return;

        if (this.pauseForSleep()) return;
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

        if (this.pauseOnPresetDrift() || this.pauseOnItemChange()) {
          return;
        }

        let used = false;
        if (rightDue && right && this.actions.use === right) {
          const target = this.periodicTarget(right);
          if (!target || this.pauseForSleep() || this.actions.use !== right) return;
          used = this.performUse(target, right.offhand);
          if (
            this.sessionEnded ||
            this.suspended ||
            this.actions.use !== right ||
            epoch !== this.controlEpoch
          )
            return;
          if (used) this.finishFirstClick(right);
          if (right.mode === 'once') delete this.actions.use;
        }

        if (leftDue && left && this.actions.attack === left) {
          if (used || this.bot.currentWindow) {
            if (left.mode === 'once') {
              left.remaining = 0;
            } else if (
              !left.armorStand &&
              !left.monster &&
              used &&
              !this.bot.currentWindow &&
              right &&
              right.interval > 1
            ) {
              // 同 tick 右键优先跳过普通周期左键时顺延 1 tick，避免双侧同周期/倍数周期同时启动导致左键永久饿死。
              left.remaining = 1;
            }
          } else if (left.monster) {
            if (!this.actions.use) {
              if (!left.located) {
                await this.locateMonster(left, actionSignal);
              } else {
                const target = targetAtCrosshair(this.bot, this.reach, undefined, true);
                if (this.pauseForSleep() || this.actions.attack !== left) return;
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
            const target = this.periodicTarget(left);
            if (!target || this.pauseForSleep() || this.actions.attack !== left) return;
            if (target.kind === 'entity') {
              this.bot.attack(target.entity);
            } else {
              // 普通左键仅攻击实体，绝不发挖掘包。
              this.bot.swingArm('right');
            }
            if (
              this.sessionEnded ||
              this.suspended ||
              this.actions.attack !== left ||
              epoch !== this.controlEpoch
            )
              return;
            this.finishFirstClick(left);
            if (left.mode === 'once') delete this.actions.attack;
          }
        }

        if (this.sessionEnded || epoch !== this.controlEpoch) return;
        if (this.isActive()) {
          this.syncRunningSnapshot(false);
        } else if (!this.ownUse) {
          this.detach();
        }
      });
    } catch (err) {
      if (this.sessionEnded || epoch !== this.controlEpoch || this.checkHeartbeatGap()) return;
      if (isPluginSuspended(err)) return this.suspendForUpdate();
      if (isControlDisconnectedError(err)) {
        this.handleControlDisconnected();
      } else if (isAbortError(err)) {
        this.pauseAll();
        this.reason = '动作已被中断，请核对状态后手动续上';
      } else if (isBusyError(err)) {
        // 仓库扫描 / 寻路 / 背包操作占用动作锁期间礼貌让路，不打断也不抢操作；但若本插件刚对空按下右键则需立即松手。
        this.pausedByBusy = true;
        if (this.ownUse) {
          this.releaseUse();
          if (!this.isActive()) this.detach();
        }
      } else {
        this.clearRunningActions(true);
        this.activeWeapon = undefined;
        this.activeSlot = undefined;
        this.anchorSpot = null;
        this.anchorLook = null;
        this.clearReconnectPlan();
        this.reason = `交互异常，已停止：${err instanceof Error ? err.message : String(err)}`;
        this.trace?.(`[clicks] ${this.reason}`);
      }
    } finally {
      this.tickInFlight = false;
    }
  }

  private canAutoInteract(action: InternalAction, actionSignal: AbortSignal): boolean {
    if (
      this.sessionEnded ||
      this.suspended ||
      this.checkHeartbeatGap() ||
      this.actions.attack !== action ||
      this.pauseForSleep() ||
      actionSignal.aborted
    )
      return false;
    if (this.pauseOnPresetDrift() || this.pauseOnItemChange()) return false;
    return (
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

      for (const entity of candidates) {
        const aim = entity.position.offset(0, entity.height / 2, 0);
        await this.bot.lookAt(aim as never, true);
        if (!this.canAutoInteract(action, actionSignal)) return;
        if (this.bot.entities[entity.id] === entity && this.armorStandInReach(entity)) {
          this.bot.attack(entity);
          if (
            action.noteTriggered &&
            !this.sessionEnded &&
            !this.suspended &&
            this.actions.attack === action &&
            !actionSignal.aborted
          ) {
            action.noteTriggered = false;
            this.syncRunningSnapshot(true);
          }
        }
        return;
      }

      if (!action.noteTriggered) {
        await this.useNearestNoteBlock(action, actionSignal);
      }
    } catch (err) {
      if (!this.sessionEnded && this.actions.attack === action && !actionSignal.aborted) {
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
      const entity =
        action.monster === true
          ? Object.values(this.bot.entities ?? {})
              .map((e) => e as ClickEntity)
              .filter((candidate) => this.isMonster(candidate) && this.entityInReach(candidate))
              .sort(
                (a, b) =>
                  a.position.distanceTo(this.bot.entity.position as never) -
                  b.position.distanceTo(this.bot.entity.position as never),
              )[0]
          : action.monster;
      if (!entity) {
        this.pauseAll();
        this.reason = '尚未完成怪物定位，附近没有有效目标，请核对后手动续上';
        return;
      }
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
        if (this.actions.attack !== action) return;
        this.stop('attack', false);
        this.reason = '怪物定位被打断，请重新开启';
        return;
      }

      if (
        this.bot.entities[entity.id] !== entity ||
        !this.isMonster(entity) ||
        !this.entityInReach(entity)
      ) {
        this.stop('attack', false);
        this.reason = '转头期间定位目标已消失或超出距离，请重新开启怪物模式';
        return;
      }
      action.located = true;
      action.remaining = action.interval;
      this.syncRunningSnapshot(true);
    } catch (err) {
      if (!this.sessionEnded && this.actions.attack === action && !actionSignal.aborted) {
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
      if (
        Object.values(this.bot.entities ?? {}).some((e) => this.armorStandInReach(e as ClickEntity))
      ) {
        return;
      }
      const hit = targetAtCrosshair(this.bot, this.reach);
      if (
        hit.kind === 'block' &&
        hit.position.equals(candidate.position) &&
        this.bot.blockAt(candidate.position as never)?.name === 'note_block'
      ) {
        // 写包可能同步触发 end。断开时按可能已敲过处理，避免丢档或下次重敲。
        action.sendingNote = true;
        let used: boolean;
        try {
          used = this.performUse(hit, false);
        } finally {
          delete action.sendingNote;
        }
        if (
          used &&
          !this.sessionEnded &&
          !this.suspended &&
          this.actions.attack === action &&
          !actionSignal.aborted
        ) {
          action.noteTriggered = true;
          this.syncRunningSnapshot(true);
          this.trace?.(
            `[clicks] 3 格内无盔甲架，已主手右键音符盒 (${candidate.position.x}, ${candidate.position.y}, ${candidate.position.z})`,
          );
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
    return target.blockName || this.bot.blockAt?.(target.position as never)?.name || 'block';
  }

  private performUse(target: ClickTarget, offhand: boolean): boolean {
    const epoch = this.controlEpoch;
    const current = () =>
      !this.sessionEnded && !this.suspended && epoch === this.controlEpoch && !this.pauseForSleep();
    if (!current()) return false;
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
        if (!current()) return true;
        client.write('use_entity', {
          target: target.entity.id,
          mouse: 0,
          hand,
          sneaking,
        });
      }
      if (current()) this.bot.swingArm(offhand ? 'left' : 'right');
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
      if (current()) this.bot.swingArm(offhand ? 'left' : 'right');
      return true;
    }

    const item = offhand ? this.bot.inventory?.slots?.[45] : this.bot.heldItem;
    if (!item) return false;
    this.bot.activateItem(offhand);
    if (!this.sessionEnded) {
      this.ownUse = true;
      if (!current()) this.releaseUse();
    }
    return true;
  }
}
