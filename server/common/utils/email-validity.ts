/**
 * 轻量邮箱有效性验证（零新依赖）
 *
 * 目的：降低硬退信率（Postmaster 评分核心指标）。
 * 检查两层：
 *  1) 语法：标准邮箱格式
 *  2) 域名：DNS MX 记录（没有 MX 的域名基本收不到信；A 记录兜底接受 RFC 5321 默认）
 *
 * 结果内存缓存（域名级，TTL 6h）避免每次群发都查 DNS。
 */
import { promises as dns } from 'node:dns';

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/;
const cache = new Map<string, { ok: boolean; at: number }>();
const TTL = 6 * 60 * 60 * 1000;

/** 同步语法检查（不查 DNS） */
export function isValidEmailSyntax(email: string): boolean {
  return EMAIL_RE.test(email.trim());
}

/** 查域名能否收信（MX 优先，无 MX 时用 A 兜底 RFC 5321） */
export async function canReceiveEmail(email: string): Promise<boolean> {
  const m = EMAIL_RE.exec(email.trim());
  if (!m) return false;
  const domain = m[1].toLowerCase();
  const hit = cache.get(domain);
  if (hit && Date.now() - hit.at < TTL) return hit.ok;

  let ok = false;
  try {
    const mx = await dns.resolveMx(domain);
    ok = mx.length > 0;
  } catch {
    try {
      const a = await dns.resolve4(domain);
      ok = a.length > 0; // RFC 5321：无 MX 时回退到 A 记录
    } catch {
      ok = false;
    }
  }
  cache.set(domain, { ok, at: Date.now() });
  return ok;
}

/** 批量验证（并发限制 8，避免 DNS 风暴） */
export async function filterDeliverableEmails(emails: string[]): Promise<{
  valid: string[];
  invalid: string[];
}> {
  const unique = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const valid: string[] = [];
  const invalid: string[] = [];
  const CONC = 8;
  let i = 0;
  const worker = async (): Promise<void> => {
    while (i < unique.length) {
      const email = unique[i++];
      if (isValidEmailSyntax(email) && (await canReceiveEmail(email))) valid.push(email);
      else invalid.push(email);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, unique.length) }, worker));
  return { valid, invalid };
}
