/** Small helpers for addresses and matching, kept the same as the database's own rules. */

/** "Jane <JANE@x.com>" → "jane@x.com"; "x.com" stays as typed (lowercased). */
export function normalizeAddress(raw: string): string {
  const s = (raw ?? '').trim();
  const angle = s.match(/<([^<>\s]+@[^<>\s]+)>/);
  if (angle) return angle[1].toLowerCase();
  const bareMatch = s.match(/([^\s<>"',;]+@[^\s<>"',;]+)/);
  if (bareMatch) return bareMatch[1].toLowerCase();
  return s.toLowerCase();
}

/** Splits a From value into its address and display name. */
export function parseSender(raw: string): { address: string; name: string } {
  const s = (raw ?? '').trim();
  const address = normalizeAddress(s);
  const name = s.includes('<') ? s.split('<')[0].trim().replace(/^"|"$/g, '').trim() : '';
  return { address, name };
}

/** Text of an HTML body, without styles or scripts, the way keyword matching sees it. */
export function plainText(html: string): string {
  return (html ?? '')
    .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

/** The keywords found in an email's sender, sender name, subject or body (case doesn't matter). */
export function matchKeywords(keywords: string[], e: { sender: string; senderName?: string; subject: string; body: string }): string[] {
  const hay = `${e.sender} ${e.senderName ?? ''} ${e.subject} ${plainText(e.body)}`.toLowerCase();
  return [...keywords]
    .map((k) => k.trim())
    .filter((k) => k && hay.includes(k.toLowerCase()))
    .sort((a, b) => b.length - a.length);
}

/** Whether an address is covered by a whitelist entry ("a@b.com", or "@b.com" for a whole domain and its subdomains). */
export function isWhitelisted(address: string, list: string[]): boolean {
  const a = normalizeAddress(address);
  const domain = a.includes('@') ? a.slice(a.lastIndexOf('@') + 1) : '';
  return list.some((w) => {
    const entry = w.trim().toLowerCase();
    if (entry === a) return true;
    if (!entry.startsWith('@') || !domain) return false;
    const d = entry.slice(1);
    return domain === d || domain.endsWith(`.${d}`);
  });
}

/** Cleans what someone typed into a whitelist entry, or returns '' if it isn't an address or domain. */
export function whitelistEntry(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (/^@?[a-z0-9.-]+\.[a-z]{2,}$/.test(s) && !s.includes('@', 1)) return s.startsWith('@') ? s : `@${s}`;
  const a = normalizeAddress(s);
  return /^[^@\s]+@[^@\s]+$/.test(a) ? a : '';
}
