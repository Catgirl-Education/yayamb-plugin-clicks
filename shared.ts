export type ClickButton = 'attack' | 'use';
export type ClickMode = 'once' | 'interval';
export type AttackTarget = 'armorstand' | 'monster';

export const MIN_CLICK_INTERVAL = 1;
export const MAX_CLICK_INTERVAL = 1200;
export const DEFAULT_CLICK_REACH = 3;
export const DEFAULT_CLICK_INTERVAL = 20;
export const DEFAULT_ARMOR_STAND_INTERVAL = 20;
export const DEFAULT_MONSTER_INTERVAL = 10;
export const MONSTER_INTERVAL = DEFAULT_MONSTER_INTERVAL;
export const PRESET_RADIUS = 1.5;

export type ClicksPlatformConfig = {
  reach: number;
  defaultInterval: number;
};

export type PresetWeapon = {
  name: string;
  displayName?: string;
  fingerprint: string;
};

export type PresetRepeatedClicks = {
  attack?: {
    mode: 'interval';
    interval: number;
    target?: AttackTarget;
  };
  use?: {
    mode: 'interval';
    interval: number;
    offhand: boolean;
  };
};

/** 旧预设与手动操作可不含视线校验信息。 */
export type PresetView = {
  eyeHeight?: number;
  targetBlock?: { x: number; y: number; z: number };
};

export type ClickPresetData = PresetView & {
  dimension: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  slot: number;
  clicks: PresetRepeatedClicks;
  weapon?: PresetWeapon;
};

export type ClickPresetRecord = ClickPresetData & {
  name: string;
  createdAt: string;
  updatedAt: string;
};

export type ClickActionRequest =
  | { action: 'status' }
  | { action: 'attack_once' }
  | { action: 'attack_interval'; interval: number }
  | { action: 'attack_armorstand'; interval?: number }
  | { action: 'attack_monster'; interval?: number }
  | { action: 'attack_stop'; remember?: boolean }
  | { action: 'use_once'; offhand?: boolean }
  | { action: 'use_interval'; interval: number; offhand?: boolean }
  | { action: 'use_stop'; remember?: boolean }
  | { action: 'pause' }
  | { action: 'resume' }
  | { action: 'cancel' };

export type ClicksControlCommand =
  | { action: 'status' }
  | { action: 'attack_stop'; remember?: boolean }
  | { action: 'use_stop'; remember?: boolean }
  | { action: 'pause' }
  | { action: 'cancel' };

export type RunnerClickCommand =
  | ClickActionRequest
  | { action: 'preset_capture' }
  | { action: 'preset_read_weapon' }
  | { action: 'preset_apply'; name?: string; preset: ClickPresetData };

export type ActiveClickSummary = {
  mode: ClickMode;
  interval: number;
  offhand: boolean;
  target?: AttackTarget;
  located?: boolean;
  noteTriggered?: boolean;
};

// 旧恢复档只有顶层的 presetGuarded 和 weapon，新档按侧记录来源。
export type SavedRepeatedClicks = {
  [K in ClickButton]?: NonNullable<PresetRepeatedClicks[K]> & {
    fromPreset?: boolean;
    usesWeapon?: boolean;
  } & (K extends 'attack' ? { noteTriggered?: boolean; located?: boolean } : unknown);
};

export type SavedClickPlanSummary = SavedRepeatedClicks &
  PresetView & {
    dimension: string;
    x: number;
    y: number;
    z: number;
    yaw: number;
    pitch: number;
    slot?: number;
    weapon?: PresetWeapon;
    presetGuarded?: boolean;
  };

export type ClickStatusSnapshot = {
  active: boolean;
  recovering: boolean;
  recoveringSides?: ClickButton[];
  liteMode: boolean;
  attack: ActiveClickSummary | null;
  use: ActiveClickSummary | null;
  paused: boolean;
  pausedByWindow: boolean;
  pausedByBusy: boolean;
  attackPausedByUse: boolean;
  aiming: boolean;
  reach: number;
  hasStoppedPlan: boolean;
  stoppedPlan: SavedClickPlanSummary | null;
  reason: string;
  summary: string;
  compactSummary: string;
  updatedAt: string;
};

export type ClickActionResult = {
  ok: boolean;
  message: string;
  status: ClickStatusSnapshot;
  capture?: ClickPresetData;
  weapon?: PresetWeapon;
};

export type ClickPresetMutationResult = {
  ok: boolean;
  message: string;
  preset?: ClickPresetRecord;
  status?: ClickStatusSnapshot;
};

export type ClickStatusApiResponse = {
  online: boolean;
  busy: boolean;
  status: ClickStatusSnapshot | null;
  config: ClicksPlatformConfig;
  message?: string;
};

export function normalizePlatformConfig(raw: unknown): ClicksPlatformConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawReach = typeof obj.reach === 'number' ? obj.reach : Number(obj.reach);
  const rawInterval =
    typeof obj.defaultInterval === 'number' ? obj.defaultInterval : Number(obj.defaultInterval);
  const reach =
    Number.isFinite(rawReach) && rawReach >= 1 && rawReach <= 6 ? rawReach : DEFAULT_CLICK_REACH;
  const defaultInterval =
    Number.isInteger(rawInterval) &&
    rawInterval >= MIN_CLICK_INTERVAL &&
    rawInterval <= MAX_CLICK_INTERVAL
      ? rawInterval
      : DEFAULT_CLICK_INTERVAL;
  return { reach, defaultInterval };
}

export function formatActionLabel(action: ActiveClickSummary | null, compact = false): string {
  if (!action) return '停止';
  if (compact) {
    const prefix =
      action.target === 'armorstand'
        ? '盔甲架'
        : action.target === 'monster'
          ? action.located
            ? '怪物定向'
            : '怪物定位中'
          : '';
    const period = action.mode === 'interval' ? `${action.interval}tick` : '单次';
    return `${prefix}${period}${action.offhand ? '·副手' : ''}`;
  }
  const prefix =
    action.target === 'armorstand'
      ? '盔甲架模式 '
      : action.target === 'monster'
        ? action.located
          ? '怪物模式 '
          : '怪物定位中 '
        : '';
  const modeText = action.mode === 'interval' ? `周期 ${action.interval} tick` : '单次';
  return `${prefix}${modeText}${action.offhand ? '（副手）' : ''}`;
}

export function formatPresetClicksSummary(clicks: PresetRepeatedClicks): string[] {
  const parts: string[] = [];
  if (clicks.attack) {
    const prefix =
      clicks.attack.target === 'armorstand'
        ? '盔甲架 '
        : clicks.attack.target === 'monster'
          ? '怪物 '
          : '周期 ';
    parts.push(`左：${prefix}${clicks.attack.interval} tick`);
  }
  if (clicks.use) {
    parts.push(`右：${clicks.use.interval} tick${clicks.use.offhand ? ' · 副手' : ''}`);
  }
  return parts;
}

export type StatusReadToken = {
  controller: AbortController;
  silent: boolean;
  mutationSeq: number;
  readSeq: number;
};

/**
 * 前端状态轮询与写操作并发协调器：
 * - 写操作在途时跳过静默轮询，且写操作立即中止在途读请求并独占推进 mutationSeq；
 * - 慢静默轮询（超过 3s）尚未返回时不发起重复轮询、不中止在途轮询；
 * - 读响应仅在未被中止、无在途写操作、且 mutationSeq 与 readSeq 均未变化时才允许写入界面；
 * - 写响应仅校验 mutationSeq，不会被静默轮询覆盖或作废。
 */
export function createStatusSyncCoordinator() {
  let mutationSeq = 0;
  let inFlightMutations = 0;
  let readSeq = 0;
  let pollController: AbortController | null = null;
  let manualReadController: AbortController | null = null;

  return {
    reset() {
      mutationSeq += 1;
      readSeq += 1;
      inFlightMutations = 0;
      pollController?.abort();
      pollController = null;
      manualReadController?.abort();
      manualReadController = null;
    },
    beginRead(silent: boolean, parentSignal?: AbortSignal): StatusReadToken | null {
      if (parentSignal?.aborted) return null;
      if (silent) {
        if (inFlightMutations > 0 || pollController) return null;
      } else {
        pollController?.abort();
        pollController = null;
        manualReadController?.abort();
        manualReadController = null;
      }
      const controller = new AbortController();
      if (silent) pollController = controller;
      else manualReadController = controller;
      return {
        controller,
        silent,
        mutationSeq,
        readSeq: ++readSeq,
      };
    },
    canApplyRead(token: StatusReadToken): boolean {
      return (
        !token.controller.signal.aborted &&
        token.mutationSeq === mutationSeq &&
        inFlightMutations === 0 &&
        token.readSeq === readSeq
      );
    },
    canReportReadError(token: StatusReadToken): boolean {
      return (
        !token.controller.signal.aborted &&
        token.mutationSeq === mutationSeq &&
        token.readSeq === readSeq
      );
    },
    endRead(token: StatusReadToken) {
      if (token.silent && pollController === token.controller) {
        pollController = null;
      }
      if (!token.silent && manualReadController === token.controller) {
        manualReadController = null;
      }
    },
    shouldClearManualLoading(token: StatusReadToken): boolean {
      return !token.silent && manualReadController === null;
    },
    beginMutation(): number {
      inFlightMutations += 1;
      pollController?.abort();
      pollController = null;
      manualReadController?.abort();
      manualReadController = null;
      return ++mutationSeq;
    },
    canApplyMutation(seq: number): boolean {
      return seq === mutationSeq;
    },
    endMutation() {
      inFlightMutations = Math.max(0, inFlightMutations - 1);
    },
  };
}
