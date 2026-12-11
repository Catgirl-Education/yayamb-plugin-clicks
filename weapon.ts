import { createHash } from 'node:crypto';
import type { PresetWeapon } from './shared.js';

export type InventoryItemLike = {
  name: string;
  slot?: number;
  displayName?: string;
  components?: Array<{ type: string; data?: unknown }>;
  removedComponents?: Array<{ type: string }>;
  nbt?: { type?: string; value?: Record<string, unknown> } | null;
};

export function isSwordName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9_]+_sword$/.test(name);
}

export function isPresetWeapon(value: unknown): value is PresetWeapon {
  const weapon = value as Partial<PresetWeapon> | null;
  return Boolean(
    weapon &&
      isSwordName(weapon.name) &&
      typeof weapon.fingerprint === 'string' &&
      /^[a-f0-9]{64}$/.test(weapon.fingerprint) &&
      (weapon.displayName === undefined || typeof weapon.displayName === 'string'),
  );
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry === 'bigint') return { bigint: String(entry) };
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    return Object.fromEntries(
      Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

function sortValues(value: unknown): unknown {
  return Array.isArray(value) ? value.map((entry) => stableStringify(entry)).sort() : value;
}

/**
 * 提取剑类物品的稳定指纹：
 * - 对比服务端下发的组件与 NBT，忽略普通耐久损耗（damage）与铁砧修复惩罚（repair_cost）；
 * - 用于重启/重连后自动从背包与快捷栏识别并装备同一把武器。
 */
export function readPresetWeapon(
  item: InventoryItemLike | null | undefined,
  displayName?: string,
): PresetWeapon | undefined {
  if (!item || !isSwordName(item.name)) return undefined;

  const isIgnored = (type: string): boolean =>
    ['damage', 'repair_cost'].includes(type.replace(/^minecraft:/, ''));

  const components = (item.components ?? [])
    .filter((component) => !isIgnored(component.type))
    .map(({ type, data }) => {
      const normalizedType = type.replace(/^minecraft:/, '');
      let normalizedData = data;
      if (normalizedType === 'attribute_modifiers') {
        if (Array.isArray(normalizedData)) {
          normalizedData = sortValues(normalizedData);
        } else if (
          normalizedData &&
          typeof normalizedData === 'object' &&
          'attributes' in normalizedData
        ) {
          normalizedData = {
            ...normalizedData,
            attributes: sortValues((normalizedData as { attributes: unknown }).attributes),
          };
        }
      }
      if (
        normalizedType === 'enchantments' &&
        normalizedData &&
        typeof normalizedData === 'object' &&
        'enchantments' in normalizedData
      ) {
        normalizedData = {
          ...normalizedData,
          enchantments: sortValues((normalizedData as { enchantments: unknown }).enchantments),
        };
      }
      return stableStringify({ type: normalizedType, data: normalizedData });
    })
    .sort();

  const removed = (item.removedComponents ?? [])
    .map((component) => component.type.replace(/^minecraft:/, ''))
    .filter((type) => !isIgnored(type))
    .sort();

  const nbt = item.nbt?.type === 'compound' && item.nbt.value ? { ...item.nbt.value } : undefined;
  if (nbt) {
    delete nbt.Damage;
    delete nbt.RepairCost;
  }

  const fingerprint = createHash('sha256')
    .update(
      stableStringify({
        nbt: nbt && Object.keys(nbt).length > 0 ? nbt : undefined,
        components,
        removed,
      }),
    )
    .digest('hex');

  const resolvedDisplayName = displayName?.trim() || item.displayName?.trim() || undefined;
  return {
    name: item.name,
    ...(resolvedDisplayName ? { displayName: resolvedDisplayName } : {}),
    fingerprint,
  };
}

export function matchesPresetWeapon(
  item: InventoryItemLike | null | undefined,
  expected: PresetWeapon,
): boolean {
  return (
    item?.name === expected.name && readPresetWeapon(item)?.fingerprint === expected.fingerprint
  );
}

export function weaponDisplayLabel(weapon: PresetWeapon): string {
  return weapon.displayName || weapon.name;
}
