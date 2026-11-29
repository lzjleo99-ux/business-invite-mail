import { SuppressionService } from '@server/modules/unsubscribe/suppression.service';
import { Injectable, Inject, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '@lark-apaas/fullstack-nestjs-core';
import { eq, or, sql } from 'drizzle-orm';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { projects, restaurants } from '@server/database/schema';
import { MailService } from '@server/common/services/mail.service';
import { EmailHistoryService } from './email-history.service';
import { WeComNotifyService } from './wecom-notify.service';

export interface InboxPollResult {
  fetched: number;
  saved: number;
  lastUid: number;
  error?: string;
}

  /**
   * 收信（IMAP）后台自动抓取：
 * - 用设置里同一套账号（客户端专用密码对 SMTP/IMAP 通用），默认 imap.exmail.qq.com:993
 * - 轮询间隔 inbox_poll_seconds（默认 180s，最小 60s），只抓 uid 大于 inbox_last_uid 的新邮件
 * - mailparser 解析 RFC822，message_id 去重（已入库的跳过）
 * - 按发件地址匹配公司（email / websiteContactEmail），对不上的也留痕（company_id 为空）
 * - 任何失败只记日志，绝不影响主服务；启动路径零 DDL、零 IMAP 连接
 *   （列没建时 getImapSettings 返回默认值=未开启）
 */
@Injectable()
export class EmailInboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmailInboxService.name);
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly mail: MailService,
    private readonly history: EmailHistoryService,
    private readonly wecom: WeComNotifyService,
    private readonly suppression: SuppressionService,
  ) {}

  onModuleInit(): void {
    // 必须接 .catch：bootstrap 里任何拒绝（如读设置失败）若不接，Node 20 的默认
    // unhandled-rejections=throw 会直接崩进程——容器重启循环，整站 503。
    void this.bootstrap().catch((err: unknown) => {
      this.logger.warn(
        `收信轮询启动失败（不影响主服务）：${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 启动路径：只读设置，默认关闭时直接返回（零 DDL、零连接） */
  private async bootstrap(): Promise<void> {
    // 只要有任意用户开启了收取就走定时任务（各自用自己的配置）
    const accounts = await this.listPollAccounts();
    const imap = await this.mail.getImapSettings();
    if (accounts.length === 0 && !imap.inboxPollEnabled) return;
    const seconds = Math.max(60, imap.inboxPollSeconds || 180);
    this.logger.log(
      `收信轮询已启动：每 ${seconds}s 抓取一次新邮件（${accounts.length} 个邮箱独立收取）`,
    );
    this.timer = setInterval(() => {
      void this.pollAll().catch((err: unknown) => {
        this.logger.warn(`收信轮询异常（不影响主服务）：${err instanceof Error ? err.message : String(err)}`);
      });
    }, seconds * 1000);
    // 启动后先跑一次，别干等一个间隔
    void this.pollAll().catch(() => undefined);
  }

  /**
   * 轮询所有开启了收取的用户（每人用自己的 IMAP 配置）。
   * 单个用户失败只记录，不影响其他人。
   */
  async pollAll(): Promise<InboxPollResult> {
    const accounts = await this.listPollAccounts();
    const total: InboxPollResult = { fetched: 0, saved: 0, lastUid: 0 };
    const errors: string[] = [];
    for (const { userId, accountId } of accounts) {
      try {
        const r = await this.poll(userId, accountId);
        total.fetched += r.fetched;
        total.saved += r.saved;
        if (r.error) errors.push(r.error);
      } catch (err: unknown) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    return errors.length > 0 ? { ...total, error: errors.join('；') } : total;
  }

  /**
   * 当前开启了收取的账号（**每个邮箱各自轮询**）。
   * 之前只返回 user id，于是一个用户只轮一个默认邮箱；现在有多个邮箱时
   * 每个开了收取的都要轮，uid 水位也各自记在账号上。
   */
  private async listPollAccounts(): Promise<Array<{ userId: string; accountId: string }>> {
    try {
      await this.mail.ensureAccountsTable();
      const rows = (await this.db.execute(sql`
        SELECT owner_id AS "userId", id AS "accountId"
        FROM smtp_accounts
        WHERE inbox_poll_enabled = true AND owner_id IS NOT NULL
      `)) as unknown as Array<{ userId?: string; accountId?: string }>;
      return rows
        .map((r) => ({ userId: r.userId ?? '', accountId: r.accountId ?? '' }))
        .filter((r) => r.userId && r.accountId);
    } catch {
      return [];
    }
  }

  /** 设置保存后热更新轮询开关/间隔（任何失败都不能让设置保存接口 500） */
  async refreshSchedule(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      await this.bootstrap();
    } catch (err: unknown) {
      this.logger.warn(
        `刷新收信轮询失败（不影响主服务）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * 判断这封收信是不是退信/投递失败通知（而不是客户回复）。
   * 依据：发件人是标准退信地址，或主题命中各家 MTA 的失败通知标题。
   * 退信必须单独标记，否则所有 inbound 都被当成"收到回复"，统计和跟进都会错。
   */
  private isBounceMail(fromAddr: string, subject: string, headers: string): boolean {
    const from = fromAddr.toLowerCase();
    const subj = (subject || '').toLowerCase();
    // 发件人是退信专用地址
    if (
      from.startsWith('mailer-daemon') ||
      from.startsWith('postmaster') ||
      from.includes('mailer-daemon@') ||
      from === 'mail delivery subsystem'
    ) {
      return true;
    }
    // 主题命中常见 DSN/退信标题
    const bounceSubjects = [
      'undeliverable',
      'undelivered mail',
      'returned to sender',
      'returning message to sender',
      'mail delivery failed',
      'delivery status notification',
      'delivery failure',
      'failure notice',
      'returned mail',
      'message could not be delivered',
      'could not be delivered',
      'warning: could not send',
      '退信',
      '投递失败',
      '无法投递',
    ];
    if (bounceSubjects.some((k) => subj.includes(k))) return true;
    // RFC 3464 自动生成的退信（Content-Type: multipart/report; report-type=delivery-status）
    if (/report-type\s*=\s*delivery-status/i.test(headers)) return true;
    return false;
  }

  /**
   * 新回复的后续动作：自动星标 + 企业微信提醒。
   * 每一步都独立 try/catch：任何一步失败都不能影响收信入库（外层已入库完成）。
   */
  private async onReplyCaptured(
    companyId: string | null,
    fromAddr: string,
    subject: string,
    body: string,
    opts: {
      toAddr?: string | null;
      ccAddr?: string | null;
      receivedAt?: Date | string | null;
      historyId?: string | null;
      pollOwnerId?: string;
    } = {},
  ): Promise<void> {
    try {
      const cfg = await this.wecom.getConfig();
      if (companyId && cfg.autoStarOnReply) {
        await this.db
          .update(restaurants)
          .set({ isStarred: true, updatedAt: new Date() })
          .where(eq(restaurants.id, companyId));
        this.logger.log(`客户回复已自动加星标：${fromAddr}`);
      }
    } catch (err: unknown) {
      this.logger.warn(
        `自动加星标失败（不影响收信）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      const name =
        companyId
          ? (
              await this.db
                .select({ name: restaurants.name })
                .from(restaurants)
                .where(eq(restaurants.id, companyId))
                .limit(1)
            )[0]?.name ?? null
          : null;
      // 项目名：公司挂在哪个项目下（用于企微通知展示）
      let projectName: string | null = null;
      if (companyId) {
        try {
          const r = await this.db
            .select({ projectId: restaurants.projectId })
            .from(restaurants)
            .where(eq(restaurants.id, companyId))
            .limit(1);
          if (r[0]?.projectId) {
            const p = await this.db
              .select({ name: projects.name })
              .from(projects)
              .where(eq(projects.id, r[0].projectId))
              .limit(1);
            projectName = p[0]?.name ?? null;
          }
        } catch { /* 项目名查不到不影响通知 */ }
      }
      await this.wecom.notifyReply({
        companyName: name,
        fromAddr,
        toAddr: opts.toAddr,
        ccAddr: opts.ccAddr,
        subject,
        body,
        snippet: (body || '').replace(/\s+/g, ' ').trim(),
        receivedAt: opts.receivedAt,
        projectName,
        historyId: opts.historyId,
      });
    } catch (err: unknown) {
      this.logger.warn(
        `企微提醒失败（不影响收信）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 手动触发一次（设置页「立即收取」按钮） */
  async poll(userId?: string, accountId?: string): Promise<InboxPollResult> {
    if (this.polling) return { fetched: 0, saved: 0, lastUid: 0, error: '正在收取中' };
    this.polling = true;
    try {
      // userId 决定用哪一份 SMTP + IMAP 配置（每人独立）
      const s = await this.mail.getSettings(userId);
      if (!s || !s.host || !s.fromEmail) {
        return { fetched: 0, saved: 0, lastUid: 0, error: '发信服务未配置' };
      }
      if (!s.password) {
        return { fetched: 0, saved: 0, lastUid: 0, error: '未配置邮箱授权码' };
      }
      // IMAP 配置表在写/轮询路径补齐（请求期 DDL 已验证可行），失败就明说
      await this.mail.ensureInboxTable();
      const imap = accountId
        ? (await this.mail.getImapSettingsForAccount(accountId)) ??
          (await this.mail.getImapSettings(userId))
        : await this.mail.getImapSettings(userId);

      // IMAP 主机：优先设置里的 imap_host；否则按 SMTP 域名推导（smtp.exmail.qq.com → imap.exmail.qq.com）
      const imapHost =
        imap.imapHost?.trim() ||
        (s.host.trim().startsWith('smtp.')
          ? s.host.trim().replace(/^smtp\./i, 'imap.')
          : `imap.${s.host.trim()}`);
      const imapPort = imap.imapPort || 993;
      const imapSecure = imap.imapSecure !== false;
      const user = s.username?.trim() || s.fromEmail;

      const client = new ImapFlow({
        host: imapHost,
        port: imapPort,
        secure: imapSecure,
        auth: { user, pass: s.password },
        logger: false,
        tls: imapSecure ? { rejectUnauthorized: false } : undefined,
      });

      await client.connect();
      let fetched = 0;
      let saved = 0;
      let maxUid = imap.inboxLastUid || 0;
      try {
        const lock = await client.getMailboxLock('INBOX');
        try {
          const uids: number[] = await client.search(
            { uid: `${(imap.inboxLastUid || 0) + 1}:*` },
            { uid: true },
          );
          for (const uid of uids) {
            fetched += 1;
            if (uid > maxUid) maxUid = uid;
            try {
              const msg = await client.fetchOne(`${uid}`, { uid: true, source: true }, { uid: true });
              // 关键：邮件原始字节必须作为 Buffer 交给 mailparser，由它按
              // Content-Type 里的 charset（QQ/腾讯退信常是 GBK/GB2312/base64）
              // 正确解码。之前 .toString('utf8') 强制按 UTF-8 读 → 全部乱码。
              const source = msg.source ?? null;
              if (!source || source.length === 0) continue;
              const parsed = await simpleParser(source);
              const messageId = parsed.messageId?.trim() || null;
              const inReplyTo = parsed.inReplyTo?.trim() || null;
              const fromAddr = parsed.from?.value?.[0]?.address?.toLowerCase() ?? '';
              const toAddrs = (parsed.to?.value ?? [])
                .map((v) => v.address?.toLowerCase() ?? '')
                .filter(Boolean);
              // 抄送地址：项目归属判定要含 cc（收/发/抄送命中项目邮箱即归属）
              const ccAddrs = (parsed.cc?.value ?? [])
                .map((v) => v.address?.toLowerCase() ?? '')
                .filter(Boolean);
              if (!fromAddr) continue;

              // 按发件地址匹配公司（任意项目的邮箱列）
              const match = await this.db
                .select({ id: restaurants.id, projectId: restaurants.projectId })
                .from(restaurants)
                .where(
                  or(
                    sql`lower(${restaurants.email}) = ${fromAddr}`,
                    sql`lower(${restaurants.websiteContactEmail}) = ${fromAddr}`,
                  ),
                )
                .limit(1);

              const isBounce = this.isBounceMail(
                fromAddr,
                parsed.subject ?? '',
                typeof parsed.headers === 'string' ? parsed.headers : '',
              );

              const ok = await this.history.recordInbound({
                companyId: match[0]?.id ?? null,
                projectId: match[0]?.projectId ?? null,
                pollOwnerId: userId,
                fromAddr,
                toAddr: toAddrs[0] || s.fromEmail,
                ccAddr: ccAddrs.length > 0 ? ccAddrs.join(',') : null,
                subject: parsed.subject ?? '',
                // 退信通知常是 HTML-only（parsed.text 为空），导致 UI 里退信正文一片空白、
                // 也无法从正文提取被退回的收件人。用 HTML 剥标签兜底。
                bodyText: (parsed.text && parsed.text.trim())
                  ? parsed.text
                  : typeof parsed.html === 'string'
                    ? parsed.html
                        .replace(/<style[\s\S]*?<\/style>/gi, '')
                        .replace(/<br\s*\/?>/gi, '\n')
                        .replace(/<\/(p|div|tr)>/gi, '\n')
                        .replace(/<[^>]+>/g, '')
                        .replace(/&nbsp;/g, ' ')
                        .replace(/&amp;/g, '&')
                        .replace(/&lt;/g, '<')
                        .replace(/&gt;/g, '>')
                        .replace(/\n{3,}/g, '\n\n')
                        .trim()
                    : '',
                bodyHtml: typeof parsed.html === 'string' ? parsed.html : null,
                messageId,
                inReplyTo,
                receivedAt: parsed.date ?? new Date(),
                isBounce,
              });
              if (ok) {
                saved += 1;
                // 退信不是客户回复：不加星标、不推企微（免得把投递失败当好消息）
                if (!isBounce) {
                  await this.onReplyCaptured(
                    match[0]?.id ?? null,
                    fromAddr,
                    parsed.subject ?? '',
                    parsed.text ?? '',
                    {
                      toAddr: toAddrs[0] || s.fromEmail,
                      ccAddr: ccAddrs.length > 0 ? ccAddrs.join(',') : null,
                      receivedAt: parsed.date ?? new Date(),
                      historyId: undefined,
                      pollOwnerId: userId,
                    },
                  );
                } else {
                  // 硬退信自动进抑制名单：避免下次 Send all 又发给这个无效地址
                  // （Postmaster 评分核心指标：硬退信率必须低）。
                  // parseBounce 从正文提取真实失败收件人；仅抑制 5xx 永久退信，
                  // 软退信（邮箱满/临时故障）不抑制，保留重试机会。
                  try {
                    const text = `${parsed.subject ?? ''}\n${parsed.text ?? ''}\n${typeof parsed.html === 'string' ? parsed.html.replace(/<[^>]+>/g, ' ') : ''}`;
                    const info = this.history.parseBounce(text, parsed.subject ?? '', fromAddr);
                    const isHard = /\b5\.\d{1,3}\.\d{1,3}\b|550|554|user unknown|mailbox not found|does not exist/i.test(text);
                    if (info.failedAddress && isHard) {
                      await this.suppression.suppress(
                        info.failedAddress, 'bounce', '', 'auto-hard-bounce',
                      );
                      this.logger.log(`硬退信自动抑制：${info.failedAddress}`);
                    }
                  } catch (err: unknown) {
                    this.logger.warn(`硬退信抑制失败（不影响收信）：${err instanceof Error ? err.message : String(err)}`);
                  }
                  this.logger.log(`收到退信通知（不计为回复）：${fromAddr} | ${parsed.subject ?? ''}`);
                }
              }
            } catch (err: unknown) {
              this.logger.warn(
                `解析 uid=${uid} 邮件失败：${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        } finally {
          lock.release();
        }
      } finally {
        await client.logout().catch(() => undefined);
      }

      // 推进 uid 水位（即使部分解析失败也不重复抓）
      if (maxUid > (imap.inboxLastUid || 0)) {
        await this.mail.setInboxLastUid(maxUid, userId, accountId);
      }
      if (saved > 0) {
        this.logger.log(`收信轮询：抓取 ${fetched} 封，新入库 ${saved} 封（uid 水位 ${maxUid}）`);
      }
      return { fetched, saved, lastUid: maxUid };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`收信轮询失败：${msg.split('\n')[0]}`);
      return { fetched: 0, saved: 0, lastUid: 0, error: msg };
    } finally {
      this.polling = false;
    }
  }
}
