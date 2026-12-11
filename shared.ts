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

export type ClickPresetData = {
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

export type SavedClickPlanSummary = {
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
  dimension: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  weapon?: PresetWeapon;
};

export type ClickStatusSnapshot = {
  active: boolean;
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
