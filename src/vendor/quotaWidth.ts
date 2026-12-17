// Extracted from Cindy agentIsland.ts.
export const AGENT_ISLAND_QUOTA_LOGO_SIZE = 13;
export const AGENT_ISLAND_QUOTA_LOGO_GAP = 4;
/** Upper bound for one monospaced 10pt character; wide (CJK) characters take the second. */
export const AGENT_ISLAND_QUOTA_CHAR_WIDTH_BOUND = 7;
export const AGENT_ISLAND_QUOTA_WIDE_CHAR_WIDTH_BOUND = 11;
export const AGENT_ISLAND_QUOTA_ROUNDING_SLACK = 1;

function isWideQuotaChar(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || code >= 0x20000;
}

export function getAgentIslandQuotaTextWidth(text: string): number {
  let textWidth = 0;
  for (const char of text) {
    textWidth += isWideQuotaChar(char) ? AGENT_ISLAND_QUOTA_WIDE_CHAR_WIDTH_BOUND : AGENT_ISLAND_QUOTA_CHAR_WIDTH_BOUND;
  }
  return textWidth + AGENT_ISLAND_QUOTA_ROUNDING_SLACK;
}

export function getAgentIslandQuotaChipWidth(text: string): number {
  return AGENT_ISLAND_QUOTA_LOGO_SIZE + AGENT_ISLAND_QUOTA_LOGO_GAP + getAgentIslandQuotaTextWidth(text);
}