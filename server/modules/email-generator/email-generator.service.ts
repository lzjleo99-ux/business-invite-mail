import type { UserRole } from '@shared/api.interface';
import { makeUnsubscribeToken, buildUnsubscribeUrl } from '@server/modules/unsubscribe/unsubscribe-token';
import { SuppressionService } from '@server/modules/unsubscribe/suppression.service';
import { classifySendError } from '@server/common/providers/smtp-presets';
import { buildChatBody } from '@shared/model-catalog';
import { appendUnsubscribeFooter } from '@server/common/utils/eml-generator';
import { filterDeliverableEmails } from '@server/common/utils/email-validity';
import {
  resolveCountryLanguage,
  secondaryCountryLanguages,
  languageNameOf,
} from '@shared/country-languages';
import {
  Injectable,
  Inject,
  Logger,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import {
  DRIZZLE_DATABASE,
  type PostgresJsDatabase,
} from '@lark-apaas/fullstack-nestjs-core';
import { eq, and, isNotNull, inArray, asc, or, isNull, desc, sql } from 'drizzle-orm';
import axios from 'axios';
import {
  restaurants,
  modelConfig,
  projects, projectMeta,
  projectMaterials,
  senderConfig,
} from '@server/database/schema';
import { ensureOwnSenderRow } from '@server/modules/sender-config/sender-config.service';
import { SenderProfilesService } from '@server/modules/sender-profiles/sender-profiles.service';
import { runIdempotentMigration } from '@server/common/utils/ddl-runner';
import { postChatCompletions } from '@server/common/utils/ai-chat';
import { startServerBatch, tickServerBatch, finishServerBatch, getServerBatches, type ServerBatchProgress , beginServerBatchItem, getProcessedIds, claimResume, releaseResume, getFailedIds, isServerBatchCancelled, clearServerBatchCancel, cancelServerBatch, findServerBatchKey, getRetryableFailedIds, getRetryRound} from '@server/common/utils/server-batch';
import {
  companyContacts,
  emailAttachmentsTable,
  companySendOptionsTable,
} from '@server/database/schema';
import type {
  Company,
  CompanyStatus,
  GeneratedEmail,
  EmlDownloadResponse,
  WhatsAppInfo,
} from '@shared/api.interface';
import { generateEmlWithImages, type EmlInlineImage } from '../../common/utils/eml-generator';
import type { EmailImageCandidate } from '../projects/image-analysis.service';
import { ImageAnalysisService } from '../projects/image-analysis.service';
import { MaterialBlobService } from '../projects/material-blob.service';
import { MailService } from '@server/common/services/mail.service';
import { EmailHistoryService } from './email-history.service';

export interface BatchSendSummary {
  eligible: number;
  sent: number;
  failed: number;
  skippedNoEmail: number;
  skippedAlreadySent: number;
  errors: Array<{ name: string; error: string }>;
}

interface BilingualEmailResult {
  subjectLocal: string;
  bodyLocal: string;
  subjectEn: string;
  bodyEn: string;
  relevancePoints: string[];
}

interface BilingualWhatsAppResult {
  local: string;
  english: string;
}

@Injectable()
export class EmailGeneratorService {
  private readonly logger = new Logger(EmailGeneratorService.name);
  private readonly CONCURRENCY = 5;
  // TPK/GLM-5.2 是推理模型，重负载公司单条生成可能跑好几分钟；180s 会把这类判为
  // timeout of 180000ms exceeded 直接失败。放宽到 600s，最多重试 2 次（共 3 次尝试）。
  /**
   * 单次模型请求超时：3 分钟。
   * 实测 GLM-5.2 生成双语邮件耗时 75-136 秒；90 秒会误杀正常请求，
   * 10 分钟则让异常请求长期占住并发槽。内层 postChatCompletions 已负责
   * 503/429 的 3 秒退避重试（总上限 5 分钟），这里只管单次请求。
   */
  // 60s：正常 AI 邮件生成 10-40s，60s 足够；卡住时快速超时让串行批次继续走，
  // 不让一家拖垮整批（之前 180s×3 次重试 = 一家最坏卡 12 分钟）
  private readonly MODEL_TIMEOUT_MS = 120000;
  /**
   * 僵尸状态回收：generating / analyzing 是「进行中」标记，正常请求结束一定会落到
   * generated/analyzed/failed。但进程被重启（部署）、容器被杀、OOM 或前端刷新导致
   * 请求中途断掉时，catch 里的复位永远不执行，这些行就永久卡在进行中状态。
   * 后果很严重：客户端「一键生成全部」只圈 status='analyzed'，卡住的行既不在目标里、
   * 也不能手动重试，等于这家公司从此再也生成不出邮件（前端还会一直显示"生成中 0/3"）。
   * 所以读取时顺带把超过该时长的僵尸行复位回可重试状态。
   */
  private readonly ZOMBIE_TIMEOUT_MS = 5 * 60 * 1000;

  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly imageAnalysis: ImageAnalysisService,
    private readonly materialBlobs: MaterialBlobService,
    private readonly mailService: MailService,
    private readonly emailHistory: EmailHistoryService,
    private readonly senderProfiles: SenderProfilesService,
    private readonly suppression: SuppressionService,
  ) {}

  /**
   * 容器启动时复位所有卡住的 generating 行。
   * 部署/重启/崩溃会让正在生成的 AI 请求消失，留下永久 generating 的公司——
   * 这些公司既不会自动完成，也不会被「一键生成」选中，等于卡死。
   */
  async onModuleInit(): Promise<void> {
    const fixed = await this.recoverZombieGenerating();
    if (fixed > 0) this.logger.warn(`启动时复位 ${fixed} 条卡住的 generating 公司`);
  }

  /**
   * 把僵尸 generating / analyzing 行复位。
   * - generating → analyzed（可再生成）
   * - analyzing → 保持 analyzing 的语义是"待分析完成"，复位成 analyzed 会让用户以为已分析，
   *   但它其实没分析过；这里复位成 analyzed 是因为 analyzed 也能再次被「一键分析」以外
   *   的路径重跑，且 analyzed 的语义是"网站已分析过"。真正的僵尸 analyzing 来自
   *   website-analyzer，这里只处理 generating，避免跨模块语义猜测。
   */
  async recoverZombieGenerating(projectId?: string): Promise<number> {
    let fixed = 0;
    try {
      const cutoff = new Date(Date.now() - this.ZOMBIE_TIMEOUT_MS);
      const conditions = [
        eq(restaurants.status, 'generating' as CompanyStatus),
        sql`${restaurants.updatedAt} < ${cutoff}`,
      ];
      if (projectId) conditions.push(eq(restaurants.projectId, projectId));
      const stale = await this.db
        .select({ id: restaurants.id })
        .from(restaurants)
        .where(and(...conditions));
      if (stale.length > 0) {
        await this.db
          .update(restaurants)
          .set({ status: 'analyzed' as CompanyStatus })
          .where(
            inArray(
              restaurants.id,
              stale.map((r: { id: string }) => r.id),
            ),
          );
        this.logger.warn(
          `回收僵尸 generating 状态 ${stale.length} 条（超过 ${this.ZOMBIE_TIMEOUT_MS / 60000} 分钟未完成）`,
        );
        fixed += stale.length;
      }
    } catch (err: unknown) {
      // 回收失败绝不能影响主流程
      this.logger.warn(
        `回收僵尸 generating 状态失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      // 修复历史脏数据：无邮箱却被标成 generated 的行（单行「生成」绕过客户端过滤造成）。
      // 复位成 analyzed 让「已生成邮件」重新成为「有邮箱」的子集，两个数字不再打架。
      const noEmailGenerated = await this.db
        .select({ id: restaurants.id })
        .from(restaurants)
        .where(
          and(
            eq(restaurants.status, 'generated' as CompanyStatus),
            or(
              isNull(restaurants.email),
              eq(restaurants.email, ''),
            ),
            or(
              isNull(restaurants.websiteContactEmail),
              eq(restaurants.websiteContactEmail, ''),
            ),
            ...(projectId ? [eq(restaurants.projectId, projectId)] : []),
          ),
        );
      if (noEmailGenerated.length > 0) {
        await this.db
          .update(restaurants)
          .set({ status: 'analyzed' as CompanyStatus })
          .where(
            inArray(
              restaurants.id,
              noEmailGenerated.map((r: { id: string }) => r.id),
            ),
          );
        this.logger.warn(
          `复位无邮箱却已生成的公司 ${noEmailGenerated.length} 条（发不出去的死数据）`,
        );
        fixed += noEmailGenerated.length;
      }
    } catch (err: unknown) {
      this.logger.warn(
        `复位无邮箱已生成公司失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return fixed;
  }

  async generateEmail(companyId: string, userId: string): Promise<GeneratedEmail> {
    await this.assertCompanyAccess(companyId, userId);
    const company = await this.getCompanyById(companyId);
    if (!company) {
      throw new BadRequestException('公司不存在');
    }
    // 硬性不变量：没有收件人邮箱的公司一律不允许生成。
    // 之前只有客户端「一键生成全部」过滤了邮箱，服务端 generateEmail 没设防，
    // 于是单行「生成/重新生成」能把无邮箱公司标成 generated —— 造成「已生成邮件」数
    // 超过「有邮箱」数（如 26 > 25），而且这类邮件根本发不出去、纯烧 AI 额度。
    const recipient = (company.websiteContactEmail || company.email || '').trim();
    if (!recipient) {
      throw new BadRequestException('该公司没有邮箱地址，无法生成邮件（请先补全邮箱）');
    }

    await this.db
      .update(restaurants)
      // updatedAt 显式写入：_updated_at 没有自动更新触发器，不写的话僵尸回收永远判定不出超时
      .set({
        status: 'generating' as CompanyStatus,
        generateError: null,
        updatedAt: new Date(),
      })
      .where(eq(restaurants.id, companyId));

    try {
      const config = await this.getModelConfig(userId);
      const sender = await this.getSenderConfig(userId);
      const projectContext = await this.getProjectContext(company.projectId);
      // 发件人介绍：读默认/指定档案的开关与内容（生成时融入正文）
      let senderIntroEnabled = false;
      let senderIntroContent = '';
      if (userId) {
        try {
          const profile = await this.senderProfiles.resolveForSend(userId, undefined);
          if (profile?.introEnabled && profile.introContent?.trim()) {
            senderIntroEnabled = true;
            senderIntroContent = profile.introContent.trim().slice(0, 1200);
          }
        } catch (err: unknown) {
          this.logger.warn(
            `读取发件人介绍失败（忽略）：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // 图片候选：项目素材里的图片 + AI 视觉描述（缓存），供模型挑选贴合正文的图。
      // 无图/无描述时为空数组，prompt 不出现图片段。
      let emailImages: EmailImageCandidate[] = [];
      if (company.projectId) {
        try {
          emailImages = await this.imageAnalysis.getEmailImageCandidates(
            company.projectId,
            userId,
          );
        } catch (err: unknown) {
          this.logger.warn(
            `获取图片候选失败（邮件不带图继续）: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // 设置里的「邮件语言」此前存了但生成从未读它（一直是装饰品）——
      // 现在真正接入：指定语言优先，否则跟随公司国家官方语言。
      const languageCode = this.resolveGenerationLanguage(
        config.emailLanguage,
        company.country,
      );

      const result = await this.callBilingualEmailModel({
        company,
        projectContext,
        sender,
        languageCode,
        config,
        images: emailImages,
        senderIntro: senderIntroEnabled ? senderIntroContent : null,
        userId,
      });

      await this.db
        .update(restaurants)
        .set({
          emailSubject: result.subjectEn,
          emailBody: result.bodyEn,
          emailSubjectLocal: result.subjectLocal,
          emailBodyLocal: result.bodyLocal,
          emailLanguage: languageCode,
          status: 'generated' as CompanyStatus,
          generateError: null,
        })
        .where(eq(restaurants.id, companyId));

      return {
        subject: result.subjectEn,
        body: result.bodyEn,
        subjectLocal: result.subjectLocal,
        bodyLocal: result.bodyLocal,
        languageCode,
        summary: result.bodyEn.slice(0, 200),
      };
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      await this.db
        .update(restaurants)
        .set({
          status: 'analyzed' as CompanyStatus,
          generateError: errorMessage,
        })
        .where(eq(restaurants.id, companyId));
      throw new BadRequestException(errorMessage);
    }
  }

  async batchGenerate(
    companyIds: string[] | undefined,
    projectId: string | undefined,
    userId: string,
    /** 生成范围：not_generated=已分析未生成；generated=已生成（重跑）；all=两者+进行中 */
    scope?: 'not_generated' | 'generated' | 'all',
  ): Promise<{ total: number }> {
    let targetIds: string[];

    // 先回收僵尸状态：否则卡在 generating 的公司永远进不了 targetIds（下文只选 analyzed），
    // 重跑多少次都救不回来。
    await this.recoverZombieGenerating(projectId);

    // 归属过滤：只允许操作**自己项目**下的公司。此前 companyIds/projectId 分支
    // 都不校验归属，任何登录用户传别人的公司 id 就能把用自己身份写的落款
    // 写进别人的数据（跨用户串扰）。join projects.ownerId 一次堵死。
    const ownFilter = and(
      eq(projects.ownerId, userId),
    );

    if (companyIds && companyIds.length > 0) {
      const rows = await this.db
        .select({ id: restaurants.id })
        .from(restaurants)
        .innerJoin(projects, eq(projects.id, restaurants.projectId))
        .where(and(inArray(restaurants.id, companyIds), ownFilter));
      const found = new Set(rows.map((r: { id: string }) => r.id));
      // 传入的 id 里有不属于自己的：直接报错，让调用方知道传错了
      const foreign = companyIds.filter((id) => !found.has(id));
      if (foreign.length > 0) {
        throw new BadRequestException(
          `${foreign.length} 家公司不属于你的项目，已拒绝生成（数据隔离）`,
        );
      }
      targetIds = rows.map((r: { id: string }) => r.id);
    } else if (projectId) {
      const statuses: CompanyStatus[] =
        scope === 'generated' ? ['generated' as CompanyStatus]
        : scope === 'all' ? ['analyzed', 'generating', 'generated'] as CompanyStatus[]
        : ['analyzed' as CompanyStatus];
      const rows = await this.db
        .select({ id: restaurants.id })
        .from(restaurants)
        .innerJoin(projects, eq(projects.id, restaurants.projectId))
        .where(
          and(
            eq(restaurants.projectId, projectId),
            ownFilter,
            inArray(restaurants.status, statuses),
            // 有收件人才生成：websiteContactEmail 优先，导入邮箱兜底
            or(
              isNotNull(restaurants.websiteContactEmail),
              isNotNull(restaurants.email),
            ),
          ),
        );
      targetIds = rows.map((r: { id: string }) => r.id);
    } else {
      targetIds = [];
    }

    const total = targetIds.length;
    // 服务端后台执行 + 进度跟踪：断网/关页不再中断批量
    const key = `generate:${userId}:${projectId ?? 'selected'}`;
    startServerBatch(key, 'generate', userId, projectId ?? null, total, targetIds);
    // 注意：不在主链无条件 finishServerBatch——processBatch 内部若有临时失败项
    // 会调度自动重试并重新打开批次，主链提前结束会让 UI 闪一下"完成"又变"重试中"。
    void this.processBatch(targetIds, userId, key).then(() => {
      const pendingRetry = getRetryableFailedIds(key).length > 0 && getRetryRound(key) === 0;
      if (!pendingRetry) finishServerBatch(key);
    });
    return { total };
  }
  /** 查询该用户某项目的批量生成进度（前端轮询用） */

  /**
   * 停止批量任务：标记取消（运行中的循环下一轮退出）+ 回收卡在
   * generating 的僵尸公司（否则它们永远进不了下一次批量）。
   */
  async stopBatch(
    kind: 'analyze' | 'generate' | 'send',
    userId: string,
    projectId: string | null,
  ): Promise<{ stopped: boolean; recovered: number }> {
    const key = findServerBatchKey(userId, projectId, kind);
    if (!key) return { stopped: false, recovered: 0 };
    const stopped = cancelServerBatch(key);
    // 回收僵尸：把该项目里卡在 generating 的公司改回可处理状态
    const conditions = [
      eq(restaurants.status, 'generating' as CompanyStatus),
    ];
    if (projectId) conditions.push(eq(restaurants.projectId, projectId));
    const stale = await this.db
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(and(...conditions));
    if (stale.length > 0) {
      await this.db
        .update(restaurants)
        .set({ status: 'analyzed' as CompanyStatus })
        .where(inArray(restaurants.id, stale.map((r: { id: string }) => r.id)));
    }
    this.logger.warn(
      `批量已停止 ${key}：回收僵尸 ${stale.length} 条（generating → analyzed）`,
    );
    return { stopped, recovered: stale.length };
  }

  getGenerateBatchStatuses(userId: string, projectId: string | null): ServerBatchProgress[] {
    const list = getServerBatches(userId, projectId, 'generate');
    // 断点续跑：容器重启后进度从 DB 恢复，但任务未在跑——这里惰性重启，
    // 跳过 processedIds 里已完成的公司，绝不重复跑、也不丢进度。
    for (const b of list) {
      if (!b.finishedAt && claimResume(b.key)) {
        void (async () => {
          try {
            const done = getProcessedIds(b.key);
            // 只续跑有完整 targets 的新批次；老批次（升级前启动）没有 targets，
            // 无法安全重建原范围——不自动续跑以免误跑历史数据，进度仍显示。
            if (b.targets.length === 0) {
              this.logger.warn(
                `批量 ${b.key} 缺少目标列表，跳过自动续跑（请重新触发一次，新批次会断点续跑）`,
              );
              finishServerBatch(b.key);
              return;
            }
            const failed = getFailedIds(b.key);
            // 失败过的这轮不再重试（避免反复烧 token）；用户可用行内按钮单独重试
            const remaining = b.targets.filter((id) => !done.has(id) && !failed.has(id));
            this.logger.warn(
              `断点续跑 ${b.key}: 已完成 ${done.size} 条，剩余 ${remaining.length} 条`,
            );
            await this.processBatch(remaining, b.userId, b.key);
            finishServerBatch(b.key);
          } catch (err: unknown) {
            this.logger.error(
              `断点续跑失败 ${b.key}: ${err instanceof Error ? err.message : String(err)}`,
            );
          } finally {
            releaseResume(b.key);
          }
        })();
      }
    }
    return list;
  }

  async getEml(companyId: string, userId?: string): Promise<EmlDownloadResponse> {
    if (userId) await this.assertCompanyAccess(companyId, userId);
    const company = await this.getCompanyById(companyId);
    if (!company) {
      throw new BadRequestException('公司不存在');
    }
    if (!company.emailSubject || !company.emailBody) {
      throw new BadRequestException('邮件尚未生成');
    }

    const toEmail = company.websiteContactEmail || company.email || '';
    const sender = await this.getSenderConfig(userId);
    // From 必须用配置里的发件邮箱。
    // 之前这里是 `${senderName} <${senderName.toLowerCase()...}@example.com>`——
    // 一个写死的假地址。用户下载 .eml 用自己的客户端发出去时，收件人看到的
    // 发件人是 name@example.com，回信也回不到真实邮箱，而且很难查出原因。
    const smtp = await this.mailService.getSettings(userId);
    const fromEmail = (smtp?.fromEmail || '').trim();
    const fromName = sender.senderName || smtp?.fromName?.trim() || '';
    const fromLine = fromEmail
      ? `${fromName} <${fromEmail}>`
      : fromName;

    const inlineImages = await this.collectInlineImages(company.emailBody);

    const emlContent = generateEmlWithImages(
      toEmail,
      company.emailSubject,
      company.emailBody,
      fromLine,
      inlineImages,
      // 下载的 .eml 与实际发送保持一致，也带退订头（用户用自己的客户端发时同样合规）
      toEmail.includes('@')
        ? { unsubscribeUrl: buildUnsubscribeUrl(makeUnsubscribeToken(toEmail)) }
        : undefined,
    );

    const safeName = company.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 50);
    return {
      emlContent,
      fileName: `${safeName}_email.eml`,
    };
  }

  /** 正文里的 [[IMG:<materialId>]] 标记 → 可内嵌的图片资源；取不到字节的自动跳过。 */
  private async collectInlineImages(body: string): Promise<EmlInlineImage[]> {
    const inlineImages: EmlInlineImage[] = [];
    const markerIds = new Set<string>();
    for (const m of body.matchAll(/\[\[IMG:([^\]\n]+)\]\]/g)) {
      markerIds.add(m[1].trim());
    }
    // 编辑器插入的真实图片元素：<img data-material-id="ID">（宽度由用户设定）
    for (const m of body.matchAll(/data-material-id="([^"]+)"/g)) {
      markerIds.add(m[1].trim());
    }
    for (const materialId of markerIds) {
      const metaRows = await this.db
        .select({ fileName: projectMaterials.fileName })
        .from(projectMaterials)
        .where(eq(projectMaterials.id, materialId))
        .limit(1);
      if (metaRows.length === 0) continue;
      const blob = await this.materialBlobs.load(materialId);
      if (!blob || !/^image\//.test(blob.contentType)) continue;
      inlineImages.push({
        materialId,
        contentId: `img-${materialId}@bid`,
        fileName: metaRows[0].fileName,
        contentType: blob.contentType,
        data: blob.data,
      });
    }
    return inlineImages;
  }

  /**
   * 双语邮件取发送版本。
   * - lang='local'：优先本地语言（收件人母语转化率最高），缺本地版回退英文
   * - lang='en'：强制英文版
   */
  private pickEmailVersion(
    company: typeof restaurants.$inferSelect,
    lang: 'local' | 'en' = 'local',
  ): {
    subject: string;
    body: string;
  } {
    const hasLocal = !!(company.emailSubjectLocal && company.emailBodyLocal);
    if (lang === 'en' || !hasLocal) {
      return { subject: company.emailSubject ?? '', body: company.emailBody ?? '' };
    }
    return {
      subject: company.emailSubjectLocal as string,
      body: company.emailBodyLocal as string,
    };
  }

  /** 组装 BD 群发邮件的原始报文（multipart/related + CID 内嵌图），From 用 SMTP 配置的发件邮箱。 */
  private async buildCampaignRaw(
    company: typeof restaurants.$inferSelect,
    lang: 'local' | 'en' = 'local',
    /** 指定发信账号（多邮箱后缀） */
    accountId?: string,
    /** 当前用户：决定用谁的发件人签名 */
    userId?: string,
    /** 指定发信人档案（多身份）；空 = 用户默认档案 */
    profileId?: string | null,
  ): Promise<{
    raw: string;
    to: string;
    cc: string[];
    bcc: string[];
    from: string;
    subject: string;
    accountId?: string;
  }> {
    const { subject, body: rawBody } = this.pickEmailVersion(company, lang);
    const to = (company.websiteContactEmail || company.email || '').trim();
    // Gmail/Yahoo bulk sender 规则：正文也必须有明显退订入口（邮件头不能替代）。
    // 生成带签名 token 的退订 URL，按正文形态附加退订行；下载 .eml 与实际发送一致。
    const unsubUrl = to.includes('@')
      ? buildUnsubscribeUrl(makeUnsubscribeToken(to))
      : '';
    const body = unsubUrl ? appendUnsubscribeFooter(rawBody, unsubUrl) : rawBody;
    const inlineImages = await this.collectInlineImages(body);

    // 多账号：指定了发信账号就用它的地址/显示名，否则回退全局配置
    const acct = accountId ? await this.mailService.getAccountForSend(accountId) : null;
    if (accountId && !acct) {
      // 不能静默继续：否则会用默认/旧账号发出，客户看到意外发件人且事后查不出来
      throw new BadRequestException(
        `发信账号不存在（id=${accountId}），可能已被删除。请在设置里重新选择。`,
      );
    }
    const smtp = await this.mailService.getSettings(userId);
    const sender = await this.getSenderConfig(userId);
    const fromName = acct?.fromName?.trim() || smtp?.fromName?.trim() || sender.senderName;
    const fromEmail = (acct?.email || smtp?.fromEmail || '').trim();
    const fromLine = fromEmail
      ? `${fromName} <${fromEmail}>`
      : `${fromName} <${fromName.toLowerCase().replace(/\s+/g, '.')}@example.com>`;

    // 多发信人档案：选中的身份（或用户默认）提供富签名（HTML）+ 身份图片（CID 内嵌）。
    // 签名在发送时拼装——改签名立刻对所有后续发送生效，无需重新生成邮件。
    let signatureHtml = '';
    let signatureText = '';
    if (userId) {
      try {
        const profile = await this.senderProfiles.resolveForSend(userId, profileId);
        if (profile?.signatureHtml?.trim()) {
          signatureHtml = profile.signatureHtml;
          signatureText = String(signatureHtml)
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/p>/gi, '\n')
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
          // 签名里的档案图片 → 内嵌（URL 改写成 cid:）
          for (const imageId of this.senderProfiles.extractImageIds(signatureHtml)) {
            const img = await this.senderProfiles.getImageBytes(null, imageId);
            if (!img || !/^image\//.test(img.mime)) continue;
            const contentId = `sig-${imageId}@bid`;
            inlineImages.push({
              materialId: `sig:${imageId}`,
              contentId,
              fileName: img.filename,
              contentType: img.mime,
              data: img.bytes,
            });
            signatureHtml = signatureHtml.replaceAll(
              `/api/sender-profiles/images/${imageId}`,
              `cid:${contentId}`,
            );
          }
        }
      } catch (err: unknown) {
        this.logger.warn(
          `发信人档案解析失败（按无签名继续）: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 每公司附件（compose 里上传的）随邮件发出
    const attachments = await this.listCompanyAttachments(company.id);

    // CC/BCC（compose 页设置的每公司发送选项）
    let cc: string[] = [];
    let bcc: string[] = [];
    if (userId) {
      try {
        const optRows = await this.db
          .select({ cc: companySendOptionsTable.ccAddr, bcc: companySendOptionsTable.bccAddr })
          .from(companySendOptionsTable)
          .where(eq(companySendOptionsTable.companyId, company.id))
          .limit(1);
        cc = (optRows[0]?.cc || '').split(',').map((x) => x.trim()).filter(Boolean);
        bcc = (optRows[0]?.bcc || '').split(',').map((x) => x.trim()).filter(Boolean);
      } catch (err: unknown) {
        this.logger.warn(
          `读取 CC/BCC 失败（按无抄送继续）: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const raw = generateEmlWithImages(to, subject, body, fromLine, inlineImages, {
      signatureHtml,
      signatureText,
      attachments,
      cc,
      bcc,
      // 每封按收件人生成不可伪造的退订 token（CAN-SPAM/GDPR + RFC 8058）
      unsubscribeUrl: unsubUrl || undefined,
    });
    // envelope.from 用 SMTP 发件地址（服务器必须以该地址登录），回退到配置里的登录账号
    return {
      raw,
      to,
      cc,
      bcc,
      from: fromEmail || smtp?.username?.trim() || '',
      subject,
      accountId: acct?.id,
    };
  }

  /** 诊断辅助：生成 raw 的前 20 行 + 合规自检结果（不发送） */
  async debugRawForCompany(
    companyId: string,
    userId: string,
  ): Promise<{ headers: string[]; issues: string[] }> {
    const company = await this.getCompanyById(companyId);
    if (!company) throw new BadRequestException('公司不存在');
    const { raw } = await this.buildCampaignRaw(company, 'local', undefined, userId);
    const { validateRawEmail } = await import('@server/common/utils/eml-generator');
    return {
      headers: raw.split(/\r?\n/).slice(0, 14),
      issues: validateRawEmail(raw),
    };
  }

  /** 上传每公司邮件附件（compose 里选文件） */
  async addCompanyAttachment(
    companyId: string,
    userId: string,
    filename: string,
    mime: string,
    bytes: Buffer,
  ): Promise<{ id: string; filename: string; mime: string; size: number }> {
    await this.assertCompanyAccess(companyId, userId);
    await this.ensureAttachmentsTable();
    const inserted = await this.db
      .insert(emailAttachmentsTable)
      .values({
        companyId,
        ownerId: userId,
        filename: filename.slice(0, 255),
        mime: (mime || 'application/octet-stream').slice(0, 100),
        bytes,
      })
      .returning({ id: emailAttachmentsTable.id });
    return { id: inserted[0].id, filename, mime, size: bytes.length };
  }

  /** 附件元数据列表（含归属校验） */
  async listCompanyAttachmentMeta(
    companyId: string,
    userId: string,
  ): Promise<Array<{ id: string; filename: string; mime: string; size: number }>> {
    await this.assertCompanyAccess(companyId, userId);
    await this.ensureAttachmentsTable();
    const rows = await this.db
      .select({
        id: emailAttachmentsTable.id,
        filename: emailAttachmentsTable.filename,
        mime: emailAttachmentsTable.mime,
        size: sql<number>`octet_length(${emailAttachmentsTable.bytes})`,
      })
      .from(emailAttachmentsTable)
      .where(eq(emailAttachmentsTable.companyId, companyId))
      .orderBy(asc(emailAttachmentsTable.createdAt));
    return rows.map((r) => ({ ...r, size: Number(r.size) }));
  }

  async deleteCompanyAttachment(attachmentId: string, userId: string): Promise<void> {
    await this.ensureAttachmentsTable();
    // 归属校验：附件的公司必须属于调用者的项目
    const rows = await this.db
      .select({ id: emailAttachmentsTable.id })
      .from(emailAttachmentsTable)
      .innerJoin(restaurants, eq(restaurants.id, emailAttachmentsTable.companyId))
      .innerJoin(projects, eq(projects.id, restaurants.projectId))
      .where(
        and(
          eq(emailAttachmentsTable.id, attachmentId),
          eq(projects.ownerId, userId),
        ),
      )
      .limit(1);
    if (rows.length === 0) throw new BadRequestException('附件不存在或无权访问');
    await this.db
      .delete(emailAttachmentsTable)
      .where(eq(emailAttachmentsTable.id, attachmentId));
  }

  /** 取公司可用的手机号（号码检测用；优先主号） */
  async getCompanyPhoneForCheck(
    companyId: string,
    userId: string,
  ): Promise<string | null> {
    await this.assertCompanyAccess(companyId, userId);
    const rows = await this.db
      .select({ value: companyContacts.value, isPrimary: companyContacts.isPrimary })
      .from(companyContacts)
      .where(
        and(
          eq(companyContacts.companyId, companyId),
          eq(companyContacts.type, 'phone'),
        ),
      );
    if (rows.length === 0) {
      // 兜底：公司表上的电话字段
      const company = await this.getCompanyById(companyId);
      const phone = company?.phone?.trim();
      return phone || null;
    }
    const primary = rows.find((r) => r.isPrimary) ?? rows[0];
    return primary.value || null;
  }

  /** compose 页读写 CC/BCC */
  async getCompanySendOptions(
    companyId: string,
    userId: string,
  ): Promise<{ cc: string; bcc: string }> {
    await this.assertCompanyAccess(companyId, userId);
    await this.ensureSendOptionsTable();
    const rows = await this.db
      .select({ cc: companySendOptionsTable.ccAddr, bcc: companySendOptionsTable.bccAddr })
      .from(companySendOptionsTable)
      .where(eq(companySendOptionsTable.companyId, companyId))
      .limit(1);
    return { cc: rows[0]?.cc ?? '', bcc: rows[0]?.bcc ?? '' };
  }

  async saveCompanySendOptions(
    companyId: string,
    userId: string,
    data: { cc: string; bcc: string },
  ): Promise<void> {
    await this.assertCompanyAccess(companyId, userId);
    // 服务端也要校验：前端 chip 组件会校验，但直接调 API / 旧客户端可能写入
    // 非法地址，发信时 SMTP 才报错甚至静默丢弃，排查困难。
    const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
    const validateAddresses = (raw: string, label: string): void => {
      const list = String(raw || '')
        .split(/[,;]/)
        .map((x) => x.trim())
        .filter(Boolean);
      if (list.length > 20) {
        throw new BadRequestException(`${label} 最多支持 20 个地址`);
      }
      for (const addr of list) {
        if (!EMAIL_RE.test(addr)) {
          throw new BadRequestException(`${label} 地址格式不正确：${addr}`);
        }
      }
    };
    validateAddresses(data.cc, 'CC');
    validateAddresses(data.bcc, 'BCC');
    await this.ensureSendOptionsTable();
    await this.db
      .insert(companySendOptionsTable)
      .values({
        companyId,
        ccAddr: data.cc.slice(0, 500),
        bccAddr: data.bcc.slice(0, 500),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: companySendOptionsTable.companyId,
        set: {
          ccAddr: data.cc.slice(0, 500),
          bccAddr: data.bcc.slice(0, 500),
          updatedAt: new Date(),
        },
      });
  }

  private sendOptionsTablePromise?: Promise<void>;

  private ensureSendOptionsTable(): Promise<void> {
    if (!this.sendOptionsTablePromise) {
      this.sendOptionsTablePromise = runIdempotentMigration(
        this.db,
        'company_send_options 建表迁移',
        async (run) => {
          await run(`CREATE TABLE IF NOT EXISTS company_send_options (
            company_id uuid PRIMARY KEY REFERENCES restaurants(id) ON DELETE CASCADE,
            cc_addr    varchar(500),
            bcc_addr   varchar(500),
            _updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
          )`);
          try {
            await run(`GRANT ALL PRIVILEGES ON TABLE company_send_options TO anon_, authenticated_, service_role_`);
          } catch { /* 非自建环境忽略 */ }
        },
      )
        .then(() => undefined)
        .catch((err: unknown) => {
          this.sendOptionsTablePromise = undefined;
          throw err;
        });
    }
    return this.sendOptionsTablePromise;
  }

  private attachmentsTablePromise?: Promise<void>;

  /** 每公司附件表（自建，运行时身份建表即拥有） */
  private ensureAttachmentsTable(): Promise<void> {
    if (!this.attachmentsTablePromise) {
      this.attachmentsTablePromise = runIdempotentMigration(
        this.db,
        'email_attachments 建表迁移',
        async (run) => {
          await run(`CREATE TABLE IF NOT EXISTS email_attachments (
            id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            company_id  uuid REFERENCES restaurants(id) ON DELETE CASCADE,
            owner_id    text NOT NULL,
            filename    varchar(255) NOT NULL,
            mime        varchar(100) NOT NULL DEFAULT 'application/octet-stream',
            bytes       bytea NOT NULL,
            _created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
          )`);
          // 修补：首版建表漏了 id 列（已存在的表补列，空表可直接加主键）
          await run(`ALTER TABLE email_attachments ADD COLUMN IF NOT EXISTS id uuid`);
          await run(`UPDATE email_attachments SET id = gen_random_uuid() WHERE id IS NULL`);
          await run(`ALTER TABLE email_attachments ALTER COLUMN id SET DEFAULT gen_random_uuid()`);
          // 加主键前先看有没有（Postgres 一张表只能有一个主键，重复加会报
          // 42P10 multiple_primary_keys——之前只捕获 duplicate_object，导致
          // 每次容器重启迁移都失败 → 附件上传 500）
          await run(`DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint
              WHERE conrelid = 'email_attachments'::regclass AND contype = 'p'
            ) THEN
              ALTER TABLE email_attachments ADD PRIMARY KEY (id);
            END IF;
          EXCEPTION WHEN others THEN NULL; END $$;`);
          await run(`CREATE INDEX IF NOT EXISTS idx_email_attachments_company
            ON email_attachments (company_id, _created_at)`);
          try {
            await run(`GRANT ALL PRIVILEGES ON TABLE email_attachments TO anon_, authenticated_, service_role_`);
          } catch { /* 非自建环境忽略 */ }
        },
      )
        .then(() => undefined)
        .catch((err: unknown) => {
          this.attachmentsTablePromise = undefined;
          throw err;
        });
    }
    return this.attachmentsTablePromise;
  }

  private async listCompanyAttachments(
    companyId: string,
  ): Promise<Array<{ filename: string; mime: string; bytes: Buffer }>> {
    try {
      const rows = await this.db
        .select({
          filename: emailAttachmentsTable.filename,
          mime: emailAttachmentsTable.mime,
          bytes: emailAttachmentsTable.bytes,
        })
        .from(emailAttachmentsTable)
        .where(eq(emailAttachmentsTable.companyId, companyId))
        .orderBy(asc(emailAttachmentsTable.createdAt));
      return rows;
    } catch (err: unknown) {
      this.logger.warn(
        `读取邮件附件失败（按无附件继续）: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * 单公司直发：把已生成的邮件经 SMTP 发给该公司（自动收件人/主题/内嵌图）。
   * 成功后标记 contactStatus.emailContactedAt。
   */
  /**
   * 邮件回复：按往来记录 id 找原邮件，生成 Re: 主题 + 引用原文模板，
   * 用调用者自己的 SMTP 发出（支持附件），并回写一条 outbound 往来。
   * 与现有「打开邮件 → 阅读 → 回复」的邮件客户端体验一致（参考 RainLoop / Gmail）。
   */
  async replyToHistory(
    historyId: string,
    input: { body: string; subject?: string; to?: string; cc?: string; accountId?: string },
    user: { userId: string; role: string },
  ): Promise<{ to: string; subject: string; messageId: string | null }> {
    // 读取原邮件（getDetail 内含归属鉴权，防跨用户回复）
    const original = await this.emailHistory.getDetail(historyId, {
      userId: user.userId,
      role: user.role as UserRole,
    });
    if (!original) throw new NotFoundException('邮件记录不存在或无权访问');
    if (original.status === 'bounce') {
      throw new BadRequestException('退信通知不能回复');
    }

    const to = (input.to || original.fromAddr || '').trim();
    if (!to) throw new BadRequestException('原邮件没有发件人地址，无法回复');
    const baseSubject = (original.subject || '').replace(/^((re|fw|fwd):\s*)+/i, '').trim();
    const subject = (input.subject || `Re: ${baseSubject || '(no subject)'}`).trim();
    const body = (input.body || '').trim();
    if (!body) throw new BadRequestException('回复正文不能为空');

    // 字段处理：收件人回填原发件人；发件邮箱取调用者自己的账号（不回退部署者全局配置）
    const cfg = await this.mailService.getSettings(user.userId);
    const fromAddr = (cfg?.fromEmail || '').trim();
    if (!fromAddr) throw new BadRequestException('尚未配置发信邮箱，请在设置里添加');

    // 附件：复用「每公司附件表」中调用者已上传的文件
    const attachments: Array<{ filename: string; content: Buffer; contentType: string }> = [];
    if (original.companyId) {
      await this.ensureAttachmentsTable();
      const rows = (await this.db
        .select()
        .from(emailAttachmentsTable)
        .where(
          and(
            eq(emailAttachmentsTable.companyId, original.companyId),
            eq(emailAttachmentsTable.ownerId, user.userId),
          ),
        )) as Array<{ filename: string; mime: string; bytes: Buffer }>;
      for (const r of rows) {
        attachments.push({ filename: r.filename, content: r.bytes, contentType: r.mime });
      }
    }

    // 正文：前端编辑器已预填「新回复 + 引用原文」且用户可自行编辑全部内容，
    // 所以服务端不再追加引用（否则原文会出现两遍）。
    const text = body;
    const html = `<div style="white-space:pre-wrap">${this.escapeHtml(body)}</div>`;

    // nodemailer sendMail 原生支持 attachments；accountId 显式指定发信账号
    const sender = await this.mailService.resolveSender(
      input.accountId, undefined, user.userId, user.role,
    );
    const messageId = await sender.transporter.sendMail({
      from: sender.fromName ? `"${sender.fromName}" <${sender.email}>` : sender.email,
      to,
      cc: input.cc || undefined,
      subject,
      text,
      html,
      attachments,
      // 线程化：回信带 In-Reply-To / References，客户端能归到同一会话
      inReplyTo: original.messageId || undefined,
      reference: original.messageId || undefined,
    } as Parameters<typeof sender.transporter.sendMail>[0]).then((info) => (info as { messageId?: string }).messageId ?? null);

    await this.emailHistory.recordOutbound({
      companyId: original.companyId ?? null,
      projectId: original.projectId ?? null,
      fromAddr,
      toAddr: to,
      subject,
      bodyText: text,
      messageId,
      status: 'sent',
    });
    return { to, subject, messageId };
  }

  private escapeHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  async sendCompanyEmail(
    companyId: string,
    lang: 'local' | 'en' = 'local',
    accountId?: string,
    userId?: string,
    profileId?: string | null,
    /** 调用者角色：super_admin 可代用团队发信账号 */
    callerRole?: string,
  ): Promise<{
    to: string; subject: string }> {
    if (userId) await this.assertCompanyAccess(companyId, userId);
    const company = await this.getCompanyById(companyId);
    if (!company) {
      throw new BadRequestException('公司不存在');
    }
    if (!company.emailSubject && !company.emailSubjectLocal) {
      throw new BadRequestException('邮件尚未生成，请先生成邮件');
    }
    const to = (company.websiteContactEmail || company.email || '').trim();
    if (!to) {
      throw new BadRequestException('该公司没有邮箱地址，无法发送');
    }
    // CAN-SPAM/GDPR：该邮箱已退订则拒绝发送（单封路径）
    if (await this.suppression.isSuppressed(to)) {
      throw new BadRequestException('该邮箱已退订，不能再次发送');
    }

    const { raw, to: recipient, cc: ccList, bcc: bccList, subject, from, accountId: acctId } =
      await this.buildCampaignRaw(company, lang, accountId, userId, profileId);
    try {
      const { messageId } = await this.mailService.sendRaw(
        raw,
        { from, to: [recipient, ...ccList, ...bccList] },
        acctId,
        userId,
        callerRole,
      );
      await this.emailHistory.recordOutbound({
        companyId: company.id,
        projectId: company.projectId,
        fromAddr: from,
        toAddr: recipient,
        subject,
        bodyText: company.emailBodyLocal || company.emailBody || '',
        messageId,
        status: 'sent',
      });
      await this.markEmailContacted(company.id);
      return { to: recipient, subject };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.emailHistory.recordOutbound({
        companyId: company.id,
        projectId: company.projectId,
        fromAddr: from,
        toAddr: recipient,
        subject,
        bodyText: company.emailBodyLocal || company.emailBody || '',
        status: 'failed',
        error: msg.slice(0, 500),
      });
      throw err;
    }
  }

  /**
   * 一键发送：项目内所有「已生成邮件 + 有邮箱 + 未发送过」的公司逐家经 SMTP 发出。
   * 无邮箱/已发送的自动跳过并在结果里报数；单项失败不中断整批。
   */
  async batchSendProjectEmails(
    projectId: string,
    user: { userId: string; role: UserRole },
    lang: 'local' | 'en' = 'local',
    langOverrides: Record<string, 'local' | 'en'> = {},
    /** 只发这些公司；为空 = 整个项目 */
    params: { companyIds?: string[]; accountId?: string; profileId?: string | null } = {},
  ): Promise<BatchSendSummary> {
    /** 该公司实际发哪一版：优先用用户在该行的预览选择（保证所见即所发），否则用批量默认值 */
    const langFor = (id: string): 'local' | 'en' => langOverrides[id] ?? lang;
    // 发信用谁的 SMTP（每用户独立）
    const senderUserId = user.userId;
    if (user.role !== 'admin') {
      const owned = await this.db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, projectId), eq(projects.ownerId, user.userId)))
        .limit(1);
      if (owned.length === 0) {
        throw new BadRequestException('项目不存在或无权访问');
      }
    }

    // companyIds 非空 = 只发工作台里勾选的这些公司（用户要求"只针对本页已选中的信息"）；
    // 为空 = 整个项目（原行为，保留给"不勾选直接点一键发送"的场景）。
    const companyIds = (params.companyIds ?? []).filter(Boolean);
    const companies = await this.db
      .select()
      .from(restaurants)
      .where(
        companyIds.length > 0
          ? and(eq(restaurants.projectId, projectId), inArray(restaurants.id, companyIds))
          : eq(restaurants.projectId, projectId),
      );

    const summary: BatchSendSummary = {
      eligible: 0,
      sent: 0,
      failed: 0,
      skippedNoEmail: 0,
      skippedAlreadySent: 0,
      errors: [],
    };

    const eligible: Array<typeof restaurants.$inferSelect> = [];
    for (const c of companies) {
      const recipient = (c.websiteContactEmail || c.email || '').trim();
      const contactedAt =
        (c.contactStatus as { emailContactedAt?: string } | null)?.emailContactedAt;
      if (c.status !== 'generated') continue; // 未生成的不发
      if (!recipient) {
        summary.skippedNoEmail += 1;
        continue;
      }
      // 占位符/示例邮箱不发（之前有 4 封发到 [email protected] 直接失败）
      if (/^\[email|@example\.(com|org|net)$|@localhost|noreply@|no-reply@/i.test(recipient)) {
        summary.skippedNoEmail += 1;
        continue;
      }
      // 已经联系过的绝不重发：手动标记过，或有成功发信/收到回复的往来记录。
      // 注意：发送**失败**的记录不算"已联系"——它只是诊断用的，必须还能重试。
      if (contactedAt || (await this.emailHistory.hasCorrespondence(c.id))) {
        summary.skippedAlreadySent += 1;
        continue;
      }
      eligible.push(c);
    }
    // 退订抑制名单（CAN-SPAM/GDPR）：一次性查完，已退订的绝不发送。
    let suppressSet: Set<string>;
    try {
      suppressSet = await this.suppression.filterSuppressed(
        eligible.map((c) => (c.websiteContactEmail || c.email || '').trim()),
      );
    } catch (err: unknown) {
      throw new BadRequestException(
        `退订名单查询失败（发送已中止）: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const notSuppressed = eligible.filter((c) => {
      const addr = (c.websiteContactEmail || c.email || '').trim().toLowerCase();
      if (suppressSet.has(addr)) {
        summary.skippedAlreadySent += 1; // 归入跳过（不新增 summary 字段，兼容前端）
        return false;
      }
      return true;
    });
    // 发信前域名有效性检查：无 MX/A 记录的域名直接跳过，不浪费一次 SMTP 往返，
    // 更重要的是避免制造硬退信（Gmail/Yahoo 的 Postmaster 评分核心指标）。
    // 域名级 DNS 结果缓存 6h，批量并发 8，1355 封也只多几秒。
    const { valid: validAddrs } = await filterDeliverableEmails(
      notSuppressed.map((c) => (c.websiteContactEmail || c.email || '').trim().toLowerCase()),
    );
    const validSet = new Set(validAddrs);
    const allowed = notSuppressed.filter((c) => {
      const addr = (c.websiteContactEmail || c.email || '').trim().toLowerCase();
      if (!validSet.has(addr)) {
        summary.skippedNoEmail += 1; // 无有效域名，归入"无邮箱"
        return false;
      }
      return true;
    });
    eligible.length = 0;
    eligible.push(...allowed);
    summary.eligible = eligible.length;

    // 服务端后台执行（同步长请求会被网关超时掐断 → 500「服务器内部错误」）。
    // 每封之间随机 sleep 3~5 秒，模仿人工，降低被反垃圾风控的概率。
    const effectTargetIds = eligible.map((c) => c.id);
    const key = `send:${user.userId}:${projectId}`;
    try {
      startServerBatch(key, 'send', user.userId, projectId, effectTargetIds.length, effectTargetIds);
    } catch (err: unknown) {
      throw new BadRequestException(
        `启动后台发送任务失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    void this.processSendBatch(
      eligible,
      user,
      langFor,
      params,
      key,
    ).then(() => finishServerBatch(key));
    // 立即返回：真正的进度走 send-batch-status 轮询
    return summary;
  }

  /** 后台批量发送：单线程顺序 + 每封随机 3~5 秒（模仿人工） */
  private async processSendBatch(
    eligible: Array<typeof restaurants.$inferSelect>,
    user: { userId: string; role: UserRole },
    langFor: (id: string) => 'local' | 'en',
    params: { companyIds?: string[]; accountId?: string; profileId?: string | null },
    key: string,
  ): Promise<void> {
    for (const company of eligible) {
      if (isServerBatchCancelled(key)) {
        this.logger.warn(`批量发送 ${key} 已被用户停止`);
        break;
      }
      beginServerBatchItem(key, company.id);
      try {
        const { raw, to, cc: ccList, bcc: bccList, from, subject, accountId: acctId } =
          await this.buildCampaignRaw(
            company,
            langFor(company.id),
            params.accountId,
            user.userId,
            params.profileId,
          );
        const { messageId } = await this.mailService.sendRaw(
          raw,
          { from, to: [to, ...ccList, ...bccList] },
          acctId,
          user.userId,
          user.role,
        );
        await this.emailHistory.recordOutbound({
          companyId: company.id,
          projectId: company.projectId,
          fromAddr: from,
          toAddr: to,
          subject,
          bodyText: company.emailBodyLocal || company.emailBody || '',
          messageId,
          status: 'sent',
        });
        await this.markEmailContacted(company.id);
        tickServerBatch(key, true, company.id);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const classified = classifySendError(msg);
        this.logger.warn(`批量发送失败 ${company.name} [${classified.category}]: ${msg.split('\n')[0]}`);
        tickServerBatch(key, false, company.id, msg);
        try {
          const { to, from, subject } = await this.buildCampaignRaw(
            company,
            langFor(company.id),
            params.accountId,
            user.userId,
            params.profileId,
          );
          await this.emailHistory.recordOutbound({
            companyId: company.id,
            projectId: company.projectId,
            fromAddr: from,
            toAddr: to,
            subject,
            bodyText: company.emailBodyLocal || company.emailBody || '',
            status: 'failed',
            // 附可操作提示：内容审核/认证/频率/网络的根因不同，用户需要知道该怎么做
            error: classified.hint
              ? `${msg.slice(0, 300)}\n[诊断] ${classified.hint}`
              : msg.slice(0, 500),
          });
        } catch {
          // 记录失败不阻断
        }
        // 关键：失败也标记"已处理"，否则下次 Send all 会反复重发同一批失败邮件。
        // 反复重发相同内容会触发腾讯企业邮的"群发垃圾内容"内容指纹，越试越被拦。
        // 需要重试的公司在工作台手动重置联系状态后再单独勾选发送。
        await this.markEmailContacted(company.id);
      }
      // 模仿人工：每封后随机等 3~5 秒（最后一封不必等）
      if (company !== eligible[eligible.length - 1]) {
        const delay = 3000 + Math.floor(Math.random() * 2001);
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /** 查询某用户某项目的批量发送进度（前端轮询） */
  async getSendBatchStatuses(
    userId: string,
    projectId: string | null,
  ): Promise<ServerBatchProgress[]> {
    return getServerBatches(userId, projectId, 'send');
  }

  /** 发送成功后标记「已邮件联系」（与手动标记同字段）。 */
  private async markEmailContacted(companyId: string): Promise<void> {
    const rows = await this.db
      .select({ contactStatus: restaurants.contactStatus })
      .from(restaurants)
      .where(eq(restaurants.id, companyId))
      .limit(1);
    if (rows.length === 0) return;
    const current =
      (rows[0].contactStatus as { emailContactedAt?: string } | null) ?? {};
    await this.db
      .update(restaurants)
      .set({
        contactStatus: { ...current, emailContactedAt: new Date().toISOString() },
      })
      .where(eq(restaurants.id, companyId));
  }

  async getWhatsAppInfo(companyId: string, userId?: string): Promise<WhatsAppInfo> {
    if (userId) await this.assertCompanyAccess(companyId, userId);
    const company = await this.getCompanyById(companyId);
    if (!company) {
      throw new BadRequestException('公司不存在');
    }

    const savedPhone = company.whatsappPhone ?? null;
    const savedMessage = company.whatsappMessage ?? null;
    const savedMessageLocal = company.whatsappMessageLocal ?? null;
    const savedLanguage = company.emailLanguage ?? null;

    if (savedPhone && savedMessage) {
      return {
        available: true,
        internationalPhone: savedPhone,
        messageText: savedMessage,
        messageTextLocal: savedMessageLocal,
        languageCode: savedLanguage,
      };
    }

    const phone = company.websiteContactPhone || company.phone;
    if (!phone) {
      return {
        available: false,
        internationalPhone: null,
        messageText: null,
        messageTextLocal: null,
        languageCode: null,
      };
    }

    const internationalPhone = this.normalizePhone(phone, company.country);
    if (!internationalPhone) {
      return {
        available: false,
        internationalPhone: null,
        messageText: null,
        messageTextLocal: null,
        languageCode: null,
      };
    }

    const messageText = savedMessage || this.buildWhatsAppMessage(company);
    return {
      available: true,
      internationalPhone,
      messageText,
      messageTextLocal: null,
      languageCode: null,
    };
  }

  async generateWhatsAppForCompany(companyId: string, userId: string): Promise<WhatsAppInfo> {
    await this.assertCompanyAccess(companyId, userId);
    const company = await this.getCompanyById(companyId);
    if (!company) {
      throw new BadRequestException('公司不存在');
    }

    const phone = company.websiteContactPhone || company.phone;
    if (!phone) {
      throw new BadRequestException('公司没有可用的电话号码');
    }

    const internationalPhone = this.normalizePhone(phone, company.country);
    if (!internationalPhone) {
      throw new BadRequestException('电话号码无法格式化为国际号码');
    }

    const config = await this.getModelConfig(userId);
    const sender = await this.getSenderConfig(userId);
    const projectContext = await this.getProjectContext(company.projectId);

    const languageCode = this.getLocalLanguageCode(company.country);

    const result = await this.callWhatsAppModel({
      company,
      projectContext,
      sender,
      config,
      languageCode,
      // 同邮件生成：落款邮箱必须取调用者自己的 SMTP（漏传会写到部署者全局配置）
      userId,
    });

    await this.db
      .update(restaurants)
      .set({
        whatsappPhone: internationalPhone,
        whatsappMessage: result.english,
        whatsappMessageLocal: result.local,
        emailLanguage: languageCode,
      } as Partial<typeof restaurants.$inferInsert>)
      .where(eq(restaurants.id, companyId));

    return {
      available: true,
      internationalPhone,
      messageText: result.english,
      messageTextLocal: result.local,
      languageCode,
    };
  }

  async batchPrepareWhatsApp(projectId: string, userId: string): Promise<{ total: number }> {
    const rows = await this.db
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(
        and(
          eq(restaurants.projectId, projectId),
          sql`(phone IS NOT NULL AND phone != '' OR website_contact_phone IS NOT NULL AND website_contact_phone != '')`,
        ),
      );
    const targetIds = rows.map((r: { id: string }) => r.id);
    const total = targetIds.length;
    void this.processBatchWhatsApp(targetIds, userId);
    return { total };
  }

  async getCompose(companyId: string, userId?: string): Promise<{
    recipientEmail: string | null;
    subject: string;
    body: string;
    subjectLocal: string | null;
    bodyLocal: string | null;
    languageCode: string | null;
    companyName: string;
  }> {
    if (userId) await this.assertCompanyAccess(companyId, userId);
    const company = await this.getCompanyById(companyId);
    if (!company) {
      throw new BadRequestException('公司不存在');
    }

    const recipientEmail =
      company.websiteContactEmail || company.email || null;

    return {
      recipientEmail,
      subject: company.emailSubject || '',
      body: company.emailBody || '',
      subjectLocal: company.emailSubjectLocal || null,
      bodyLocal: company.emailBodyLocal || null,
      languageCode: company.emailLanguage || null,
      companyName: company.name,
    };
  }

  async saveCompose(
    companyId: string,
    userId: string | undefined,
    data: {
      subject: string;
      body: string;
      subjectLocal?: string;
      bodyLocal?: string;
      language: string;
    },
  ): Promise<void> {
    if (userId) await this.assertCompanyAccess(companyId, userId);
    const company = await this.getCompanyById(companyId);
    if (!company) {
      throw new BadRequestException('公司不存在');
    }

    await this.db
      .update(restaurants)
      .set({
        emailSubject: data.subject,
        emailBody: data.body,
        emailSubjectLocal: data.subjectLocal ?? null,
        emailBodyLocal: data.bodyLocal ?? null,
        emailLanguage: data.language,
      })
      .where(eq(restaurants.id, companyId));
  }

  private async processBatchWhatsApp(ids: string[], userId: string): Promise<void> {
    for (let i = 0; i < ids.length; i += this.CONCURRENCY) {
      const chunk = ids.slice(i, i + this.CONCURRENCY);
      await Promise.all(
        chunk.map((id: string) =>
          this.generateWhatsAppForCompany(id, userId).catch((err: unknown) => {
            this.logger.error(
              `生成 WhatsApp 消息失败 ${id}`,
              err instanceof Error ? err.stack : String(err),
            );
          }),
        ),
      );
    }
  }

  private async processBatch(ids: string[], userId: string, batchKey?: string): Promise<void> {
    // 2026-12-02：严格串行——一次只发一个 AI 请求，成功（或重试耗尽）才处理下一家。
    // 之前 6/2 并发都会把中转压垮（惊群：多 worker 同时重试 → 连接被 reset，
    // 3 成功 13 失败）。串行 + 单家内重试是唯一稳定的方式；用户明确要求"成功后
    // 再开始下一个"，不设并发、不设固定时间间隔。
    // 重新触发时清除旧的停止标记
    if (batchKey) clearServerBatchCancel(batchKey);

    // 永久失败（key/额度/模型错误）重试无意义，直接跳过；暂时性失败才重试。
    const PERMANENT = /余额不足|额度|API Key|无效|模型名称|HTTP 401|HTTP 402|HTTP 403|HTTP 404/;
    const MAX_RETRIES = 1; // 单家最多重试 1 次：中转不稳时重试 3 次只会把整批拖到几小时，
    // 失败的公司留给僵尸回收/用户单独重试，不让一家拖垮 14 家
    let tripped = false;

    for (const id of ids) {
      if (tripped) break;
      // 用户点了「停止」：立即退出
      if (batchKey && isServerBatchCancelled(batchKey)) {
        this.logger.warn(`批量 ${batchKey} 已被用户停止，剩余任务不再执行`);
        break;
      }
      if (batchKey && getProcessedIds(batchKey).has(id)) continue; // 断点续跑：已完成

      let lastErr: unknown = null;
      let ok = false;
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
        if (batchKey && isServerBatchCancelled(batchKey)) break;
        if (attempt > 0) {
          // 重试前等待（递增 + 抖动），让中转有恢复窗口；不设固定统一时间
          const wait = 2000 * attempt + Math.floor(Math.random() * 1500);
          await new Promise<void>((r) => setTimeout(r, wait));
        }
        try {
          if (attempt === 0 && batchKey) beginServerBatchItem(batchKey, id);
          await this.generateEmail(id, userId);
          ok = true;
          lastErr = null;
          break; // 成功 → 才进入下一家
        } catch (err: unknown) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          // 永久错误立即停止重试这一家
          if (PERMANENT.test(msg)) break;
          // 最后一次重试也失败 → 记失败，继续下一家（不让整批卡死）
          if (attempt === MAX_RETRIES) {
            this.logger.error(`生成邮件失败 ${id}（重试 ${MAX_RETRIES} 次后）`, msg);
          } else {
            this.logger.warn(`生成邮件失败 ${id}（第 ${attempt + 1}/${MAX_RETRIES} 次重试）：${msg.split('\n')[0]}`);
          }
        }
      }

      if (ok) {
        if (batchKey) tickServerBatch(batchKey, true, id);
      } else {
        const msg = lastErr instanceof Error ? lastErr.message : String(lastErr ?? '未知错误');
        if (batchKey) tickServerBatch(batchKey, false, id, msg);
        // 永久错误（key/额度）继续下一家也没意义——整批熔断
        if (PERMANENT.test(msg)) {
          tripped = true;
          if (batchKey) finishServerBatch(batchKey);
          this.logger.error(`遇到永久错误，整批停止：${msg}`);
        }
      }
    }

    // 逐家串行 + 单家最多 3 次重试已在新逻辑里完成。
    // 不再做整批自动重试：那会 void 异步递归调用 processBatch，与串行语义冲突，
    // 且重置计数让 UI 闪烁。仍失败的公司在报告里列出，用户可单独重试。
  }

  private async getCompanyById(id: string): Promise<typeof restaurants.$inferSelect | null> {
    const rows = await this.db
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, id));
    return rows[0] ?? null;
  }

  /**
   * 多租户 IDOR 防护：公司必须挂在**调用者自己的项目**下。
   * 之前 generate/send/eml/whatsapp/compose 拿着 companyId 直接查
   * restaurants（不 join projects.ownerId），任何登录用户传别人的
   * companyId 就能读资料、下载完整邮件 .eml、甚至以对方身份发信。
   */
  private async assertCompanyAccess(
    companyId: string,
    userId?: string,
  ): Promise<void> {
    // 无登录上下文（服务端内部流程）不做用户校验；HTTP 路径一律带 user
    if (!userId) return;
    const rows = await this.db
      .select({ id: restaurants.id })
      .from(restaurants)
      .innerJoin(projects, eq(projects.id, restaurants.projectId))
      .where(and(eq(restaurants.id, companyId), eq(projects.ownerId, userId)))
      .limit(1);
    if (rows.length === 0) {
      throw new BadRequestException('公司不存在或无权访问');
    }
  }

  private async getProjectContext(
    projectId: string | null,
  ): Promise<{ project: { name: string; description: string; website: string | null } | null; materials: string[] }> {
    if (!projectId) {
      return { project: null, materials: [] };
    }

    const projectRows = await this.db
      .select({
        name: projects.name,
        description: projects.description,
        website: projectMeta.website,
      })
      .from(projects)
      .leftJoin(projectMeta, eq(projectMeta.projectId, projects.id))
      .where(eq(projects.id, projectId))
      .limit(1);

    const materialRows = await this.db
      .select({
        fileName: projectMaterials.fileName,
        fileType: projectMaterials.fileType,
        contentSummary: projectMaterials.contentSummary,
        parsedContent: projectMaterials.parsedContent,
      })
      .from(projectMaterials)
      .where(eq(projectMaterials.projectId, projectId))
      .orderBy(asc(projectMaterials.sortOrder));

    const materials = materialRows
      .map((m) => {
        const summary = m.parsedContent
          ? m.parsedContent.slice(0, 800)
          : m.contentSummary ?? '';
        return summary ? `[${m.fileName}]\n${summary}` : '';
      })
      .filter(Boolean);

    return {
      project: projectRows[0] ?? null,
      materials,
    };
  }

  /**
   * 发件人签名：优先取当前用户的（每人一份），没有则回退全局行，
   * 都没有就用内置默认值。之前这里是 limit 1 全局取，改签名会覆盖所有人。
   */
  /**
   * 生成邮件用的发件人身份：**只读当前用户自己的档案**（GitHub 资料式隔离）。
   * 没有就播种一份（从无主行找回/复制），绝不拿别人的签名发给客户。
   */
  private async getSenderConfig(userId?: string) {
    if (!userId) {
      const rows = await this.db
        .select()
        .from(senderConfig)
        .where(isNull(senderConfig.createdBy))
        .orderBy(desc(senderConfig.createdAt))
        .limit(1);
      if (rows[0]) return rows[0];
      return {
        senderName: 'Zijian Lang',
        senderTitle: 'Global Sourcing Specialist',
        personalStory:
          '曾在英国 Cranfield University（位于米尔顿凯恩斯 Milton Keynes 附近）留学，对英国市场有深厚感情和深入了解，也因此更加珍惜每一次与英国企业合作的机会。',
      };
    }
    return ensureOwnSenderRow(this.db, userId);
  }

  private getLocalLanguageCode(country: string | null): string {
    // 195 国官方语言表（含中文国名/本地语名/常见别名）。
    // 查不到兜底英语——老代码只有 10 个硬编码国家，其余全错推英语。
    return resolveCountryLanguage(country)?.code ?? 'en';
  }

  /**
   * 生成语言的三层决策：
   * 1. 用户在设置里指定了具体语言（serbian/english/chinese）→ 用它
   * 2. 「跟随对应国家官方语言」（country）或默认 auto → 按公司国家解析
   * 3. 解析不出（国家名怪异/为空）→ 兜底英语
   * 次要官方语言（如瑞士的法/意）会写进提示词，供模型自行决定是否兼顾。
   */
  private resolveGenerationLanguage(
    setting: string | null | undefined,
    country: string | null,
  ): string {
    if (setting === 'serbian') return 'sr';
    if (setting === 'english') return 'en';
    if (setting === 'chinese') return 'zh';
    // auto / country / 未设置：跟随公司国家的官方语言
    return this.getLocalLanguageCode(country);
  }

  private getLanguageName(code: string): string {
    return languageNameOf(code);
  }

  /** 次要官方语言名列表（提示词用），如瑞士 → ['French','Italian'] */
  private getSecondaryLanguageNames(country: string | null): string[] {
    return secondaryCountryLanguages(country).map((l) => l.name);
  }

  private isUKCompany(country: string | null): boolean {
    const c = (country || '').toLowerCase().trim();
    return (
      c.includes('uk') ||
      c.includes('england') ||
      c.includes('united kingdom') ||
      c.includes('britain') ||
      c.includes('scotland') ||
      c.includes('wales')
    );
  }

  /**
   * 通用：从模型响应里取文本正文。
   * 推理模型（Qwen3.6/GLM-5.2/DeepSeek-R1 等）常把内容放在 reasoning_content，
   * content 为空或只有片段；聚合中转也可能返回 markdown 代码块包裹的 JSON。
   * 这里兜底：reasoning_content → content，并剥掉 ```json ... ``` 围栏。
   */
  private extractModelContent(message: Record<string, unknown> | undefined): string {
    if (!message) return '';
    const pick = (v: unknown): string =>
      typeof v === 'string' ? v : Array.isArray(v) ? v.map(pick).join('') : '';
    const direct = pick(message.content);
    if (direct.trim()) return this.stripCodeFence(direct);
    const reasoning = pick(message.reasoning_content) || pick(message.reasoning);
    if (reasoning.trim()) {
      // reasoning 里通常是思考过程，但有些中转把最终答案也放这里——尝试抽取 JSON
      return this.stripCodeFence(reasoning);
    }
    return '';
  }

  /** 剥掉 ```json / ``` 围栏；没有围栏原样返回 */
  private stripCodeFence(text: string): string {
    const t = text.trim();
    const m = t.match(/^```(?:json|JSON)?\s*([\s\S]*?)\s*```$/);
    return m ? m[1].trim() : t;
  }

  private async callBilingualEmailModel(params: {
    company: typeof restaurants.$inferSelect;
    projectContext: { project: { name: string; description: string; website: string | null } | null; materials: string[] };
    sender: { senderName: string; senderTitle: string | null; personalStory: string | null };
    languageCode: string;
    config: {
      apiBaseUrl: string;
      apiKey: string;
      modelName: string;
      temperature: number | null;
    };
    images: EmailImageCandidate[];
    /** 发件人介绍（档案开关开启时传入）：AI 会按收件公司定制并融入正文 */
    senderIntro?: string | null;
    /** 当前用户：决定发件邮箱取谁的 SMTP */
    userId?: string;
  }): Promise<BilingualEmailResult> {
    const { company, projectContext, sender, languageCode, config, images, userId, senderIntro } = params;
    const callBilingualStart = Date.now();

    // 签名要带联系方式：发件邮箱取 SMTP 配置（设置页「发件人邮箱」），就是客户回信时看到的地址
    let senderEmail = '';
    try {
      const smtpCfg = await this.mailService.getSettings(userId);
      senderEmail = (smtpCfg?.fromEmail || '').trim();
    } catch {
      senderEmail = '';
    }

    // 图片别名映射：prompt 里只出现 IMG-1..N（短、好抄），返回后映射回真实
    // materialId —— 模型抄长 UUID 很容易抄错一位，别名化是防幻觉的关键。
    const aliasMap = new Map<string, string>();
    images.forEach((img, i) => aliasMap.set(String(i + 1), img.materialId));

    // 必要图片必须包含（位置/顺序由 AI 按内容决定）；非必要图片按需选用（上限 2）
    const essentialCount = images.filter((img) => img.isEssential).length;
    const imagesSection = images.length > 0
      ? `\n## AVAILABLE PRODUCT IMAGES\n`
      + (essentialCount > 0
        ? `ESSENTIAL IMAGES: IMG-${images.map((img, i) => (img.isEssential ? i + 1 : null)).filter(Boolean).join(', IMG-')} — you MUST embed ${essentialCount > 1 ? 'ALL of them' : 'it'} into EACH version of the email. You decide the best position and order for each one based on the email content. This requirement overrides any other image rule.\n\n`
        : '')
      + `OPTIONAL IMAGES (all non-essential ones): You may embed up to 2 of them into EACH version of the email — but ONLY where the image genuinely supports the point that email is making. Match by content: compare each image's description with the single alignment point and the concrete details of the email (industry, product, scene). An image that is merely from the same industry but shows something the email never mentions is a WRONG choice — do not use it. If no image truly fits, embed none. Never embed an image just because it exists.\n\n`
      + `To embed an image, put this exact marker on its own line at the exact spot the image should appear:\n`
      + `[[IMG:1]]\n`
      + `On the NEXT line, write a short caption for it — one plain sentence in the same language as that email version, describing what the picture shows in the context of the email. No brackets, no "Caption:" prefix.\n\n`
      + `Images (alias — essential? — description):\n`
      + images.map((img, i) => `- IMG-${i + 1}: ${img.isEssential ? 'ESSENTIAL — ' : ''}${img.description} (file: ${img.fileName})`).join('\n')
      : '';

    const langName = this.getLanguageName(languageCode);
    const isUK = this.isUKCompany(company.country);
    // 多官方语言国家（瑞士/比利时/印度/南非…）：告诉模型主语言之外还有哪些可接受
    const secondaryNames = this.getSecondaryLanguageNames(company.country);
    const secondaryNote = secondaryNames.length
      ? ` Other official languages widely used for business there: ${secondaryNames.join(', ')}. ${langName} remains the primary choice.`
      : '';

    const systemPrompt = `You are a thoughtful business development professional writing highly personalized cold outreach emails. Your top priority is genuine relevance — not quantity of selling points.

CORE RULES (non-negotiable):
1. Pick ONE single most relevant alignment point between the recipient company and what we offer. Build the entire email around that one point. A second point is allowed ONLY if it directly reinforces the first, not if it introduces a separate angle.
2. The outer envelope is fixed (salutation → body → closing + signature, see rule 5), but the BODY must not feel templated. Every email has a different first substantive sentence, different paragraph flow, different closing line. Some open with a direct observation, some with a question, some lead with context. Never follow a fixed 4-paragraph formula.
3. Vary sentence length. Mix short punchy sentences with longer explanatory ones. Occasional very short (3-8 word) sentences are encouraged — real people write that way.
4. No marketing buzzwords. Absolutely no: "best-in-class", "win-win", "revolutionary", "cutting-edge", "game-changing", "synergize", "leverage", "disrupt", "state-of-the-art". Use plain, credible language instead.
5. FORMATTING IS NOT OPTIONAL — every version MUST be a properly formatted business email:
   a. BEGIN with a salutation on its own line, in the language of that version, addressed to the recipient ("Dear [Name]," / "Dear Purchasing Team," / "Poštovani," / "Sehr geehrte Damen und Herren,"). Never begin with the first content sentence.
   b. Then, in short paragraphs separated by blank lines, deliver the substance. This part stays varied and non-templated.
   c. END with a closing line ("Best regards," / "Kind regards," / "Srdačan pozdrav," / "Mit freundlichen Grüßen,"), then the sender's full name on its own line, then the sender's job title on its own line, then the sender's email address on its own line.
   d. No headings, no bullet lists, no numbered lists, no markdown, no bold or italic markers. Plain paragraphs only.
6. No generic openers AFTER the salutation. Never write "I hope this email finds you well", "Hope you're doing well", "I trust you're having a great week", or any variation. The salutation is the formality; the first sentence after it must be the actual reason you're writing.
7. No fabricated facts. No made-up compliments about how "impressive" their company is. Only reference what you can verify from the provided data.
8. Length: 110-180 words total, including salutation and signature. Not shorter, not longer.
9. Tone: professional but human. Write like a real person who's done their homework and genuinely thinks there might be a fit. Not like a sales script.
10. CTA: exactly one, at the end of the body (before the closing), phrased as a concrete, low-pressure next step.
11. Subject line: short (under 50 chars), specific to this company. No clickbait. Mention their company name or one specific detail.
12. Generate TWO complete, standalone versions: one in the local language, one in English. Both follow all the same rules.
13. Output ONLY valid JSON. No markdown, no commentary.
14. ANTI-MARKETING (critical): Do NOT stack value claims ("reduce risks", "improve outcomes", "ensure quality", "avoid costly mistakes", "trusted/vetted suppliers"). State what you do ONCE in plain words. No "AI-powered", "platform", or product name repeated — mention a product name at most once, or not at all.
15. CTA: NEVER use "schedule a call", "Would you be open to a conversation", "I'd like to discuss", or "brief call". End with a simple, genuine question ("Is this something you handle in-house?", "Worth a short reply?", "Who handles sourcing at your end?"). No meeting-booking language.
16. OPENERS: do NOT start with "I saw that", "I noticed your company", "Your focus on". Vary: start with a throwaway context line, a specific industry detail, or a plain "Quick note —". The first substantive sentence must differ across emails.
17. LENGTH: 90-140 words total. Bulk-email content filters flag long, promotional, template-like messages. Short and specific passes more often.`;

    const companyInfo = this.buildCompanyInfo(company);
    const projectInfo = this.buildProjectInfo(projectContext);
    const cityName = this.extractCityFallback(company);
    const seed = this.hashSeed(company.id);

    const ukNote = isUK && sender.personalStory
      ? `UK company note: You may naturally weave in one brief Cranfield University reference if it flows genuinely — the sender studied there. Keep it one short clause, not a paragraph. Never forced.`
      : `Do NOT mention Cranfield, UK study abroad, or any personal background story. No personal anecdotes at all.`;

    // 2026-11-27：降低营销特征（应对腾讯企业邮 550 inappropriate content 内容指纹）。
    // 之前 Style 3 "Lead with the value proposition" 直接产出广告腔；现在全部改成
    // 真人式的短问询，禁止价值主张堆砌和"约个电话"套路 CTA。
    const styleVariants = [
      'Open with one concrete, verifiable detail about their business (one sentence). Then say in one plain sentence why you are writing. No pitch. End with a simple question, not a meeting request.',
      'Start with a brief reason for the message (e.g. a sourcing/industry connection you noticed). One short paragraph about who you are, no product claims. Close with a low-pressure line like "worth a quick reply?" — never "schedule a call".',
      "Keep it very short: one observation + one sentence about what you do + one casual question. 2 short paragraphs max. Sound like a note from a person, not a company brochure.",
      "Lead with the specific thing you noticed about their company, not with your offering. Mention what you do only once, in plain words, no platform/product name repeated. End with an open question, no CTA template.",
      "Write as if replying to a colleague's introduction: casual-professional, 90-130 words total. One detail about them, one line about you, one genuine question. No 'I'd like to schedule', no 'Would you be open to a conversation'.",
    ];
    const styleHint = styleVariants[Math.floor(seed * styleVariants.length)];

    const userPrompt = `Write a cold outreach email for the company below. Generate TWO complete versions: one in ${langName} (local language, primary) and one in English. Both versions must be full, standalone emails.${secondaryNote}

## RECIPIENT COMPANY
${companyInfo}

City: ${cityName || 'unknown'}

## WHAT WE OFFER
${projectInfo}
${imagesSection}
## SENDER
Name: ${sender.senderName}
${sender.senderTitle ? `Title: ${sender.senderTitle}` : ''}
Email: ${senderEmail || 'your email address'}
${senderIntro ? `
## SENDER INTRODUCTION (must use)
The sender provided this self-introduction:
<INTRO>
${senderIntro}
</INTRO>

You MUST weave a short, warm self-introduction into EACH version of the email (2-4 sentences, placed naturally - usually after the opening or before the closing). Tailor it to THIS recipient company: connect the sender's professional background, nationality and company vision to what the recipient does. Natural storytelling, never a copied block - paraphrase and personalise it for the recipient.` : ''}

${ukNote}

## YOUR WRITING STYLE FOR THIS EMAIL
${styleHint}

## PROCESS (you must follow this)

Step 1: Find the SINGLE most relevant alignment point
- Look at what this company does (industry, products, scale, business model)
- Look at what we offer
- Pick the ONE most specific, concrete, relevant overlap point
- Do NOT pick 3-4 points and list them. One point only. Build the whole email around it.

Step 2: Write the email (both languages)
- Follow the writing style assigned above (different from a generic template)
- 90-160 words. Short paragraphs. Mix long and short sentences.
- No marketing language. No buzzwords. No generic greetings.
- Sound like a real person who did their research, not a sales automation tool.
- Subject line under 50 characters, specific to this company.
- Complete signature at the end (closing + name + title).

Step 3: Self-check before outputting
Run through this checklist. If any item fails, rewrite before returning:
- [ ] Does the email focus on ONE main point (not a list of features)?
- [ ] Is there at least one specific verifiable fact about the company mentioned (not generic praise)?
- [ ] Is the first sentence something OTHER than a generic greeting or "I hope this email finds you well" variant?
- [ ] Are there zero buzzwords (best-in-class, win-win, revolutionary, cutting-edge, etc.)?
- [ ] Is the tone natural — would a real person actually send this?
- [ ] Is the CTA low-pressure and brief (one sentence)?
- [ ] Is it between 90-160 words?
- [ ] Does it end with a proper signature (closing + name + title)?
- [ ] Does it read fluently with smooth, natural transitions and grammatically correct sentences (no awkward machine-translation phrasing, especially in the local-language version)?
- [ ] Is the logic coherent — a clear line from the opening observation to the single fit to the one ask, with no jumps or contradictions?
- [ ] Any [[IMG:n]] marker you embedded: the image description genuinely matches what that paragraph says (0-2 markers per version; none if no image fits — markers must reference ONLY the listed aliases)

## LANGUAGE
- Local language version: ${langName} (primary — write this version first, then translate/adapt for English)
- English version: English

Return ONLY a JSON object with these exact keys:
- subject_local: subject line in ${langName}
- body_local: full email body in ${langName} (paragraphs separated by \n)
- subject_en: subject line in English
- body_en: full email body in English (paragraphs separated by \n)
- main_relevance_point: string — the single alignment point you chose to focus on
- self_check_passed: boolean — whether your final output passes the checklist`;

    // 邮件生成：创意度默认 0.9（原来硬编码在此，现在走统一构造器，
    // 推理模型会自动忽略 temperature）
    const body = buildChatBody({
      model: config.modelName,
      // 合并 system+user 为单条 user：TPK 中转对长 system role + user 的双消息
      // 组合会挂起（同样内容用单条 user 时 9-12s 返回；双消息 120s+ 超时）。
      messages: [
        { role: 'user', content: `${systemPrompt}\n\n---\n\n${userPrompt}` },
      ],
      temperature: config.temperature ?? 0.9,
      // 不用 response_format:json_object：TPK/GLM-5.2 中转收到该参数会挂起不返回
      // （model-config/test 不带它能 3s 成功，邮件生成带它就 120s+ 超时）。
      // 下方已有 sanitizeJsonString + 围栏/尾逗号清洗，不依赖强制 JSON 模式。
      // 不设 max_tokens：TPK/GLM-5.2 是推理模型，思考过程也计入输出 tokens，
      // 固定 6000 会被 reasoning 吃光 → content 为 null → "模型返回内容为空"。
      // 实测不设限制（用服务端默认）时正常返回完整 JSON。
    });

    // 耗时日志：区分"准备阶段（取图/取上下文）"与"模型推理"的耗时
    const genStart = Date.now();
    const response = await this.callModelWithRetry(config, body);
    const modelMs = Date.now() - genStart;
    const usage = response.data?.usage as
      | { completion_tokens?: number; total_tokens?: number }
      | undefined;
    this.logger.log(
      `邮件生成耗时 company=${String(company.name || '').slice(0, 30)} `
        + `准备=${genStart - callBilingualStart}ms 模型=${modelMs}ms `
        + `输出tokens=${usage?.completion_tokens ?? '-'} 模型=${config.modelName}`,
    );

    const contentStr = this.extractModelContent(response.data?.choices?.[0]?.message);
    if (!contentStr) {
      throw new Error('模型返回内容为空');
    }

    try {
      // 统一清洗后再 parse：推理模型常返回 ```json 围栏、单引号、尾逗号，
      // 之前这里直接 JSON.parse 原始 content → 大量"无法解析 JSON"失败。
      const parsed = JSON.parse(this.sanitizeJsonString(contentStr)) as BilingualEmailResult & {
        relevance_points?: string[];
        subject_local?: string;
        body_local?: string;
        subject_en?: string;
        body_en?: string;
      };
      const result: BilingualEmailResult = {
        subjectLocal: parsed.subjectLocal ?? parsed.subject_local ?? '',
        bodyLocal: parsed.bodyLocal ?? parsed.body_local ?? '',
        subjectEn: parsed.subjectEn ?? parsed.subject_en ?? '',
        bodyEn: parsed.bodyEn ?? parsed.body_en ?? '',
        relevancePoints: parsed.relevancePoints ?? parsed.relevance_points ?? [],
      };
      result.bodyLocal = this.sanitizeImageMarkers(result.bodyLocal, aliasMap);
      result.bodyEn = this.sanitizeImageMarkers(result.bodyEn, aliasMap);
      const mainRp = (parsed as unknown as Record<string, unknown>).main_relevance_point;
      if (mainRp && typeof mainRp === 'string' && result.relevancePoints.length === 0) {
        result.relevancePoints = [mainRp];
      }
      if (!result.subjectLocal || !result.bodyLocal || !result.subjectEn || !result.bodyEn) {
        throw new Error('模型返回缺少双语字段');
      }
      return result;
    } catch {
      const match = contentStr.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]) as BilingualEmailResult & {
          subject_local?: string;
          body_local?: string;
          subject_en?: string;
          body_en?: string;
          relevance_points?: string[];
        };
        const result: BilingualEmailResult = {
          subjectLocal: parsed.subjectLocal ?? parsed.subject_local ?? '',
          bodyLocal: parsed.bodyLocal ?? parsed.body_local ?? '',
          subjectEn: parsed.subjectEn ?? parsed.subject_en ?? '',
          bodyEn: parsed.bodyEn ?? parsed.body_en ?? '',
          relevancePoints: parsed.relevancePoints ?? parsed.relevance_points ?? [],
        };
        result.bodyLocal = this.sanitizeImageMarkers(result.bodyLocal, aliasMap);
        result.bodyEn = this.sanitizeImageMarkers(result.bodyEn, aliasMap);
        const mainRp = (parsed as unknown as Record<string, unknown>).main_relevance_point;
        if (mainRp && typeof mainRp === 'string' && result.relevancePoints.length === 0) {
          result.relevancePoints = [mainRp];
        }
        if (!result.subjectLocal || !result.bodyLocal || !result.subjectEn || !result.bodyEn) {
          throw new Error('模型返回缺少双语字段');
        }
        return result;
      }
      throw new Error('无法解析模型返回的 JSON');
    }
  }

  private async callWhatsAppModel(params: {
    company: typeof restaurants.$inferSelect;
    projectContext: { project: { name: string; description: string; website: string | null } | null; materials: string[] };
    sender: { senderName: string; senderTitle: string | null; personalStory: string | null };
    config: {
      apiBaseUrl: string;
      apiKey: string;
      modelName: string;
      temperature: number | null;
    };
    languageCode: string;
    /** 当前用户：决定发件邮箱取谁的 SMTP */
    userId?: string;
  }): Promise<BilingualWhatsAppResult> {
    const { company, projectContext, sender, config, languageCode, userId } = params;

    // IM 话术签名保持随意（规则 7），这里只提供邮箱作为可选信息
    let senderEmail = '';
    try {
      const smtpCfg = await this.mailService.getSettings(userId);
      senderEmail = (smtpCfg?.fromEmail || '').trim();
    } catch {
      senderEmail = '';
    }

    const langName = this.getLanguageName(languageCode);
    const isUK = this.isUKCompany(company.country);

    const systemPrompt = `You are a real person writing a short, casual instant message (the kind sent on WhatsApp or Viber) to reach out to someone at a company. This is NOT a formal email — it's a friendly, conversational text message you'd actually send to a stranger on a chat app.

RULES YOU MUST FOLLOW:
1. Super casual and human. Like a real person texting. Short sentences. Natural. Relaxed. Approachable. Not salesy. It must read like something typed on a phone, not copied from a brochure.
2. ONE single relevance point only. Don't list features or benefits. Just one reason they might care.
3. 30-50 words total. Short. Much shorter than an email. Real chat messages are brief.
4. No template openings. Don't start with "Hi there, hope you're well" or generic greetings. Just say something natural.
5. No marketing language. No buzzwords. No "best-in-class", "revolutionary", "win-win". Plain words only.
6. No fabricated facts. No fake compliments about how "great" their company is.
7. Casual sign-off. First name only, or nothing. Never "Best regards, Name, Title".
8. End with a relaxed, low-pressure question CTA — a simple "would you be open to a quick chat?" style, not a formal meeting request.
9. Write in a different style every time. Sometimes you start with the point directly. Sometimes with a brief intro. Mix it up.
10. Generate TWO versions: one in the local language and one in English. Both follow all the same rules and both must sound like fluent, native, colloquial speech.
11. Output ONLY valid JSON. No markdown, no commentary.`;

    const companyInfo = this.buildCompanyInfo(company);
    const projectInfo = this.buildProjectInfo(projectContext);
    const cityName = this.extractCityFallback(company);
    const seed = this.hashSeed(company.id);

    const ukNote = isUK && sender.personalStory
      ? 'UK company: a very subtle Cranfield reference is okay if it flows naturally, but keep it one short clause. Not a story.'
      : 'Do NOT mention Cranfield, UK study, or any personal story.';

    const waStyles = [
      "Direct style: open with the point, no preamble. Just say who you are and why you're messaging.",
      'Question-first style: open with a quick relevant question, then introduce yourself briefly.',
      'Context-first style: mention you came across their company, then say why you reached out. Relaxed.',
      'Casual-intro style: quick "hey" + your name + one sentence about why. Super brief.',
    ];
    const waStyleHint = waStyles[Math.floor(seed * waStyles.length)];

    const userPrompt = `Write a casual cold outreach instant message (for WhatsApp or Viber — same wording works on both) for the company below. Generate TWO versions: one in ${langName} (local language) and one in English. Both are standalone messages.

## RECIPIENT COMPANY
${companyInfo}

City: ${cityName || 'unknown'}

## WHAT WE OFFER
${projectInfo}

## SENDER
Name: ${sender.senderName}
${sender.senderTitle ? `Title: ${sender.senderTitle}` : ''}
Email: ${senderEmail || 'your email address'}

${ukNote}

## WRITING STYLE FOR THIS MESSAGE
${waStyleHint}

## GUIDELINES
- Pick ONE most relevant point. One only. Build the whole message around it.
- 30-50 words. Short. Real people don't write long cold chat messages.
- Casual, relaxed and genuinely colloquial — contractions, the way someone actually texts. Not salesy. Not corporate. Not a mini-email.
- Mix of short and slightly longer sentences so it flows naturally when read aloud.
- No generic greetings. No "hope you're well". No weather.
- No buzzwords or marketing jargon.
- End with a relaxed question CTA. Something natural, not pushy.
- Sign off casually — first name only, or no sign-off if it flows.

## SELF-CHECK (rewrite if any fail)
- [ ] Only ONE relevance point (not a list)
- [ ] 30-50 words, not more
- [ ] No generic opener / no "hope you're well"
- [ ] Sounds like a real person texting, not a sales bot — fluent and colloquial in BOTH languages
- [ ] Casual, low-pressure CTA question at the end
- [ ] No formal signature block

## LANGUAGE
- Local language version: ${langName}
- English version: English

Return ONLY a JSON object with these exact keys:
- message_local: the full chat message in ${langName}
- message_en: the full chat message in English
- main_relevance_point: string — the single point you focused on
- self_check_passed: boolean`;

    const body = buildChatBody({
      model: config.modelName,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: config.temperature,
      // 同上：不用 response_format:json_object，避免中转挂起
    });

    const response = await this.callModelWithRetry(config, body);

    const contentStr = this.extractModelContent(response.data?.choices?.[0]?.message);
    if (!contentStr) {
      throw new Error('模型返回内容为空');
    }

    try {
      const cleanContent = this.sanitizeJsonString(contentStr);
      const parsed = JSON.parse(cleanContent) as BilingualWhatsAppResult & {
        message_local?: string;
        message_en?: string;
      };
      const result: BilingualWhatsAppResult = {
        local: parsed.local ?? parsed.message_local ?? '',
        english: parsed.english ?? parsed.message_en ?? '',
      };
      if (!result.local || !result.english) {
        throw new Error('模型返回缺少双语 WhatsApp 字段');
      }
      return result;
    } catch {
      const match = contentStr.match(/\{[\s\S]*\}/);
      if (match) {
        try {
          const cleanContent = this.sanitizeJsonString(match[0]);
          const parsed = JSON.parse(cleanContent) as BilingualWhatsAppResult & {
            message_local?: string;
            message_en?: string;
          };
          const result: BilingualWhatsAppResult = {
            local: parsed.local ?? parsed.message_local ?? '',
            english: parsed.english ?? parsed.message_en ?? '',
          };
          if (!result.local || !result.english) {
            throw new Error('模型返回缺少双语 WhatsApp 字段');
          }
          return result;
        } catch {
          // 继续尝试更宽松的解析
        }
      }
      const fallback = this.tryLooseJsonParse(contentStr, ['message_local', 'local'], ['message_en', 'english']);
      if (fallback.local && fallback.english) return fallback as unknown as BilingualWhatsAppResult;
      throw new Error('无法解析模型返回的 JSON');
    }
  }

  /**
   * 校验模型输出里的图片标记：
   * - `[[IMG:别名]]` 映射回真实 materialId（接受 IMG-1 / 1 / img-1 等写法）；
   * - 未知别名 / 超出每版本 2 张上限的标记整行删除（连同标记行），防止把
   *   `[[IMG:3]]` 这类引用泄漏进正式邮件；
   * - 图注行不动：它是普通文本，标记删掉后图注降级为普通句子，可接受。
   */
  private sanitizeImageMarkers(body: string, aliasMap: Map<string, string>): string {
    let used = 0;
    let result = body.replace(/\[\[IMG:([^\]\n]+)\]\]/g, (full, rawKey: string) => {
      const norm = rawKey.trim().toUpperCase().replace(/^IMG-/, '');
      const materialId = aliasMap.get(norm) ?? aliasMap.get(rawKey.trim());
      if (!materialId) return '';
      used += 1;
      if (used > 2) return '';
      return `[[IMG:${materialId}]]`;
    });
    // 清掉因删除标记留下的空行（连续 3+ 换行压成 2）
    result = result.replace(/^[ \t]*\n(?=[ \t]*\n)/gm, '').replace(/\n{3,}/g, '\n\n');
    return result.trim();
  }

  private sanitizeJsonString(str: string): string {
    let result = str.trim();
    result = result.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
    const braceStart = result.indexOf('{');
    const braceEnd = result.lastIndexOf('}');
    if (braceStart !== -1 && braceEnd !== -1 && braceEnd > braceStart) {
      result = result.slice(braceStart, braceEnd + 1);
    }
    return result
      .replace(/([{,])\s*(["']?)([\w_-]+)\2\s*:/g, '$1"$3":')
      .replace(/:\s*'([^']*)'/g, ': "$1"')
      .replace(/,\s*([}\]])/g, '$1');
  }

  private tryLooseJsonParse<T extends Record<string, string>>(
    content: string,
    localKeys: string[],
    englishKeys: string[],
  ): Partial<T> {
    const result: Record<string, string> = {};
    const allKeys = [...localKeys, ...englishKeys];
    for (const key of allKeys) {
      const patterns = [
        new RegExp(`"${key}"\s*:\s*"((?:[^"\\]|\\.)*)"`, 'i'),
        new RegExp(`"${key}"\s*:\s*'((?:[^'\\]|\\.)*)'`, 'i'),
        new RegExp(`${key}\s*:\s*"((?:[^"\\]|\\.)*)"`, 'i'),
      ];
      for (const pattern of patterns) {
        const match = content.match(pattern);
        if (match) {
          result[key] = match[1].replace(/\\n/g, '\n').replace(/\\"/g, '"');
          break;
        }
      }
    }
    const localVal = localKeys.map((k: string) => result[k]).find(Boolean) || '';
    const enVal = englishKeys.map((k: string) => result[k]).find(Boolean) || '';
    return { local: localVal, english: enVal } as unknown as Partial<T>;
  }

  private async callModelWithRetry(
    config: {
      apiBaseUrl: string;
      apiKey: string;
      modelName: string;
      temperature: number | null;
    },
    body: Record<string, unknown>,
  ) {
    const url: string = `${config.apiBaseUrl.replace(/\/+$/, '')}/chat/completions`;
    // 不再做外层重试：postChatCompletions 内部已对 503/429/网络抖动做
    // 每 3 秒退避、总上限 5 分钟的重试。此前外层再重试 2 次（每次最长
    // 10 分钟 + 等待），单家最坏可达 45 分钟，且占住并发槽拖垮整批。
    // 参数不兼容（400）的自动适配也在内层完成。
    return postChatCompletions(
      url,
      body,
      {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      // 不在这里做 5 分钟重试：中转偶发 ECONNRESET 时会把一次网络抖动
      // 演变成整批卡死（generateError="持续不可用超过5分钟"）。
      // 诊断证实同一 key/模型用 retryTransient:false 时 9-12s 就成功。
      // 重试交给外层串行批次的单家重试（1 次），失败快速跳过。
      { timeout: this.MODEL_TIMEOUT_MS, label: 'email-generator', retryTransient: false },
    );
  }
  private buildCompanyInfo(
    company: typeof restaurants.$inferSelect,
  ): string {
    const lines: string[] = [];
    lines.push(`Company name: ${company.name}`);
    if (company.country) lines.push(`Country: ${company.country}`);
    if (company.address) lines.push(`Address: ${company.address}`);
    if (company.website) lines.push(`Website: ${company.website}`);
    if (company.websiteCuisine) lines.push(`Business type / industry: ${company.websiteCuisine}`);
    if (company.websiteFeatures) lines.push(`Main products or services: ${company.websiteFeatures}`);
    if (company.websiteSummary) lines.push(`Company description: ${company.websiteSummary}`);
    if (company.websiteHours) lines.push(`Working hours: ${company.websiteHours}`);
    if (company.websiteSocial) lines.push(`Social media: ${company.websiteSocial}`);
    if (company.email) lines.push(`Listed email: ${company.email}`);
    if (company.phone) lines.push(`Listed phone: ${company.phone}`);
    if (company.websiteContactEmail) lines.push(`Website contact email: ${company.websiteContactEmail}`);
    if (company.websiteContactPhone) lines.push(`Website contact phone: ${company.websiteContactPhone}`);
    // 新字段（website analyzer 后续会填）
    if ((company as Record<string, unknown>).websiteScale) {
      lines.push(`Company scale: ${String((company as Record<string, unknown>).websiteScale)}`);
    }
    if ((company as Record<string, unknown>).websiteImpression) {
      lines.push(`Website quality impression: ${String((company as Record<string, unknown>).websiteImpression)}`);
    }
    if ((company as Record<string, unknown>).websiteSizeImpression) {
      lines.push(`Company size impression: ${String((company as Record<string, unknown>).websiteSizeImpression)}`);
    }
    return lines.join('\n');
  }

  private buildProjectInfo(projectContext: {
    project: { name: string; description: string; website: string | null } | null;
    materials: string[];
  }): string {
    if (!projectContext.project) {
      return '(No project context available)';
    }
    const lines: string[] = [];
    lines.push(`Project: ${projectContext.project.name}`);
    lines.push(projectContext.project.description);
    if (projectContext.project.website) {
      lines.push(
        `Company website: ${projectContext.project.website}\n` +
        `Use this website as a factual source about our products/company, ` +
        `and you may include the link naturally in the email body.`,
      );
    }
    if (projectContext.materials.length > 0) {
      lines.push('\nReference materials (key excerpts):');
      for (const m of projectContext.materials.slice(0, 3)) {
        lines.push(`- ${m}`);
      }
    }
    return lines.join('\n');
  }

  private hashSeed(id: string): number {
    let hash = 0;
    for (let i = 0; i < id.length; i++) {
      const char = id.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash |= 0;
    }
    return Math.abs(hash) / 2147483647;
  }

  private extractCityFallback(company: typeof restaurants.$inferSelect): string | null {
    if (company.address) {
      const parts = company.address.split(',').map((p: string) => p.trim()).filter(Boolean);
      if (parts.length >= 2) return parts[parts.length - 2];
      if (parts.length === 1) return parts[0];
    }
    return company.country;
  }

  private normalizePhone(phone: string, country: string | null): string | null {
    let digits = phone.replace(/\D/g, '');

    const lowerCountry = (country || '').toLowerCase();
    const isUK =
      lowerCountry.includes('uk') ||
      lowerCountry.includes('united kingdom') ||
      lowerCountry.includes('britain') ||
      lowerCountry.includes('england');
    const isSerbia = lowerCountry.includes('serbia');

    if (digits.startsWith('00')) {
      digits = digits.slice(2);
    } else if (!digits.startsWith('44') && isUK) {
      digits = `44${digits.replace(/^0/, '')}`;
    } else if (!digits.startsWith('381') && isSerbia) {
      digits = `381${digits.replace(/^0/, '')}`;
    } else if (digits.startsWith('0') && lowerCountry) {
      digits = digits.replace(/^0/, '');
    }

    if (digits.length < 7 || digits.length > 15) return null;
    return digits;
  }

  private buildWhatsAppMessage(
    company: typeof restaurants.$inferSelect,
  ): string {
    const name = company.name;
    const body = company.emailBody || '';
    const paragraphs = body.split(/\n\n+/).filter(p => p.trim().length > 0);
    const pitchPara = paragraphs.length >= 2 ? paragraphs[1] : (paragraphs[0] || '');
    const cleanPitch = pitchPara.replace(/^Hi[^,]*[,—-]\s*/i, '').trim();

    const maxLength = 220;
    let shortPitch: string;

    if (cleanPitch.length <= maxLength) {
      shortPitch = cleanPitch;
    } else {
      const trimmed = cleanPitch.slice(0, maxLength);
      const sentenceEnd = Math.max(
        trimmed.lastIndexOf('. '),
        trimmed.lastIndexOf('.  '),
        trimmed.lastIndexOf('! '),
        trimmed.lastIndexOf('? '),
      );
      if (sentenceEnd >= 40) {
        shortPitch = trimmed.slice(0, sentenceEnd + 1);
      } else {
        const spaceIdx = trimmed.lastIndexOf(' ');
        shortPitch = spaceIdx > 20
          ? trimmed.slice(0, spaceIdx) + '.'
          : trimmed + '.';
      }
    }

    // Casual, channel-neutral fallback (used for both WhatsApp and Viber).
    // No formal signature and no stiff "15-min meeting" ask — reads like a text.
    return `Hi! I'm trying to reach the right person at ${name}.

${shortPitch}

Would you be open to a quick chat about it? No pressure at all. Thanks!`;
  }

  private async getModelConfig(userId: string): Promise<{
    apiBaseUrl: string;
    apiKey: string;
    modelName: string;
    temperature: number | null;
    emailLanguage: string;
    senderSignature: string;
  }> {
    const rows = await this.db
      .select()
      .from(modelConfig)
      .where(sql`(${modelConfig.createdBy}).user_id = ${userId}`)
      .limit(1);
    if (rows.length === 0) {
      throw new BadRequestException('请先在设置中配置你的 API Key');
    }
    // 空 key 直接给明确提示，避免把空 Bearer 发给模型服务换来一个看不懂的 401
    if (!rows[0].apiKey || !rows[0].apiKey.trim()) {
      throw new BadRequestException('请先在设置中配置你的 API Key');
    }
    const row = rows[0];
    return {
      apiBaseUrl: row.apiBaseUrl,
      apiKey: row.apiKey,
      modelName: row.modelName,
      temperature: row.temperature != null ? Number(row.temperature) : null,
      emailLanguage: row.emailLanguage,
      senderSignature: row.senderSignature,
    };
  }

  toCompanyDto(row: typeof restaurants.$inferSelect): Company {
    return {
      id: row.id,
      projectId: row.projectId ?? null,
      seqNo: row.seqNo ?? null,
      name: row.name,
      country: row.country ?? null,
      address: row.address ?? null,
      website: row.website ?? null,
      phone: row.phone ?? null,
      email: row.email ?? null,
      verifyStatus: row.verifyStatus ?? null,
      source: row.source ?? null,
      latitude: row.latitude != null ? Number(row.latitude) : null,
      longitude: row.longitude != null ? Number(row.longitude) : null,
      status: row.status as CompanyStatus,
      websiteSummary: row.websiteSummary ?? null,
      websiteLanguage: row.websiteLanguage ?? null,
      websiteBusinessType: row.websiteCuisine ?? null,
      websiteProducts: row.websiteFeatures ?? null,
      websiteScale: null,
      websiteCity: null,
      websiteHighlights: null,
      websiteImpression: null,
      websiteSizeImpression: null,
      websiteContactEmail: row.websiteContactEmail ?? null,
      websiteContactPhone: row.websiteContactPhone ?? null,
      websiteSocial: row.websiteSocial ?? null,
      websiteHours: row.websiteHours ?? null,
      analyzeError: row.analyzeError ?? null,
      emailSubject: row.emailSubject ?? null,
      emailBody: row.emailBody ?? null,
      emailSubjectLocal: row.emailSubjectLocal ?? null,
      emailBodyLocal: row.emailBodyLocal ?? null,
      emailLanguage: row.emailLanguage ?? null,
      generateError: row.generateError ?? null,
      whatsappPhone: row.whatsappPhone ?? null,
      whatsappMessage: row.whatsappMessage ?? null,
      whatsappMessageLocal: row.whatsappMessageLocal ?? null,
      importBatchId: row.importBatchId ?? null,
      isStarred: row.isStarred ?? false,
      contactStatus: (row.contactStatus as unknown as Record<string, unknown> | null) ?? {},
      normalizedPhone: row.normalizedPhone ?? null,
      phoneType:
        (row.phoneType as 'mobile' | 'landline' | 'unknown' | null) ?? null,
      normalizedWhatsappPhone: row.normalizedWhatsappPhone ?? null,
      viberPhone: row.normalizedPhone ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
