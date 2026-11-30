/**
 * 发信域名健康检查（零新依赖，node:dns）
 *
 * 检查 Gmail/Yahoo/Microsoft bulk sender 要求的技术项：
 *  - MX（能否收信）
 *  - SPF（TXT，include:spf.mail.qq.com 等）
 *  - DMARC（_dmarc TXT，p= 策略）
 *  - DKIM（探测常见 selector；企微的 selector 由后台动态生成，探测不到时提示去后台确认）
 *
 * 结果分级：ok / warn / fail / unknown，每项带可操作建议。
 */

import { promises as dns } from 'node:dns';

export interface CheckItem {
  key: string;
  label: string;
  status: 'ok' | 'warn' | 'fail' | 'unknown';
  found: string | null;
  message: string;
}

export interface DomainHealthReport {
  domain: string;
  checkedAt: string;
  items: CheckItem[];
  overall: 'ok' | 'warn' | 'fail';
}

const DKIM_SELECTORS = [
  'qq', 'default', 's1', 's2', 'exmail', 'mail', 'k1', 'selector1', 'selector2', 'google',
];

async function resolveTxt(name: string): Promise<string[]> {
  try {
    const rows = await dns.resolveTxt(name);
    return rows.map((parts) => parts.join(''));
  } catch {
    return [];
  }
}

async function resolveMxHosts(name: string): Promise<string[]> {
  try {
    const rows = await dns.resolveMx(name);
    return rows.sort((a, b) => a.priority - b.priority).map((r) => r.exchange);
  } catch {
    return [];
  }
}

/** 检查单个发信域名 */
export async function checkDomainHealth(domainInput: string): Promise<DomainHealthReport> {
  const domain = (domainInput || '').trim().toLowerCase().replace(/^@/, '');
  const items: CheckItem[] = [];

  // 1) MX
  const mx = await resolveMxHosts(domain);
  items.push({
    key: 'mx',
    label: 'MX 记录',
    status: mx.length > 0 ? 'ok' : 'fail',
    found: mx.slice(0, 3).join(', ') || null,
    message: mx.length > 0
      ? `找到 ${mx.length} 条 MX（收信正常）`
      : '没有 MX 记录，域名无法收信——请检查域名解析',
  });

  // 2) SPF（根域 TXT 里找 v=spf1）
  const rootTxt = await resolveTxt(domain);
  const spf = rootTxt.find((t) => /^v=spf1\s/i.test(t)) ?? null;
  items.push({
    key: 'spf',
    label: 'SPF',
    status: spf ? 'ok' : 'fail',
    found: spf || null,
    message: spf
      ? (/include:spf\.mail\.qq\.com/i.test(spf)
          ? '包含腾讯企业邮，发信 IP 会通过校验'
          : 'SPF 存在，但不含你的发信服务商 include——确认服务商要求')
      : '缺少 SPF（TXT v=spf1 ...），Gmail/Yahoo/Microsoft 会拒收或进垃圾箱',
  });

  // 3) DMARC
  const dmarcTxt = await resolveTxt(`_dmarc.${domain}`);
  const dmarc = dmarcTxt.find((t) => /^v=DMARC1/i.test(t)) ?? null;
  const dmarcP = dmarc ? (/;\s*p=([a-z]+)/i.exec(dmarc)?.[1] ?? '').toLowerCase() : '';
  items.push({
    key: 'dmarc',
    label: 'DMARC',
    status: dmarc ? (dmarcP === 'reject' ? 'ok' : dmarcP === 'quarantine' ? 'ok' : 'warn') : 'fail',
    found: dmarc || null,
    message: !dmarc
      ? '缺少 DMARC（_dmarc TXT），bulk sender 必须配置'
      : dmarcP === 'none'
        ? 'p=none 观察模式——Gmail/Yahoo 允许，建议后续加 rua 收报告，稳定后升级 p=reject'
        : dmarcP === 'quarantine' || dmarcP === 'reject'
          ? `p=${dmarcP} 已启用强制策略，良好`
          : 'DMARC 存在但未识别 p 策略，请检查格式',
  });

  // 4) DKIM（探测常见 selector）
  let dkimFound: string | null = null;
  let dkimSelector = '';
  for (const sel of DKIM_SELECTORS) {
    const txt = await resolveTxt(`${sel}._domainkey.${domain}`);
    const rec = txt.find((t) => /v=DKIM1|k=rsa/i.test(t));
    if (rec) {
      dkimFound = rec;
      dkimSelector = sel;
      break;
    }
  }
  items.push({
    key: 'dkim',
    label: 'DKIM',
    status: dkimFound ? 'ok' : 'unknown',
    found: dkimFound ? `${dkimSelector}._domainkey: ${dkimFound.slice(0, 50)}...` : null,
    message: dkimFound
      ? `找到 selector=${dkimSelector}，签名密钥已发布`
      : '常见 selector 未找到 DKIM 记录。腾讯企业邮的 selector 由后台动态生成——'
        + '请在企微后台【协作→邮件→安全管理→DKIM验证】确认状态是否为"已验证"',
  });

  // 总体判定
  const hasFail = items.some((i) => i.status === 'fail');
  const hasWarn = items.some((i) => i.status === 'warn' || i.status === 'unknown');
  const overall = hasFail ? 'fail' : hasWarn ? 'warn' : 'ok';

  return { domain, checkedAt: new Date().toISOString(), items, overall };
}
