import type { Bot } from 'mineflayer';

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
  clone(): Vec3Like;
  set(x: number, y: number, z: number): Vec3Like;
  offset(dx: number, dy: number, dz: number): Vec3Like;
  plus(other: Vec3Like): Vec3Like;
  minus(other: Vec3Like): Vec3Like;
  scaled(scalar: number): Vec3Like;
  normalize(): Vec3Like;
  distanceTo(other: Vec3Like): number;
  equals(other: Vec3Like): boolean;
}

export type EntityAttributeModifier = {
  amount?: number;
  operation?: number;
};

export type EntityAttributeEntry = {
  value?: number;
  modifiers?: EntityAttributeModifier[];
};

export type ClickEntity = NonNullable<Bot['entities'][number]> & {
  position: Vec3Like;
  eyeHeight?: number;
  isValid?: boolean;
  metadata?: Array<unknown> | Record<number, unknown>;
  attributes?: Record<string, EntityAttributeEntry | undefined>;
  crouching?: boolean;
};

export type ClickTarget =
  | { kind: 'entity'; entity: ClickEntity; hit: Vec3Like }
  | { kind: 'block'; position: Vec3Like; face: number; hit: Vec3Like; blockName?: string }
  | { kind: 'miss' };

const IGNORED_ENTITY_NAMES = new Set([
  'item',
  'experience_orb',
  'arrow',
  'spectral_arrow',
  'snowball',
  'egg',
  'ender_pearl',
]);

const STANDING_HEIGHT = 1.8;
const CROUCHING_HEIGHT = 1.5;
const SWIMMING_HEIGHT = 0.6;
const PLAYER_HALF_WIDTH = 0.3;

const STANDING_EYE_HEIGHT = 1.62;
const CROUCHING_EYE_HEIGHT = 1.27;
const SWIMMING_EYE_HEIGHT = 0.4;
const SLEEPING_EYE_HEIGHT = 0.2;

const MIN_ENTITY_SCALE = 0.0625;
const MAX_ENTITY_SCALE = 16;

const SCALE_ATTRIBUTE_KEYS = [
  'generic.scale',
  'minecraft:scale',
  'minecraft:generic.scale',
  'scale',
];

/**
 * 按 MC 1.20.5+ LivingEntity.getScale() / AttributeInstance.calculateValue() 计算实体缩放倍率。
 * Mineflayer 会把 entity_update_attributes 存入 entity.attributes，但不会据此缩放 eyeHeight/height/width。
 */
export function getEntityScale(entity: ClickEntity | undefined): number {
  const attrs = entity?.attributes;
  if (!attrs || typeof attrs !== 'object') return 1;
  let entry: EntityAttributeEntry | undefined;
  for (const key of SCALE_ATTRIBUTE_KEYS) {
    if (attrs[key]) {
      entry = attrs[key];
      break;
    }
  }
  if (!entry || typeof entry.value !== 'number' || !Number.isFinite(entry.value)) return 1;

  let base = entry.value;
  const modifiers = Array.isArray(entry.modifiers) ? entry.modifiers : [];
  for (const mod of modifiers) {
    if (mod && mod.operation === 0 && typeof mod.amount === 'number' && Number.isFinite(mod.amount)) {
      base += mod.amount;
    }
  }
  let op1Sum = 0;
  for (const mod of modifiers) {
    if (mod && mod.operation === 1 && typeof mod.amount === 'number' && Number.isFinite(mod.amount)) {
      op1Sum += mod.amount;
    }
  }
  let result = base * (1 + op1Sum);
  for (const mod of modifiers) {
    if (mod && mod.operation === 2 && typeof mod.amount === 'number' && Number.isFinite(mod.amount)) {
      result *= 1 + mod.amount;
    }
  }
  if (!Number.isFinite(result)) return 1;
  return Math.max(MIN_ENTITY_SCALE, Math.min(MAX_ENTITY_SCALE, result));
}

type BlockWithShapes = {
  shapes?: Array<[number, number, number, number, number, number]>;
};

/**
 * 检查玩家在指定高度下是否与头顶方块碰撞（对应 MC 1.14+ Player.canPlayerFitWithinBlocksAndEntitiesWhen）。
 * 仅检测高于脚底 0.5 格以上的方块碰撞盒，避免把脚下炼药锅内壁或台阶误判成头顶障碍。
 */
function hasOverheadCollision(bot: Bot, pos: Vec3Like, height: number, scale = 1): boolean {
  if (typeof bot.blockAt !== 'function') return false;
  const eps = 1e-4;
  const halfWidth = PLAYER_HALF_WIDTH * scale;
  const minX = pos.x - halfWidth + eps;
  const maxX = pos.x + halfWidth - eps;
  const minY = pos.y + Math.min(0.5 * scale, height * 0.5);
  const maxY = pos.y + height - eps;
  const minZ = pos.z - halfWidth + eps;
  const maxZ = pos.z + halfWidth - eps;
  if (maxY <= minY) return false;

  const bx0 = Math.floor(minX);
  const bx1 = Math.floor(maxX);
  const by0 = Math.floor(minY);
  const by1 = Math.floor(maxY);
  const bz0 = Math.floor(minZ);
  const bz1 = Math.floor(maxZ);
  const probe = pos.clone();

  for (let bx = bx0; bx <= bx1; bx++) {
    for (let by = by0; by <= by1; by++) {
      for (let bz = bz0; bz <= bz1; bz++) {
        probe.set(bx, by, bz);
        let block: BlockWithShapes | null | undefined;
        try {
          block = bot.blockAt(probe as never) as unknown as BlockWithShapes | null;
        } catch {
          block = null;
        }
        const shapes = block?.shapes;
        if (!Array.isArray(shapes) || shapes.length === 0) continue;
        for (const box of shapes) {
          if (!Array.isArray(box) || box.length < 6) continue;
          const bMinX = bx + box[0];
          const bMinY = by + box[1];
          const bMinZ = bz + box[2];
          const bMaxX = bx + box[3];
          const bMaxY = by + box[4];
          const bMaxZ = bz + box[5];
          if (
            bMaxX > minX &&
            bMinX < maxX &&
            bMaxY > minY &&
            bMinY < maxY &&
            bMaxZ > minZ &&
            bMinZ < maxZ
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * 计算 Bot 在 MC 1.21.11 下的真实眼高（含姿态、潜行、头顶净空与 generic.scale 身高缩放）。
 */
export function getEyeHeight(bot: Bot): number {
  const entity = bot.entity as ClickEntity | undefined;
  if (!entity) return STANDING_EYE_HEIGHT;

  const scale = getEntityScale(entity);
  const meta =
    entity.metadata && typeof entity.metadata === 'object'
      ? (entity.metadata as Record<number, unknown>)
      : undefined;
  const rawPose = meta ? meta[6] : undefined;
  const pose = typeof rawPose === 'number' ? rawPose : undefined;
  if (pose === 5 || rawPose === 'crouching') return CROUCHING_EYE_HEIGHT * scale;
  if (
    pose === 3 ||
    pose === 1 ||
    pose === 4 ||
    rawPose === 'swimming' ||
    rawPose === 'fall_flying' ||
    rawPose === 'spin_attack'
  ) {
    return SWIMMING_EYE_HEIGHT * scale;
  }
  if (pose === 2 || rawPose === 'sleeping') return SLEEPING_EYE_HEIGHT * scale;

  const flags = meta && typeof meta[0] === 'number' ? meta[0] : undefined;
  if (flags !== undefined) {
    if ((flags & 0x10) !== 0 || (flags & 0x80) !== 0) return SWIMMING_EYE_HEIGHT * scale;
    if ((flags & 0x02) !== 0) return CROUCHING_EYE_HEIGHT * scale;
  }

  if (bot.getControlState?.('sneak') || entity.crouching) {
    return CROUCHING_EYE_HEIGHT * scale;
  }

  if (entity.position && hasOverheadCollision(bot, entity.position, STANDING_HEIGHT * scale, scale)) {
    if (!hasOverheadCollision(bot, entity.position, CROUCHING_HEIGHT * scale, scale)) {
      return CROUCHING_EYE_HEIGHT * scale;
    }
    if (!hasOverheadCollision(bot, entity.position, SWIMMING_HEIGHT * scale, scale)) {
      return SWIMMING_EYE_HEIGHT * scale;
    }
  }

  const baseEye =
    typeof entity.eyeHeight === 'number' && Number.isFinite(entity.eyeHeight)
      ? entity.eyeHeight
      : STANDING_EYE_HEIGHT;
  return baseEye * scale;
}

export function getEyePosition(bot: Bot): Vec3Like {
  const entity = bot.entity as ClickEntity;
  return entity.position.offset(0, getEyeHeight(bot), 0);
}

/**
 * 从眼睛沿当前准星（或指定目标点）射线选取最近交点：
 * - 默认情况下实体不能穿过方块或其他实体；
 * - ignoreBlocks = true 时忽略方块遮挡（用于怪物定向攻击模式）。
 */
export function targetAtCrosshair(
  bot: Bot,
  reach: number,
  aim?: Vec3Like,
  ignoreBlocks = false,
): ClickTarget {
  const self = bot.entity as ClickEntity | undefined;
  if (!self?.position) return { kind: 'miss' };

  const eye = getEyePosition(bot);
  let direction: Vec3Like;
  if (aim) {
    const delta = aim.minus(eye);
    const len = Math.hypot(delta.x, delta.y, delta.z);
    if (!Number.isFinite(len) || len < 1e-9) return { kind: 'miss' };
    direction = delta.normalize();
  } else {
    const { yaw, pitch } = self;
    direction = self.position
      .clone()
      .set(
        -Math.sin(yaw) * Math.cos(pitch),
        Math.sin(pitch),
        -Math.cos(yaw) * Math.cos(pitch),
      );
  }

  const world = bot.world as unknown as
    | {
        raycast?: (
          origin: Vec3Like,
          dir: Vec3Like,
          range: number,
        ) => { position: Vec3Like; face: number; intersect: Vec3Like; name?: string } | null;
      }
    | undefined;

  const block =
    !ignoreBlocks && typeof world?.raycast === 'function'
      ? world.raycast(eye, direction, reach)
      : null;

  let nearest = block ? eye.distanceTo(block.intersect) : reach;
  let target: ClickTarget = block
    ? {
        kind: 'block',
        position: block.position,
        face: block.face,
        hit: block.intersect,
        blockName: block.name,
      }
    : { kind: 'miss' };

  for (const rawEntity of Object.values(bot.entities ?? {})) {
    const entity = rawEntity as ClickEntity | undefined;
    if (
      !entity ||
      entity === self ||
      entity.id === self.id ||
      entity.isValid === false ||
      !entity.position ||
      !Number.isFinite(entity.width) ||
      !Number.isFinite(entity.height) ||
      entity.width <= 0 ||
      entity.height <= 0 ||
      IGNORED_ENTITY_NAMES.has(entity.name ?? '')
    ) {
      continue;
    }

    const targetScale = getEntityScale(entity);
    const halfWidth = (entity.width * targetScale) / 2;
    const min = entity.position.offset(-halfWidth, 0, -halfWidth);
    const max = entity.position.offset(halfWidth, entity.height * targetScale, halfWidth);
    let near = 0;
    let far = reach;

    for (const axis of ['x', 'y', 'z'] as const) {
      const dirAxis = direction[axis];
      if (Math.abs(dirAxis) < 1e-9) {
        if (eye[axis] < min[axis] || eye[axis] > max[axis]) {
          far = -1;
          break;
        }
      } else {
        const a = (min[axis] - eye[axis]) / dirAxis;
        const b = (max[axis] - eye[axis]) / dirAxis;
        near = Math.max(near, Math.min(a, b));
        far = Math.min(far, Math.max(a, b));
      }
    }

    if (near <= far && near < nearest) {
      nearest = near;
      target = { kind: 'entity', entity, hit: eye.plus(direction.scaled(near)) };
    }
  }

  return target;
}
