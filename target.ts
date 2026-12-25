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
  previewLook?: { yaw: number; pitch: number },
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
    const { yaw, pitch } = previewLook ?? self;
    direction = self.position
      .clone()
      .set(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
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

// 只在附身交接时检查原版点击射线经过的区块。两个插件独立安装，DDA 与 possess 保持一致。
function finitePoint(p: Vec3Like | undefined): p is Vec3Like {
  return !!p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
}

function isRayLoaded(bot: Bot, eye: Vec3Like, dir: Vec3Like, length: number): boolean {
  if (
    !finitePoint(eye) ||
    !finitePoint(dir) ||
    !Number.isFinite(length) ||
    length < 0 ||
    length > 64 ||
    typeof bot.blockAt !== 'function'
  )
    return false;
  const norm = Math.hypot(dir.x, dir.y, dir.z);
  if (!Number.isFinite(norm) || norm <= 1e-9) return false;
  const epsilon = 1e-12;
  const origin = [eye.x, eye.y, eye.z];
  const direction = [dir.x / norm, dir.y / norm, dir.z / norm];
  const cell = origin.map(Math.floor);
  const step = direction.map(Math.sign);
  const delta = direction.map((d) => (d === 0 ? Infinity : 1 / Math.abs(d)));
  const next = direction.map((d, i) =>
    d === 0 ? Infinity : (cell[i] + (d > 0 ? 1 : 0) - origin[i]) / d,
  );
  const point = eye.clone();
  try {
    for (let steps = 0; steps <= 3 * (Math.ceil(length) + 1); steps++) {
      if (!bot.blockAt(point.set(cell[0], cell[1], cell[2]) as never, false)) return false;
      const boundary = Math.min(...next);
      if (boundary > length + epsilon) return true;
      let axes = 0;
      for (let i = 0; i < 3; i++) if (next[i] - boundary <= epsilon) axes |= 1 << i;
      // 两轴同时跨界检查两处侧格，三轴同时跨界检查六处。对角格在下一轮检查。
      for (let subset = (axes - 1) & axes; subset; subset = (subset - 1) & axes) {
        point.set(
          cell[0] + (subset & 1 ? step[0] : 0),
          cell[1] + (subset & 2 ? step[1] : 0),
          cell[2] + (subset & 4 ? step[2] : 0),
        );
        if (!bot.blockAt(point as never, false)) return false;
      }
      for (let i = 0; i < 3; i++)
        if (axes & (1 << i)) {
          cell[i] += step[i];
          next[i] += delta[i];
        }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * 只描述 v1.1.0 实际点击。未知区块、错误交点和超距都不能退化为手持物品操作。
 * 首次发包传入已选中的 target，避免验证后重新选取另一个对象。
 */
export function clickTargetSignature(
  bot: Bot,
  reach: number,
  target: ClickTarget,
  look: { yaw: number; pitch: number } = bot.entity,
): string | null {
  if (!Number.isFinite(reach) || reach < 1 || reach > 6) return null;
  const eye = getEyePosition(bot);
  const { yaw, pitch } = look;
  const dir = eye
    .clone()
    .set(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
  const length = target.kind === 'miss' ? reach : eye.distanceTo(target.hit);
  if (length > reach || !isRayLoaded(bot, eye, dir, length)) return null;
  if (target.kind === 'miss') return 'miss';
  if (!finitePoint(target.hit) || eye.plus(dir.scaled(length)).distanceTo(target.hit) > 1e-6)
    return null;
  if (target.kind === 'entity') {
    const e = target.entity;
    if (
      !e.uuid ||
      !e.name ||
      !Number.isSafeInteger(e.id) ||
      e.id < -0x80000000 ||
      e.id > 0x7fffffff ||
      bot.entities[e.id] !== e ||
      e.isValid === false
    )
      return null;
    return JSON.stringify(['entity', e.uuid, e.id, e.name]);
  }
  const { x, y, z } = target.position;
  const block = bot.blockAt(target.position as never, false);
  if (
    !block?.name ||
    ![x, y, z, block.stateId, target.face].every(Number.isSafeInteger) ||
    target.face < 0 ||
    target.face > 5 ||
    (target.blockName && target.blockName !== block.name)
  )
    return null;
  // performUse 的 block_place 始终传 insideBlock=false。
  return JSON.stringify(['block', x, y, z, block.name, block.stateId, target.face, false]);
}
