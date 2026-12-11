import type { Bot } from 'mineflayer';
import {
  DEFAULT_ARMOR_STAND_INTERVAL,
  DEFAULT_CLICK_REACH,
  DEFAULT_MONSTER_INTERVAL,
  MAX_CLICK_INTERVAL,
  MIN_CLICK_INTERVAL,
  formatActionLabel,
  type ActiveClickSummary,
  type ClickActionRequest,
  type ClickActionResult,
  type ClickButton,
  type ClickMode,
  type ClickStatusSnapshot,
  type SavedClickPlanSummary,
} from './model.js';
import { getEyePosition, targetAtCrosshair, type ClickEntity, type ClickTarget } from './target.js';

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

function isBusyError(error: unknown): boolean {
  return error instanceof Error && BUSY_ERROR_RE.test(error.message);
}

function isControlDisconnectedError(error: unknown): boolean {
  return error instanceof Error && DISCONNECTED_CONTROL_RE.test(error.message);
}

function getBotClient(bot: Bot): BotClientLike | undefined {
  return (bot as Bot & { _client?: BotClientLike })._client;
}

export type ClickControllerOptions = {
  bot: Bot;
  signal: AbortSignal;
  runAction: RunAction;
  trace?: (message: string) => void;
  reach?: number;
  leaseProbeMs?: number;
  fallbackTickMs?: number;
};

/**
 * 绑定到单次游戏连接的左右键点击引擎：
 * - 完整移植小狄版 4 种左键（单次/周期/盔甲架联动音符盒/怪物定向）+ 2 种右键（单次/周期，含副手）；
 * - 普通周期左键与周期右键可同时开启，同 tick 冲突右键优先；盔甲架/怪物模式在独立右键开启期间暂停；
 * - 每次发包与转头通过 YAYAMB 的 runAction 协调，仓库扫描/背包/寻路期间自动让路不抢操作；
 * - 控制后端失联触发 pause 时立即停动作，重连后不自动续点，等待新指令。
 */
export class ClickController {
  private readonly bot: Bot;
  private readonly signal: AbortSignal;
  private readonly runAction: RunAction;
  private readonly trace?: (message: string) => void;
  private readonly leaseProbeMs: number;
  private readonly fallbackTickMs: number;

  private reach: number;
  private actions: Partial<Record<ClickButton, InternalAction>> = {};
  private stoppedPlan: SavedClickPlanSummary | null = null;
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
    this.reach = options.reach ?? DEFAULT_CLICK_REACH;
    this.leaseProbeMs = options.leaseProbeMs ?? LEASE_PROBE_MS;
    this.fallbackTickMs = options.fallbackTickMs ?? FALLBACK_TICK_MS;

    this.signal.addEventListener('abort', this.onAbort, { once: true });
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
  async handle(request: ClickActionRequest, reach?: number): Promise<ClickActionResult> {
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
    if (button === 'attack') this.aiming = false;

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
    this.reason = '';
    this.pausedByBusy = false;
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
    if (button === 'attack') this.aiming = false;
    if (button === 'use') this.releaseUse();
    delete this.actions[button];
    if (!this.isActive() && !this.ownUse) this.detach();
    const side = button === 'attack' ? '左键' : '右键';
    const message = `已停止${side}${saved ? '（已保留记录，可续上操作）' : ''}`;
    this.trace?.(`[clicks] ${message}`);
    return { ok: true, message, status: this.status() };
  }

  pauseAll(): ClickActionResult {
    const saved = this.rememberStopped();
    this.clearRunningActions();
    const message = saved ? '已暂停操作（已保留周期动作，可续上操作）' : '已停止当前操作';
    this.trace?.(`[clicks] ${message}`);
    return { ok: true, message, status: this.status() };
  }

  cancelAll(): ClickActionResult {
    this.clearRunningActions();
    this.stoppedPlan = null;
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
      this.releaseUse();
      await this.bot.look(plan.yaw, plan.pitch, true);
      if (this.disposed || this.signal.aborted) {
        return { ok: false, message: '恢复朝向期间连接已断开', status: this.status() };
      }
      if (!this.atPlan(plan)) {
        return { ok: false, message: '恢复朝向后位置已偏离暂停点，已取消续上', status: this.status() };
      }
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
      this.reason = '';
      this.pausedByBusy = false;
      this.ensureAttached();
      this.trace?.('[clicks] 已续上上次暂停的周期操作');
      return { ok: true, message: '已续上上次暂停的周期操作', status: this.status() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.reason = `续上操作失败：${msg}`;
      return { ok: false, message: this.reason, status: this.status() };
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

  /** 手动驱动一次 tick（主要用于单元测试，正常运行时由 physicsTick / 兜底定时器自动调用）。 */
  async stepTickForTest(): Promise<void> {
    await this.runTick();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.signal.removeEventListener('abort', this.onAbort);
    this.clearRunningActions(false);
    this.stoppedPlan = null;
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
    this.bot.on('end', this.onConnectionEnded);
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
    this.bot.off('end', this.onConnectionEnded);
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

  private readonly onConnectionEnded = (): void => {
    this.clearRunningActions(false);
    this.reason = '游戏连接已断开，动作已停止；重连后等待新指令';
  };

  private readonly onLifeChanged = (): void => {
    const saved = this.rememberStopped();
    this.clearRunningActions(false);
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
    this.clearRunningActions(true);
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

        if (!this.isActive() && !this.ownUse) this.detach();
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
