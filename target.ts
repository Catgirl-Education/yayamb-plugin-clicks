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
  | {
      kind: 'block';
      position: Vec3Like;
      face: number;
      hit: Vec3Like;
      blockName?: string;
      insideBlock?: boolean;
    }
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
  if (entity?.name === 'ender_dragon') return 1;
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
    if (
      mod &&
      mod.operation === 0 &&
      typeof mod.amount === 'number' &&
      Number.isFinite(mod.amount)
    ) {
      base += mod.amount;
    }
  }
  let op1Sum = 0;
  for (const mod of modifiers) {
    if (
      mod &&
      mod.operation === 1 &&
      typeof mod.amount === 'number' &&
      Number.isFinite(mod.amount)
    ) {
      op1Sum += mod.amount;
    }
  }
  let result = base * (1 + op1Sum);
  for (const mod of modifiers) {
    if (
      mod &&
      mod.operation === 2 &&
      typeof mod.amount === 'number' &&
      Number.isFinite(mod.amount)
    ) {
      result *= 1 + mod.amount;
    }
  }
  if (!Number.isFinite(result)) return 1;
  const maxScale = entity?.name === 'shulker' ? 3 : MAX_ENTITY_SCALE;
  return Math.max(MIN_ENTITY_SCALE, Math.min(maxScale, result));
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

function finitePoint(p: Vec3Like | undefined): p is Vec3Like {
  return !!p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
}

// 数据版本决定元数据下标。无 metadataKeys 的适配器沿用 1.20.5–1.21.11 的布局。
function metadata(
  bot: Bot,
  entity: ClickEntity,
  name: string,
  key: string,
  fallback: number,
): unknown {
  const info = bot.registry?.entitiesByName?.[name] as { metadataKeys?: string[] } | undefined;
  const index = info?.metadataKeys?.indexOf(key) ?? -1;
  return entity.metadata?.[index < 0 ? fallback : index];
}

function playerPose(bot: Bot, entity: ClickEntity) {
  const raw = metadata(bot, entity, 'player', 'pose', 6);
  const pose = typeof raw === 'string' ? raw.toLowerCase() : raw;
  if (pose === 0 || pose === 'standing') return 'standing';
  if (pose === 7 || pose === 'dying') return 'dying';
  if (pose === 2 || pose === 'sleeping') return 'sleeping';
  if (pose === 5 || pose === 'crouching') return 'crouching';
  if (
    pose === 1 ||
    pose === 3 ||
    pose === 4 ||
    pose === 'swimming' ||
    pose === 'fall_flying' ||
    pose === 'spin_attack'
  )
    return 'swimming';

  const flags = metadata(bot, entity, 'player', 'shared_flags', 0);
  if (typeof flags === 'number') {
    if ((flags & 0x90) !== 0) return 'swimming';
    if ((flags & 0x02) !== 0) return 'crouching';
  }
  if (entity.crouching) return 'crouching';
}

// Mineflayer 维护 bot.vehicle，但当前 Bot 类型只声明了 entity.vehicle。
function vehicleOf(bot: Bot): ClickEntity | null | undefined {
  return (
    (bot as Bot & { vehicle?: ClickEntity | null }).vehicle ??
    (bot.entity?.vehicle as ClickEntity | undefined)
  );
}

/** 服务器姿态优先。睡眠使用固定尺寸，乘客不根据头顶净空改变姿态。 */
export function getEyeHeight(bot: Bot): number {
  const entity = bot.entity as ClickEntity | undefined;
  if (!entity) return STANDING_EYE_HEIGHT;
  const scale = getEntityScale(entity);
  const pose = playerPose(bot, entity);
  if (pose === 'sleeping') return SLEEPING_EYE_HEIGHT;
  if (pose === 'dying') return STANDING_EYE_HEIGHT;
  if (pose === 'standing') return STANDING_EYE_HEIGHT * scale;
  if (pose === 'swimming') return SWIMMING_EYE_HEIGHT * scale;
  if (pose === 'crouching') return CROUCHING_EYE_HEIGHT * scale;

  if (
    !vehicleOf(bot) &&
    finitePoint(entity.position) &&
    hasOverheadCollision(bot, entity.position, STANDING_HEIGHT * scale, scale)
  ) {
    if (!hasOverheadCollision(bot, entity.position, CROUCHING_HEIGHT * scale, scale)) {
      return CROUCHING_EYE_HEIGHT * scale;
    }
    if (!hasOverheadCollision(bot, entity.position, SWIMMING_HEIGHT * scale, scale)) {
      return SWIMMING_EYE_HEIGHT * scale;
    }
  }
  if (bot.getControlState?.('sneak')) return CROUCHING_EYE_HEIGHT * scale;
  const baseEye =
    typeof entity.eyeHeight === 'number' &&
    Number.isFinite(entity.eyeHeight) &&
    entity.eyeHeight > 0
      ? entity.eyeHeight
      : STANDING_EYE_HEIGHT;
  return baseEye * scale;
}

export function getEyePosition(bot: Bot): Vec3Like {
  const entity = bot.entity as ClickEntity;
  return entity.position.offset(0, getEyeHeight(bot), 0);
}

function rootVehicle(entity: ClickEntity): ClickEntity {
  if (!entity.vehicle) return entity;
  const visited = new Set<ClickEntity>();
  while (entity.vehicle && !visited.has(entity)) {
    visited.add(entity);
    entity = entity.vehicle as ClickEntity;
  }
  return entity;
}

/** 普通准星、盔甲架和怪物共用同一有效碰撞箱，距离取眼睛到盒面的最短距离。 */
export function getEntityTarget(bot: Bot, entity: ClickEntity, eye: Vec3Like) {
  const self = bot.entity as ClickEntity;
  if (
    !entity ||
    entity === self ||
    entity.id === self.id ||
    entity.isValid === false ||
    !finitePoint(entity.position) ||
    IGNORED_ENTITY_NAMES.has(entity.name ?? '')
  )
    return null;
  const vehicle = vehicleOf(bot);
  if (vehicle || entity.vehicle) {
    const root = rootVehicle(vehicle ?? self);
    const otherRoot = rootVehicle(entity);
    if (root === otherRoot || root.id === otherRoot.id) return null;
  }

  let { width, height } = entity;
  let scale = getEntityScale(entity);
  if (entity.name === 'armor_stand') {
    const flags = metadata(bot, entity, entity.name, 'client_flags', 15);
    if (typeof flags === 'number') {
      if (flags & 0x10) return null;
      if (flags & 0x01) scale *= 0.5;
    }
  } else if (entity.name === 'player' || entity.type === 'player') {
    const pose = playerPose(bot, entity);
    if (pose === 'sleeping' || pose === 'dying') {
      width = height = 0.2;
      scale = 1;
    } else if (pose) {
      width = PLAYER_HALF_WIDTH * 2;
      height =
        pose === 'swimming'
          ? SWIMMING_HEIGHT
          : pose === 'crouching'
            ? CROUCHING_HEIGHT
            : STANDING_HEIGHT;
    }
  }
  const half = (width * scale) / 2;
  height *= scale;
  if (!Number.isFinite(half) || !Number.isFinite(height) || half <= 0 || height <= 0) return null;
  const min = entity.position.offset(-half, 0, -half);
  const max = entity.position.offset(half, height, half);
  const distance = Math.hypot(
    Math.max(min.x - eye.x, eye.x - max.x, 0),
    Math.max(min.y - eye.y, eye.y - max.y, 0),
    Math.max(min.z - eye.z, eye.z - max.z, 0),
  );
  return { entity, min, max, center: entity.position.offset(0, height / 2, 0), distance };
}

const AXES = [
  ['x', 4, 5],
  ['y', 0, 1],
  ['z', 2, 3],
] as const;

/** 只保留射线正向、射程以内的交点。原点在实体内时允许距离为零。 */
function intersectBox(eye: Vec3Like, dir: Vec3Like, reach: number, min: Vec3Like, max: Vec3Like) {
  let near = -Infinity;
  let far = reach;
  let face = -1;
  for (const [axis, low, high] of AXES) {
    const d = dir[axis];
    if (Math.abs(d) < 1e-12) {
      if (eye[axis] < min[axis] || eye[axis] > max[axis]) return null;
      continue;
    }
    const a = (min[axis] - eye[axis]) / d;
    const b = (max[axis] - eye[axis]) / d;
    if (Math.min(a, b) > near) {
      near = Math.min(a, b);
      face = d > 0 ? low : high;
    }
    far = Math.min(far, Math.max(a, b));
    if (near > far || far < 0) return null;
  }
  return { distance: Math.max(near, 0), exit: far, face };
}

type RayBlock = BlockWithShapes & {
  position: Vec3Like;
  name?: string;
  face?: number;
  intersect?: Vec3Like;
};
type BlockIntersection = { target: Extract<ClickTarget, { kind: 'block' }>; distance: number };

function hitShapes(
  block: RayBlock,
  eye: Vec3Like,
  dir: Vec3Like,
  reach: number,
): BlockIntersection | null {
  const { x, y, z } = block.position;
  const pos = eye.clone().set(Math.floor(x), Math.floor(y), Math.floor(z));
  const insideStep = reach * 0.001;
  let best: BlockIntersection | null = null;
  for (const shape of block.shapes ?? []) {
    if (!Array.isArray(shape) || shape.length !== 6 || !shape.every(Number.isFinite)) continue;
    const min = pos.offset(shape[0], shape[1], shape[2]);
    const max = pos.offset(shape[3], shape[4], shape[5]);
    const hit = intersectBox(eye, dir, reach, min, max);
    if (!hit) continue;
    // VoxelShape.clip 在射线前进千分之一后仍处于实心形状内时记录内部命中。
    // 不把整格视为实心，也不能透过眼前紧贴的墙选中后方实体。
    if (hit.distance === 0) {
      if (hit.exit < insideStep) continue;
      const [axis, low, high] = AXES.reduce((a, b) =>
        Math.abs(dir[b[0]]) > Math.abs(dir[a[0]]) ? b : a,
      );
      return {
        distance: insideStep,
        target: {
          kind: 'block',
          position: pos,
          face: dir[axis] > 0 ? low : high,
          hit: eye.plus(dir.scaled(insideStep)),
          blockName: block.name,
          insideBlock: true,
        },
      };
    }
    reach = hit.distance;
    best = {
      distance: hit.distance,
      target: {
        kind: 'block',
        position: pos,
        face: hit.face,
        hit: eye.plus(dir.scaled(hit.distance)),
        blockName: block.name,
      },
    };
  }
  return best;
}

function raycastBlock(
  bot: Bot,
  eye: Vec3Like,
  dir: Vec3Like,
  reach: number,
): BlockIntersection | null {
  const world = bot.world as unknown as
    | {
        raycast?: (
          origin: Vec3Like,
          direction: Vec3Like,
          range: number,
          match: (block: RayBlock) => boolean,
        ) => RayBlock | null;
      }
    | undefined;
  if (typeof world?.raycast !== 'function') return null;

  // prismarine-world 默认把首格形状平移至眼位，且只限制进格距离。
  // 使用它的逐格遍历，按真实方块坐标求交；首格未命中时必须继续向后看。
  let matched: BlockIntersection | null = null;
  const block = world.raycast(eye, dir, reach, (candidate) => {
    if (!candidate.shapes?.length || !finitePoint(candidate.position)) return false;
    matched = hitShapes(candidate, eye, dir, reach);
    return matched !== null;
  });
  if (matched) return matched;
  if (!block || !finitePoint(block.position)) return null;
  // 兼容只返回交点、不支持 matcher 的适配器。
  if (block.shapes) return hitShapes(block, eye, dir, reach);
  const { x, y, z } = block.position;
  if (Math.floor(eye.x) === x && Math.floor(eye.y) === y && Math.floor(eye.z) === z) {
    const current = bot.blockAt?.(block.position as Bot['entity']['position']);
    if (current?.shapes) return hitShapes({ ...block, shapes: current.shapes }, eye, dir, reach);
  }
  const hit = block.intersect;
  if (
    !finitePoint(hit) ||
    block.face === undefined ||
    !Number.isInteger(block.face) ||
    block.face < 0 ||
    block.face > 5
  )
    return null;
  const distance = eye.distanceTo(hit);
  const dot = (hit.x - eye.x) * dir.x + (hit.y - eye.y) * dir.y + (hit.z - eye.z) * dir.z;
  if (!(dot > 0 && distance <= reach) || eye.plus(dir.scaled(distance)).distanceTo(hit) > 1e-7)
    return null;
  return {
    distance,
    target: {
      kind: 'block',
      position: block.position,
      face: block.face,
      hit,
      blockName: block.name,
    },
  };
}

function viewDirection(self: ClickEntity): Vec3Like | null {
  const { yaw, pitch } = self;
  if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) return null;
  return self.position
    .clone()
    .set(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
}

/** 自动瞄准按盒面距离限距，转头后单独核对所选实体，不受其他实体或墙体遮挡。 */
export function aimedAtBox(
  bot: Bot,
  eye: Vec3Like,
  box: NonNullable<ReturnType<typeof getEntityTarget>>,
): boolean {
  const dir = viewDirection(bot.entity as ClickEntity);
  return !!dir && !!intersectBox(eye, dir, Infinity, box.min, box.max);
}

/** 普通准星取最近交点，实体与方块等距时由方块遮挡。怪物定向模式可忽略方块。 */
export function targetAtCrosshair(
  bot: Bot,
  reach: number,
  aim?: Vec3Like,
  ignoreBlocks = false,
  origin?: Vec3Like,
): ClickTarget {
  const self = bot.entity as ClickEntity | undefined;
  if (!self?.position || !Number.isFinite(reach) || reach <= 0) return { kind: 'miss' };
  const eye = origin ?? getEyePosition(bot);
  if (!finitePoint(eye)) return { kind: 'miss' };
  let direction: Vec3Like;
  if (aim) {
    const delta = aim.minus(eye);
    const len = Math.hypot(delta.x, delta.y, delta.z);
    if (!Number.isFinite(len) || len < 1e-9) return { kind: 'miss' };
    direction = delta.normalize();
  } else {
    const dir = viewDirection(self);
    if (!dir) return { kind: 'miss' };
    direction = dir;
  }
  const block = ignoreBlocks ? null : raycastBlock(bot, eye, direction, reach);
  // 保留求交时的射线参数，避免斜射线把同一平面上的方块反算成比实体更远。
  let nearest = block?.distance ?? reach;
  let target: ClickTarget = block?.target ?? { kind: 'miss' };

  for (const raw of Object.values(bot.entities ?? {})) {
    const box = getEntityTarget(bot, raw as ClickEntity, eye);
    if (!box || box.distance > nearest) continue;
    const hit = intersectBox(eye, direction, nearest, box.min, box.max);
    if (!hit || (hit.distance === nearest && target.kind !== 'miss')) continue;
    nearest = hit.distance;
    target = { kind: 'entity', entity: box.entity, hit: eye.plus(direction.scaled(nearest)) };
  }
  return target;
}
