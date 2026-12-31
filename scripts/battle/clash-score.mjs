/**
 * Clan Clash points and tokens (ClanClashPvpPointsCalculator, 3.4.1).
 */
const DEFAULT_TOKEN_RATE = 0.00037;
const DEFAULT_TOKEN_LIMIT = 2000;

/**
 * points = (enemy power + own power) * share of the enemy power that was defeated
 * @param {{
 *   attackerPower: number,
 *   defenderPower: number,
 *   defeatedPower: number,
 *   clanConstants?: { pvpClashPointToTokenRate?: number, pvpClashTokenBattleLimit?: number },
 * }} args
 */
export function calculateClashScore({ attackerPower, defenderPower, defeatedPower, clanConstants }) {
  const tokenRate = Number(clanConstants?.pvpClashPointToTokenRate) || DEFAULT_TOKEN_RATE;
  const tokenBattleLimit = Number(clanConstants?.pvpClashTokenBattleLimit) || DEFAULT_TOKEN_LIMIT;
  const defeatedShare = defenderPower > 0 ? Math.min(1, defeatedPower / defenderPower) : 0;
  const points = Math.round((defenderPower + attackerPower) * defeatedShare);

  return {
    points,
    pointsFormula: "round((defenderPower + attackerPower) * defeatedPower / defenderPower)",
    tokens: Math.max(1, Math.min(tokenBattleLimit, Math.round(points * tokenRate))),
    tokenRate,
    tokenBattleLimit,
    components: { attackerPower, defenderPower, defeatedPower, defeatedShare },
  };
}
