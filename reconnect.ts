import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { presetRepeatedClicksSchema, presetWeaponSchema } from './model.js';
import type { SavedRepeatedClicks, PresetWeapon } from './shared.js';

export type ReconnectRecoveryPlan = {
  clicks: SavedRepeatedClicks;
  dimension: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  slot?: number;
  reach?: number;
  weapon?: PresetWeapon;
  presetGuarded?: boolean;
  launchId?: string;
  pluginEpoch?: number;
  requiresControlApproval?: boolean;
  /** 首包校验回调只存在于交还它的进程，失去回调不得自动续点。 */
  requiresManualReview?: boolean;
  savedAt: string;
};

export type ReconnectStore = {
  load(key: string): ReconnectRecoveryPlan | null;
  save(key: string, plan: ReconnectRecoveryPlan): void;
  clear(key: string): void;
  /** 只有本进程实际写入过的快照可作为无 launchId 时的重连交接证据。 */
  hasLocalSnapshot?(key: string): boolean;
  pruneOtherLaunches?(botId: string, keepLaunchId?: string): void;
};

const origin = { fromPreset: z.boolean().optional(), usesWeapon: z.boolean().optional() };
const savedClicksSchema = z
  .object({
    attack: presetRepeatedClicksSchema.shape.attack
      .unwrap()
      .extend({
        ...origin,
        noteTriggered: z.boolean().optional(),
        located: z.boolean().optional(),
      })
      .optional(),
    use: presetRepeatedClicksSchema.shape.use.unwrap().extend(origin).optional(),
  })
  .refine((clicks) => Boolean(clicks.attack || clicks.use));

const reconnectRecoveryPlanSchema = z
  .object({
    clicks: savedClicksSchema,
    dimension: z.string().min(1),
    x: z.number().finite(),
    y: z.number().finite(),
    z: z.number().finite(),
    yaw: z.number().finite(),
    pitch: z.number().finite(),
    slot: z.number().int().min(0).max(8).optional(),
    reach: z.number().min(1).max(6).optional(),
    weapon: presetWeaponSchema.optional(),
    presetGuarded: z.boolean().optional(),
    launchId: z.string().min(1).optional(),
    pluginEpoch: z.number().int().min(1).optional(),
    requiresControlApproval: z.boolean().optional(),
    requiresManualReview: z.boolean().optional(),
    savedAt: z.string().min(1),
  })
  .refine(
    (plan) =>
      Boolean(plan.weapon) || !(plan.clicks.attack?.usesWeapon || plan.clicks.use?.usesWeapon),
  );

function sanitizeKey(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned.slice(0, 96) || 'default';
}

/** 按 botId + launchId 隔离磁盘与缓存键，避免旧进程/旧共享池清理时误删新会话记录。 */
export function reconnectStorageKey(botId: string, launchId?: string): string {
  const safeBot = sanitizeKey(botId);
  if (!launchId || !launchId.trim()) return safeBot;
  return `${safeBot}__${sanitizeKey(launchId)}`;
}

export function createMemoryReconnectStore(): ReconnectStore {
  const map = new Map<string, ReconnectRecoveryPlan>();
  return {
    hasLocalSnapshot: (key) => map.has(sanitizeKey(key)),
    load(key) {
      const plan = map.get(sanitizeKey(key));
      return plan ? structuredClone(plan) : null;
    },
    save(key, plan) {
      map.set(sanitizeKey(key), structuredClone(plan));
    },
    clear(key) {
      map.delete(sanitizeKey(key));
    },
    pruneOtherLaunches(botId, keepLaunchId) {
      const safeBot = sanitizeKey(botId);
      const keepKey = keepLaunchId ? reconnectStorageKey(botId, keepLaunchId) : undefined;
      for (const k of [...map.keys()]) {
        if ((k === safeBot || k.startsWith(`${safeBot}__`)) && k !== keepKey) {
          map.delete(k);
        }
      }
    },
  };
}

export function createFileReconnectStore(dir: string): ReconnectStore {
  const memory = new Map<string, ReconnectRecoveryPlan>();

  const fileFor = (key: string) => resolve(dir, `${sanitizeKey(key)}.json`);

  return {
    hasLocalSnapshot: (key) => memory.has(sanitizeKey(key)),
    load(key) {
      const safe = sanitizeKey(key);
      const path = fileFor(safe);
      if (!existsSync(path)) {
        memory.delete(safe);
        return null;
      }
      const cached = memory.get(safe);
      if (cached) return structuredClone(cached);
      try {
        const parsed = reconnectRecoveryPlanSchema.safeParse(
          JSON.parse(readFileSync(path, 'utf8')),
        );
        if (!parsed.success) {
          rmSync(path, { force: true });
          return null;
        }
        // 磁盘旧档不能因为读取一次就变成本进程写入的快照。
        return structuredClone(parsed.data);
      } catch {
        try {
          rmSync(path, { force: true });
        } catch {
          // Ignore corrupted file cleanup failures.
        }
        return null;
      }
    },
    save(key, plan) {
      const safe = sanitizeKey(key);
      const parsed = reconnectRecoveryPlanSchema.parse(plan);
      memory.set(safe, structuredClone(parsed));
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const path = fileFor(safe);
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(parsed), { mode: 0o600 });
        renameSync(tmp, path);
      } catch {
        // Keep in-memory copy even if filesystem persistence fails.
      }
    },
    clear(key) {
      const safe = sanitizeKey(key);
      memory.delete(safe);
      try {
        rmSync(fileFor(safe), { force: true });
      } catch {
        // Ignore missing file or cleanup failures.
      }
    },
    pruneOtherLaunches(botId, keepLaunchId) {
      const safeBot = sanitizeKey(botId);
      const keepKey = keepLaunchId ? reconnectStorageKey(botId, keepLaunchId) : undefined;
      for (const k of [...memory.keys()]) {
        if ((k === safeBot || k.startsWith(`${safeBot}__`)) && k !== keepKey) {
          memory.delete(k);
        }
      }
      if (!existsSync(dir)) return;
      try {
        const keepFile = keepKey ? `${keepKey}.json` : undefined;
        for (const name of readdirSync(dir)) {
          if (!name.endsWith('.json')) continue;
          if (name === keepFile) continue;
          if (name === `${safeBot}.json` || name.startsWith(`${safeBot}__`)) {
            try {
              rmSync(resolve(dir, name), { force: true });
            } catch {
              // Ignore concurrent cleanup failures.
            }
          }
        }
      } catch {
        // Ignore directory listing failures.
      }
    },
  };
}

export function resolveRuntimeBotId(): string | undefined {
  return resolveRuntimeLaunchInfo().botId;
}

export function resolveRuntimeLaunchInfo(): {
  botId?: string;
  launchId?: string;
  pluginEpochs?: Record<string, number>;
} {
  const raw = process.env.BOT_CONFIG;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as {
      id?: unknown;
      launchId?: unknown;
      pluginEpochs?: unknown;
    };
    const botId = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : undefined;
    const launchId =
      typeof parsed.launchId === 'string' && parsed.launchId.trim()
        ? parsed.launchId.trim()
        : undefined;
    const pluginEpochs =
      parsed.pluginEpochs &&
      typeof parsed.pluginEpochs === 'object' &&
      !Array.isArray(parsed.pluginEpochs)
        ? (parsed.pluginEpochs as Record<string, number>)
        : undefined;
    return { botId, launchId, pluginEpochs };
  } catch {
    return {};
  }
}

export function resolveDefaultReconnectDir(): string {
  const dataDir = process.env.DATA_DIR?.trim() || '.data';
  return resolve(dataDir, 'plugins-data', 'clicks', 'reconnect');
}

export function isIntentionalDisconnectReason(reason: unknown): boolean {
  if (typeof reason !== 'string') return false;
  const normalized = reason.trim().toLowerCase();
  return (
    normalized === 'stopped by platform' ||
    normalized === 'disconnect.quitting' ||
    normalized === 'quitting'
  );
}
