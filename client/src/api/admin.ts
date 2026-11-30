import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import type { AdminUser, AdminUserListResponse } from '@shared/api.interface';

export async function listUsers(params: {
  page: number;
  pageSize: number;
  search?: string;
}): Promise<AdminUserListResponse> {
  const response = await axiosForBackend.get('/api/admin/users', { params });
  return response.data;
}

export async function updateUserRole(
  userId: string,
  role: 'admin' | 'user',
): Promise<AdminUser> {
  const response = await axiosForBackend.patch(
    `/api/admin/users/${userId}/role`,
    { role },
  );
  return response.data;
}

export async function updateUserActive(
  userId: string,
  isActive: boolean,
): Promise<AdminUser> {
  const response = await axiosForBackend.patch(
    `/api/admin/users/${userId}/active`,
    { isActive },
  );
  return response.data;
}

export async function createUser(params: {
  email: string;
  password: string;
  displayName: string;
}): Promise<AdminUser> {
  const response = await axiosForBackend.post('/api/admin/users', params);
  return response.data;
}

export interface SmtpConfigResponse {
  configured: boolean;
  host?: string;
  port?: number;
  secure?: boolean;
  username?: string | null;
  passwordSet?: boolean;
  fromName?: string | null;
  fromEmail?: string;
  imapHost?: string | null;
  imapPort?: number;
  imapSecure?: boolean;
  inboxPollEnabled?: boolean;
  inboxPollSeconds?: number;
}

export async function getSmtpConfig(): Promise<SmtpConfigResponse> {
  const response = await axiosForBackend.get('/api/admin/smtp-config');
  return response.data;
}

export async function saveSmtpConfig(params: {
  host: string;
  port: string;
  secure: boolean;
  username?: string;
  password?: string;
  fromName?: string;
  fromEmail: string;
  imapHost?: string;
  imapPort?: number;
  imapSecure?: boolean;
  inboxPollEnabled?: boolean;
  inboxPollSeconds?: number;
}): Promise<{ success: boolean }> {
  const response = await axiosForBackend.post('/api/admin/smtp-config', params);
  return response.data;
}

/** 验证指定发信账号能否登录（不真发邮件） */
export async function verifySmtpAccount(
  id: string,
): Promise<{ ok: boolean; message: string }> {
  const response = await axiosForBackend.post(`/api/admin/smtp-accounts/${id}/verify`);
  return response.data;
}

export async function testSmtp(to: string): Promise<{ success: boolean }> {
  const response = await axiosForBackend.post('/api/admin/smtp-test', { to });
  return response.data;
}

export interface WeComNotifyConfigDto {
  enabled: boolean;
  autoStarOnReply: boolean;
  includeSnippet: boolean;
  webhookSet: boolean;
}

/** 企业微信群机器人通知配置（webhook 只写不读，回读只给 webhookSet） */
export async function getWecomNotifyConfig(): Promise<WeComNotifyConfigDto> {
  const response = await axiosForBackend.get('/api/admin/wecom-notify-config');
  return response.data;
}

export async function saveWecomNotifyConfig(body: {
  webhookUrl?: string;
  enabled?: boolean;
  autoStarOnReply?: boolean;
  includeSnippet?: boolean;
  uiLanguage?: string;
}): Promise<{ success: boolean }> {
  const response = await axiosForBackend.post('/api/admin/wecom-notify-config', body);
  return response.data;
}

/** 测试推送：会真实往群里发一条消息。传入未保存的地址即可先测再存 */
export async function testWecomNotify(
  webhookUrl?: string,
): Promise<{ ok: boolean; message: string }> {
  const response = await axiosForBackend.post(
    '/api/admin/wecom-notify-test',
    { webhookUrl },
    { timeout: 30_000 },
  );
  return response.data;
}

// --- 多个发信账号（邮箱后台） ---

export interface SmtpAccount {
  id: string;
  email: string;
  /** 是否已配置授权码（密钥只写不读，前端拿不到明文） */
  passwordSet: boolean;
  host: string;
  port: number;
  secure: boolean;
  fromName: string | null;
  isDefault: boolean;
  /** 收件（IMAP）：跟着邮箱走 */
  imapHost: string | null;
  imapPort: number;
  imapSecure: boolean;
  inboxPollEnabled: boolean;
  inboxPollSeconds: number;
}

/** 更新发信账号（设置页点进某个邮箱后编辑） */
export async function updateSmtpAccount(
  id: string,
  data: {
    email?: string;
    password?: string;
    host?: string;
    port?: number;
    secure?: boolean;
    fromName?: string | null;
    imapHost?: string | null;
    imapPort?: number;
    imapSecure?: boolean;
    inboxPollEnabled?: boolean;
    inboxPollSeconds?: number;
  },
): Promise<{ ok: true }> {
  const response = await axiosForBackend.patch(`/api/admin/smtp-accounts/${id}`, data);
  return response.data;
}

export async function listSmtpAccounts(): Promise<SmtpAccount[]> {
  // 首屏加载时 AuthContext 的请求拦截器可能还没注册（子 effect 先于父 effect），
  // 导致 GET 缺 CSRF 头被 403——这里直接从 cookie 取一次作为兜底。
  const csrf = document.cookie
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith('suda-csrf-token='))
    ?.split('=')[1];
  const response = await axiosForBackend.get('/api/admin/smtp-accounts', {
    headers: csrf ? { 'X-Suda-Csrf-Token': csrf } : undefined,
  });
  return (response.data?.items ?? []) as SmtpAccount[];
}

export async function addSmtpAccount(input: {
  email: string;
  password: string;
  host: string;
  port: number;
  secure: boolean;
  fromName?: string;
  imapHost?: string | null;
  imapPort?: number;
  imapSecure?: boolean;
  inboxPollEnabled?: boolean;
  inboxPollSeconds?: number;
}): Promise<{ id: string }> {
  const response = await axiosForBackend.post('/api/admin/smtp-accounts', input);
  return response.data;
}

export async function deleteSmtpAccount(id: string): Promise<void> {
  await axiosForBackend.delete(`/api/admin/smtp-accounts/${id}`);
}

export async function setDefaultSmtpAccount(id: string): Promise<void> {
  await axiosForBackend.post(`/api/admin/smtp-accounts/${id}/default`, {});
}

/** 授予超级管理员（全系统唯一，只能由现任超级管理员操作） */
export async function setSuperAdmin(userId: string): Promise<{ ok: true }> {
  const response = await axiosForBackend.post(`/api/admin/super-admin/${userId}`, {});
  return response.data;
}


/** 退订名单（CAN-SPAM/GDPR） */
export interface SuppressedEmail {
  email: string;
  reason: string;
  note: string | null;
  createdAt: string;
}
export async function listSuppressedEmails(): Promise<SuppressedEmail[]> {
  const r = await axiosForBackend.get('/api/unsubscribe/list');
  return r.data.items ?? [];
}
export async function removeSuppressedEmail(email: string): Promise<void> {
  await axiosForBackend.post('/api/unsubscribe/remove', { email });
}


/** 邮箱来源证据（GDPR 举证） */
export interface EmailProvenance {
  email: string;
  source: string;
  sourceUrl: string | null;
  details: unknown;
  capturedAt: string;
}
export async function getEmailProvenance(email: string): Promise<EmailProvenance[]> {
  const r = await axiosForBackend.get('/api/compliance/provenance/email', { params: { email } });
  return r.data.items ?? [];
}

/** 认证测试邮箱（验证 SPF/DKIM/DMARC 是否生效） */
export async function getAuthTestEmail(): Promise<string | null> {
  const r = await axiosForBackend.get('/api/admin/test-email');
  return r.data.email ?? null;
}
export async function setAuthTestEmail(email: string): Promise<void> {
  await axiosForBackend.post('/api/admin/test-email', { email });
}
export async function sendRawAuthTest(to?: string): Promise<{ messageId: string | null }> {
  const r = await axiosForBackend.post('/api/admin/smtp-test-raw', to ? { to } : {});
  return r.data;
}

/** 发信服务商 SMTP 预设（host/port/说明） */
export interface SmtpProviderPreset {
  id: string;
  name: string;
  nameEn: string;
  host: string;
  port: number;
  secure: boolean;
  imapHost: string | null;
  imapPort: number;
  credentialHint: string;
  credentialHintEn: string;
  coldEmailNote: string;
  coldEmailNoteEn: string;
  coldEmailPolicy: 'good' | 'restricted' | 'prohibited';
  docsUrl: string;
}
export async function listSmtpPresets(): Promise<SmtpProviderPreset[]> {
  const r = await axiosForBackend.get('/api/admin/smtp-presets');
  return r.data.items ?? [];
}

/** 发信域名健康检查（MX/SPF/DMARC/DKIM） */
export interface DomainCheckItem {
  key: string;
  label: string;
  status: 'ok' | 'warn' | 'fail' | 'unknown';
  found: string | null;
  message: string;
}
export interface DomainHealthReport {
  domain: string;
  checkedAt: string;
  items: DomainCheckItem[];
  overall: 'ok' | 'warn' | 'fail';
}
export async function checkDeliverability(emailOrDomain: string): Promise<DomainHealthReport> {
  const key = emailOrDomain.includes('@') ? 'email' : 'domain';
  const r = await axiosForBackend.get('/api/admin/deliverability-check', { params: { [key]: emailOrDomain } });
  return r.data;
}
