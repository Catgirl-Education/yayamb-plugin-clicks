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

export type ClickEntity = NonNullable<Bot['entities'][number]> & {
  position: Vec3Like;
  eyeHeight?: number;
  isValid?: boolean;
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

export function getEyePosition(bot: Bot): Vec3Like {
  const entity = bot.entity as ClickEntity;
  const eyeHeight =
    typeof entity.eyeHeight === 'number' && Number.isFinite(entity.eyeHeight)
      ? entity.eyeHeight
      : 1.62;
  return entity.position.offset(0, eyeHeight, 0);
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

    const halfWidth = entity.width / 2;
    const min = entity.position.offset(-halfWidth, 0, -halfWidth);
    const max = entity.position.offset(halfWidth, entity.height, halfWidth);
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
