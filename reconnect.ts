import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { presetRepeatedClicksSchema, presetWeaponSchema } from './model.js';
import type { PresetRepeatedClicks, PresetWeapon } from './shared.js';

export type ReconnectRecoveryPlan = {
  clicks: PresetRepeatedClicks;
  dimension: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  weapon?: PresetWeapon;
  savedAt: string;
};

export type ReconnectStore = {
  load(key: string): ReconnectRecoveryPlan | null;
  save(key: string, plan: ReconnectRecoveryPlan): void;
  clear(key: string): void;
};

const reconnectRecoveryPlanSchema = z.object({
  clicks: presetRepeatedClicksSchema,
  dimension: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite(),
  yaw: z.number().finite(),
  pitch: z.number().finite(),
  weapon: presetWeaponSchema.optional(),
  savedAt: z.string().min(1),
});

function sanitizeKey(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned.slice(0, 96) || 'default';
}

export function createMemoryReconnectStore(): ReconnectStore {
  const map = new Map<string, ReconnectRecoveryPlan>();
  return {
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
  };
}

export function createFileReconnectStore(dir: string): ReconnectStore {
  const memory = new Map<string, ReconnectRecoveryPlan>();

  const fileFor = (key: string) => resolve(dir, `${sanitizeKey(key)}.json`);

  return {
    load(key) {
      const safe = sanitizeKey(key);
      const cached = memory.get(safe);
      if (cached) return structuredClone(cached);
      const path = fileFor(safe);
      if (!existsSync(path)) return null;
      try {
        const parsed = reconnectRecoveryPlanSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
        if (!parsed.success) {
          rmSync(path, { force: true });
          return null;
        }
        memory.set(safe, parsed.data);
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
  };
}

export function resolveRuntimeBotId(): string | undefined {
  const raw = process.env.BOT_CONFIG;
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { id?: unknown };
    return typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : undefined;
  } catch {
    return undefined;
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
