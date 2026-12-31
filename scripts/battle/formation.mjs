/**
 * Clan Clash deployment geometry (CellManagerBattle, SquadBuild, LocationArenaColiseum).
 * World axes: the attacker stands at -z and faces +z; the defender is rotated by 180 degrees.
 */
export const GRID_SIDE = 7;
export const CELL_SIZE = 3;
const GRID_CENTER = 3;
const ARMY_CENTER_Z = 14;

/** Arena bounds: full width and depth, centred on the origin. */
export const ARENA = { width: 27.26, depth: 67.31 };

/** 3x3 occupancy per pattern (row by row), from the TroopSquadCellPatternStorage asset. */
const PATTERNS = {
  SingleCenter: "000010000",
  SingleDown: "000000010",
  SingleRight: "000001000",
  DoubleSeparateCenter: "000101000",
  DoubleSeparateDown: "000000101",
  LineCenter: "000111000",
  LineDown: "000000111",
  ArrowDown: "000101010",
  BlocksSeparateDown: "000101101",
  Cross: "010111010",
  LetterH: "101111101",
  Full: "111111111",
};

/** Hero spots relative to the army centre: left flank, right flank, behind the grid. */
const HERO_SPOTS = [
  { x: -12.5, z: 0 },
  { x: 12.5, z: 0 },
  { x: 0, z: -12.5 },
];

/**
 * @param {{ x: number, z: number }} local
 * @param {"attacker" | "defender"} side
 */
function toWorld(local, side) {
  const facing = side === "attacker" ? 1 : -1;
  return { x: facing * local.x + 0, z: facing * (local.z - ARMY_CENTER_Z) };
}

/**
 * @param {string | null | undefined} patternId
 * @param {number} count
 */
function patternOffsets(patternId, count) {
  const cells = PATTERNS[/** @type {keyof typeof PATTERNS} */ (patternId)] ?? PATTERNS.Full;
  const offsets = [...cells].flatMap((cell, i) =>
    cell === "1" ? [{ x: (i % 3) - 1, z: Math.floor(i / 3) - 1 }] : [],
  );
  return Array.from({ length: count }, (_, i) => offsets[i % offsets.length]);
}

/**
 * World positions of a troop card's units. Cell 0 is front-left, cell 48 is back-right.
 * @param {number} cellIndex
 * @param {string | null | undefined} patternId
 * @param {number} count
 * @param {"attacker" | "defender"} side
 */
export function troopPositions(cellIndex, patternId, count, side) {
  if (!Number.isInteger(cellIndex) || cellIndex < 0 || cellIndex >= GRID_SIDE ** 2) {
    throw new Error(`Invalid slotIndex ${cellIndex}: expected 0-${GRID_SIDE ** 2 - 1}`);
  }
  const center = {
    x: ((cellIndex % GRID_SIDE) - GRID_CENTER) * CELL_SIZE,
    z: (GRID_CENTER - Math.floor(cellIndex / GRID_SIDE)) * CELL_SIZE,
  };
  return patternOffsets(patternId, count).map((o) =>
    toWorld({ x: center.x + o.x, z: center.z + o.z }, side),
  );
}

/**
 * @param {number} heroOrder zero-based order of the hero in the army
 * @param {"attacker" | "defender"} side
 */
export function heroPosition(heroOrder, side) {
  return toWorld(HERO_SPOTS[heroOrder % HERO_SPOTS.length], side);
}
