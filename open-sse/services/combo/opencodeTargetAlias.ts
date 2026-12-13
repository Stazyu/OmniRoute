/**
 * Rewrite a combo-declared model string's "opencode/" prefix to the "oc/"
 * no-auth alias so combos mixing "opencode/<model>" (free pool) with
 * "opencode-zen/<model>" stay distinct rotation targets (#11912).
 */
const AMBIGUOUS_OPENCODE_PREFIX = "opencode";
const OPENCODE_NOAUTH_ALIAS = "oc";

export function resolveComboTargetModelStr(modelStr: string): string {
  if (typeof modelStr !== "string" || modelStr.length === 0) return modelStr;
  const slashIndex = modelStr.indexOf("/");
  if (slashIndex <= 0) return modelStr;
  const prefix = modelStr.slice(0, slashIndex);
  if (prefix !== AMBIGUOUS_OPENCODE_PREFIX) return modelStr;
  return `${OPENCODE_NOAUTH_ALIAS}${modelStr.slice(slashIndex)}`;
}
