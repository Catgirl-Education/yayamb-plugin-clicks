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

export const presetNameSchema = z
  .string()
  .trim()
  .transform((s) => s.normalize('NFC'))
  .refine(
    (s) => /^[\p{L}\p{N}_-]{1,24}$/u.test(s),
    '预设名称限 1–24 个字母、数字、汉字、下划线或连字符',
  );

export const presetWeaponSchema = z.object({
  name: z.string().regex(/^[a-z0-9_]+_sword$/, '预设武器必须为剑类物品'),
  displayName: z.string().max(64).optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/, '无效的武器指纹'),
});

export const presetRepeatedClicksSchema = z
  .object({
    attack: z
      .object({
        mode: z.literal('interval'),
        interval: clickIntervalSchema,
        target: z.enum(['armorstand', 'monster']).optional(),
      })
      .optional(),
    use: z
      .object({
        mode: z.literal('interval'),
        interval: clickIntervalSchema,
        offhand: z.boolean(),
      })
      .optional(),
  })
  .refine((v) => Boolean(v.attack || v.use), '预设至少需要包含一种周期左右键动作');

export const presetViewShape = {
  eyeHeight: z.number().finite().positive().optional(),
  targetBlock: z
    .object({ x: z.number().int(), y: z.number().int(), z: z.number().int() })
    .optional(),
};

export const clickPresetDataSchema = z.object({
  ...presetViewShape,
  dimension: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite(),
  yaw: z.number().finite(),
  pitch: z.number().finite(),
  slot: z.number().int().min(0).max(8),
  clicks: presetRepeatedClicksSchema,
  weapon: presetWeaponSchema.optional(),
});

export const clicksPlatformConfigSchema = z.object({
  reach: z
    .number()
    .min(1, '交互距离至少 1 格')
    .max(6, '交互距离最多 6 格')
    .default(DEFAULT_CLICK_REACH),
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

// 仅供插件 API 与 Runner 之间使用，严禁并入公开 action 或 status。
export const recoveryCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('recovery_probe'), botId: z.string().uuid() }),
  z.strictObject({
    action: z.literal('recovery_confirm'),
    botId: z.string().uuid(),
    recoveryToken: z.string().uuid(),
    reach: z.number().min(1).max(6),
  }),
]);
export type RecoveryCommand = z.infer<typeof recoveryCommandSchema>;

export const recoveryChallengeSchema = z.strictObject({
  botId: z.string().uuid(),
  recoveryToken: z.string().uuid().nullable(),
});

export const runnerClickCommandSchema = z.discriminatedUnion('action', [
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
  z.object({ action: z.literal('preset_capture') }),
  z.object({ action: z.literal('preset_read_weapon') }),
  z.object({
    action: z.literal('preset_apply'),
    name: z.string().max(32).optional(),
    preset: clickPresetDataSchema,
  }),
]);

export const clicksControlCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status') }),
  z.object({ action: z.literal('attack_stop'), remember: z.boolean().default(true) }),
  z.object({ action: z.literal('use_stop'), remember: z.boolean().default(true) }),
  z.object({ action: z.literal('pause') }),
  z.object({ action: z.literal('cancel') }),
]);

export const clicksControlInputSchema = z.intersection(
  clicksControlCommandSchema,
  z.object({
    reach: z.number().min(1).max(6).optional(),
  }),
);

export type ClicksControlInput = z.infer<typeof clicksControlInputSchema>;

export const runnerClickInputSchema = z.intersection(
  runnerClickCommandSchema,
  z.object({
    reach: z.number().min(1).max(6).optional(),
  }),
);

export type RunnerClickInput = z.infer<typeof runnerClickInputSchema>;
