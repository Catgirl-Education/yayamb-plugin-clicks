import { z } from 'zod';
import {
  DEFAULT_ARMOR_STAND_INTERVAL,
  DEFAULT_CLICK_INTERVAL,
  DEFAULT_CLICK_REACH,
  DEFAULT_MONSTER_INTERVAL,
  MAX_CLICK_INTERVAL,
  MIN_CLICK_INTERVAL,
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
  z.object({
    action: z.literal('attack_monster'),
    interval: clickIntervalSchema.default(DEFAULT_MONSTER_INTERVAL),
  }),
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
