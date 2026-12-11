import { z } from 'zod';
import {
  CLICK_HELP,
  DEFAULT_ARMOR_STAND_INTERVAL,
  DEFAULT_CLICK_INTERVAL,
  DEFAULT_CLICK_REACH,
  MAX_CLICK_INTERVAL,
  MIN_CLICK_INTERVAL,
  type ClickActionRequest,
} from './shared.js';

export * from './shared.js';

export const clickIntervalSchema = z
  .number()
  .int('间隔必须为整数 tick')
  .min(MIN_CLICK_INTERVAL, `间隔必须为 ${MIN_CLICK_INTERVAL}–${MAX_CLICK_INTERVAL} tick`)
  .max(MAX_CLICK_INTERVAL, `间隔必须为 ${MIN_CLICK_INTERVAL}–${MAX_CLICK_INTERVAL} tick`);

export const clicksPlatformConfigSchema = z.object({
  reach: z.number().min(1, '交互距离至少 1 格').max(6, '交互距离最多 6 格').default(DEFAULT_CLICK_REACH),
  defaultInterval: clickIntervalSchema.default(DEFAULT_CLICK_INTERVAL),
});

export const clickActionRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status') }),
  z.object({ action: z.literal('attack_once') }),
  z.object({ action: z.literal('attack_interval'), interval: clickIntervalSchema }),
  z.object({
    action: z.literal('attack_armorstand'),
    interval: clickIntervalSchema.default(DEFAULT_ARMOR_STAND_INTERVAL),
  }),
  z.object({ action: z.literal('attack_monster') }),
  z.object({ action: z.literal('attack_stop'), remember: z.boolean().default(true) }),
  z.object({ action: z.literal('use_once'), offhand: z.boolean().default(false) }),
  z.object({
    action: z.literal('use_interval'),
    interval: clickIntervalSchema,
    offhand: z.boolean().default(false),
  }),
  z.object({ action: z.literal('use_stop'), remember: z.boolean().default(true) }),
  z.object({ action: z.literal('pause') }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('cancel') }),
]);

export const runnerClickInputSchema = z.intersection(
  clickActionRequestSchema,
  z.object({
    reach: z.number().min(1).max(6).optional(),
  }),
);

export type RunnerClickInput = z.infer<typeof runnerClickInputSchema>;

export type ParsedCommandResult =
  | { ok: true; request: ClickActionRequest }
  | { ok: false; message: string };

/** 解析经典小狄版文本指令（如 "attack armorstand 20"、"use interval 20 offhand"、"click stop"）。 */
export function parseClickCommandParts(command: string, args: readonly string[]): ParsedCommandResult {
  const cmd = command.trim().toLowerCase();
  const normalizedArgs = args.map((part) => part.trim()).filter(Boolean);

  if (cmd === 'click') {
    if (normalizedArgs.length === 1) {
      const sub = normalizedArgs[0].toLowerCase();
      if (sub === 'status') return { ok: true, request: { action: 'status' } };
      if (sub === 'stop') return { ok: true, request: { action: 'pause' } };
      if (sub === 'resume') return { ok: true, request: { action: 'resume' } };
      if (sub === 'cancel') return { ok: true, request: { action: 'cancel' } };
    }
    return { ok: false, message: CLICK_HELP };
  }

  if (cmd !== 'attack' && cmd !== 'use') {
    return { ok: false, message: CLICK_HELP };
  }

  if (normalizedArgs[0]?.toLowerCase() === 'continuous') {
    return { ok: false, message: '持续左键和右键已移除，请使用单次或周期模式。' };
  }

  const parts = normalizedArgs.map((p) => p.toLowerCase());
  const offhand = parts.at(-1) === 'offhand';
  if (offhand) parts.pop();

  if (cmd === 'attack' && offhand) {
    return { ok: false, message: '左键只支持主手，不支持 offhand。' };
  }

  const [mode, value] = parts;
  const interval = value !== undefined && /^\d+$/.test(value) ? Number(value) : NaN;
  const validInterval =
    parts.length === 2 &&
    Number.isInteger(interval) &&
    interval >= MIN_CLICK_INTERVAL &&
    interval <= MAX_CLICK_INTERVAL;

  if (cmd === 'attack') {
    if (mode === 'monster' && parts.length === 1) {
      return { ok: true, request: { action: 'attack_monster' } };
    }
    if (mode === 'armorstand' && (parts.length === 1 || validInterval)) {
      return {
        ok: true,
        request: {
          action: 'attack_armorstand',
          interval: value === undefined ? DEFAULT_ARMOR_STAND_INTERVAL : interval,
        },
      };
    }
    if (mode === 'stop' && parts.length === 1) {
      return { ok: true, request: { action: 'attack_stop', remember: true } };
    }
    if (mode === 'once' && parts.length === 1) {
      return { ok: true, request: { action: 'attack_once' } };
    }
    if (mode === 'interval' && validInterval) {
      return { ok: true, request: { action: 'attack_interval', interval } };
    }
    return { ok: false, message: CLICK_HELP };
  }

  if (mode === 'stop' && parts.length === 1 && !offhand) {
    return { ok: true, request: { action: 'use_stop', remember: true } };
  }
  if (mode === 'once' && parts.length === 1) {
    return { ok: true, request: { action: 'use_once', offhand } };
  }
  if (mode === 'interval' && validInterval) {
    return { ok: true, request: { action: 'use_interval', interval, offhand } };
  }
  return { ok: false, message: CLICK_HELP };
}

export function parseClickTextCommand(text: string): ParsedCommandResult {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { ok: false, message: CLICK_HELP };
  const [command, ...args] = tokens;
  return parseClickCommandParts(command, args);
}
