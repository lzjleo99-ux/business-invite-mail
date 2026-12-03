export type CompanyStatus =
  | 'pending'
  | 'analyzing'
  | 'analyzed'
  | 'generating'
  | 'generated'
  | 'no_email'
  | 'failed';

export interface ContactStatus {
  whatsappContactedAt?: string | null;
  viberContactedAt?: string | null;
  emailContactedAt?: string | null;
}

export type StatsFilterKey =
  | 'all'
  | 'starred'
  | 'analyzed'
  | 'pending'
  | 'generated'
  | 'has_email'
  | 'no_email'
  | 'not_contacted'
  | 'failed';

export type UserRole = 'super_admin' | 'admin' | 'user';

export interface Company {
  id: string;
  projectId: string | null;
  seqNo: number | null;
  name: string;
  country: string | null;
  address: string | null;
  website: string | null;
  phone: string | null;
  email: string | null;
  verifyStatus: string | null;
  source: string | null;
  latitude: number | null;
  longitude: number | null;
  status: CompanyStatus;
  websiteSummary: string | null;
  websiteLanguage: string | null;
  websiteBusinessType: string | null;
  websiteProducts: string | null;
  websiteScale: string | null;
  websiteCity: string | null;
  websiteHighlights: string | null;
  websiteImpression: string | null;
  websiteSizeImpression: string | null;
  websiteContactEmail: string | null;
  websiteContactPhone: string | null;
  websiteSocial: string | null;
  websiteHours: string | null;
  analyzeError: string | null;
  emailSubject: string | null;
  emailBody: string | null;
  emailSubjectLocal: string | null;
  emailBodyLocal: string | null;
  emailLanguage: string | null;
  generateError: string | null;
  whatsappPhone: string | null;
  whatsappMessage: string | null;
  whatsappMessageLocal: string | null;
  importBatchId: string | null;
  isStarred: boolean;
  contactStatus: ContactStatus;
  normalizedPhone: string | null;
  phoneType: 'mobile' | 'landline' | 'unknown' | null;
  normalizedWhatsappPhone: string | null;
  viberPhone: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CompanyListParams {
  projectId: string;
  page?: number;
  pageSize?: number;
  status?: CompanyStatus;
  search?: string;
  noEmail?: boolean;
  isStarred?: boolean;
  /** 国家筛选（与 filterKey 统计卡筛选可叠加） */
  country?: string;
  filterKey?: StatsFilterKey;
}

export interface CompanyListResponse {
  items: Company[];
  total: number;
  page: number;
  pageSize: number;
}

export interface CompanyStatsResponse {
  total: number;
  analyzed: number;
  generated: number;
  noEmail: number;
  failed: number;
  starred: number;
  pending: number;
  hasPhone: number;
  hasWhatsapp: number;
  /** 未联系：既没成功发出过邮件，也没在 WhatsApp / Viber 上联系过 */
  notContacted: number;
  /** 该项目下实际出现过的国家及各自数量（只含已存在的） */
  countries: { name: string; count: number; flag: string }[];
}

export interface ImportResult {
  total: number;
  success: number;
  missingWebsite: number;
  missingEmail: number;
  missingPhone: number;
  mode: 'append' | 'overwrite';
  unrecognizedColumns: string[];
  rowErrors?: string[];
}

export interface ImportByBase64Request {
  projectId: string;
  mode: 'append' | 'overwrite';
  fileName: string;
  mimeType: string;
  contentBase64: string;
}

export interface UploadMaterialByBase64Request {
  fileName: string;
  mimeType: string;
  contentBase64: string;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  /** 机器人项目代码（站点自动生成，导入接口按它定位项目） */
  code?: string | null;
  /** 项目网址（写进邮件生成提示词） */
  website?: string | null;
  sortOrder: number;
  companyCount: number;
  generatedCount: number;
  /** 导入但还没生成邮件的公司数 */
  pendingCount?: number;
  /** 最近 24 小时导入的公司数（机器人推送可见性） */
  recentImportCount?: number;
  materials: ProjectMaterial[];
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMaterial {
  id: string;
  projectId: string;
  fileName: string;
  fileType: string;
  fileSize: number | null;
  contentSummary: string | null;
  /** 图片素材的 AI 视觉描述（vision 或 OCR/文件名兜底），非图片/未分析为 null */
  imageDescription: string | null;
  /** 必要图片：生成邮件时 AI 必须包含（位置/顺序由 AI 决定） */
  isEssential: boolean;
  sortOrder: number;
  createdAt: string;
}

export interface CreateProjectRequest {
  name: string;
  description?: string;
}

// 发信人档案（多身份）：发送时选择用哪个身份签发
export interface SenderProfile {
  id: string;
  profileName: string;
  senderName: string;
  senderTitle: string | null;
  companyName: string | null;
  signatureHtml: string;
  isDefault: boolean;
  createdAt: string;  introEnabled: boolean;
  introContent: string | null;

}

export interface SenderProfileInput {
  profileName: string;
  senderName: string;
  senderTitle?: string | null;
  companyName?: string | null;
  signatureHtml?: string | null;
  isDefault?: boolean;  introEnabled?: boolean;
  introContent?: string | null;

}

export interface UpdateProjectRequest {
  name?: string;
  description?: string;
  /** 项目网址（可空） */
  website?: string;
}

export interface SenderConfig {
  id: string;
  senderName: string;
  senderTitle: string | null;
  personalStory: string | null;
}

export interface UpdateSenderConfigRequest {
  senderName?: string;
  senderTitle?: string;
  personalStory?: string;
}

export interface ModelConfig {
  id: string;
  apiBaseUrl: string;
  apiKey?: string;
  apiKeySet: boolean;
  modelName: string;
  temperature: number | null;
  emailLanguage: string;
  senderSignature: string;
}

export interface UpdateModelConfigRequest {
  apiBaseUrl?: string;
  apiKey?: string;
  modelName?: string;
  temperature?: number | null;
  emailLanguage?: string;
  senderSignature?: string;
}

export interface TestConnectionRequest {
  apiBaseUrl?: string;
  apiKey?: string;
  modelName?: string;
  temperature?: number | null;
}

export interface TestConnectionResponse {
  success: boolean;
  message?: string;
}

export interface DuplicateGroup {
  groupKey: string;
  matchFields: ('name' | 'email' | 'website')[];
  companies: Company[];
}

export interface DuplicateCheckResponse {
  groups: DuplicateGroup[];
  totalDuplicates: number;
}

export interface BatchDeleteRequest {
  ids: string[];
}

export interface AnalyzeWebsiteRequest {
  companyId: string;
}

export interface BatchAnalyzeRequest {
  companyIds?: string[];
  projectId?: string;  /** 分析范围（服务端批量用） */
  scope?: 'unanalyzed' | 'analyzed' | 'all';

}

export interface GenerateEmailRequest {
  companyId: string;
}

export interface BatchGenerateRequest {
  companyIds?: string[];
  projectId?: string;  scope?: 'not_generated' | 'generated' | 'all';

}

export interface BatchWhatsAppRequest {
  projectId: string;
}

export interface GeneratedEmail {
  subject: string;
  body: string;
  subjectLocal: string;
  bodyLocal: string;
  languageCode: string;
  summary: string;
}

export interface UpdateEmailRequest {
  subject: string;
  body: string;
  /** Optional localized copies; omitted values are left untouched. */
  subjectLocal?: string | null;
  bodyLocal?: string | null;
}

export interface EmlDownloadResponse {
  emlContent: string;
  fileName: string;
}

export interface WhatsAppInfo {
  available: boolean;
  internationalPhone: string | null;
  messageText: string | null;
  messageTextLocal: string | null;
  languageCode: string | null;
}

// --- Email Threads ---

export interface EmailThread {
  id: string;
  companyId: string;
  projectId: string;
  threadDate: string;
  content: string;
  direction: 'inbound' | 'outbound' | 'note';
  createdAt: string;
}

export interface EmailThreadListResponse {
  items: EmailThread[];
  total: number;
}

export interface CreateEmailThreadRequest {
  companyId: string;
  projectId: string;
  threadDate: string;
  content: string;
  direction?: 'inbound' | 'outbound' | 'note';
}

// --- Auto Import ---

export interface ImportSecretConfig {
  importSecretSet: boolean;
  importSecretMasked: string | null;
}

export interface UpdateImportSecretRequest {
  importSecret: string;
}

export interface AutoImportLead {
  seqNo?: number | null;
  name?: string | null;
  country?: string | null;
  address?: string | null;
  website?: string | null;
  phone?: string | null;
  email?: string | null;
  verifyStatus?: string | null;
  source?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}

export interface AutoImportRequest {
  projectName: string;
  leads: AutoImportLead[];
  /** 让服务端用 AI 分析线索内容自动命名（机器人未指定项目名时传 true） */
  autoName?: boolean;
  /** 用户原始指令，作为 AI 命名的参考（可选） */
  sourceHint?: string;
}

export interface AutoImportResponse {
  projectId: string;
  projectUrl: string;
  imported: number;
  duplicates: number;
  /** 服务端最终采用的项目名（自动命名后可能与请求里的不同） */
  projectName: string;
  /** 该项目的机器人代码；机器人应据此回填自己的项目注册表 */
  projectCode: string | null;
}

/** 模型余额/额度检查结果（设置页「检查余额」按钮） */
export interface ModelBalanceResponse {
  ok: boolean;
  /** API Key 是否有效 */
  keyValid: boolean;
  /** 识别到的供应商/接口类型 */
  provider: string;
  remaining?: number;
  total?: number;
  used?: number;
  unit?: string;
  /** 用户可读结论 */
  message: string;
  detail?: string;
  checkedAt: string;
}

/** 服务端批量任务进度（浏览器只触发和轮询，执行在服务器） */
export interface ServerBatchProgress {
  key: string;
  kind: 'analyze' | 'generate' | 'send';
  total: number;
  done: number;
  failed: number;
  /** 已成功处理的公司 id（真实完成数，用于自愈计数异常） */
  processedIds?: string[];
  /** 已失败的公司 id */
  failedIds?: string[];
  /** 失败原因（companyId → 错误信息），用于向用户展示真实失败原因 */
  failedReasons?: Record<string, string>;
  /** 正在处理中、尚未完成的 company id */
  activeIds?: string[];
  /** 自动重试轮次（0=首次，1=重试中） */
  retryRound?: number;
  startedAt: string;
  finishedAt: string | null;
}

// Legacy aliases for backward compatibility
export type RestaurantStatus = CompanyStatus;
export type Restaurant = Company;
export type RestaurantListParams = CompanyListParams;
export type RestaurantListResponse = CompanyListResponse;
export type RestaurantStatsResponse = CompanyStatsResponse;

// --- Auth ---

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  isActive: boolean;
}

export interface RegisterRequest {
  email: string;
  password: string;
  displayName: string;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface AuthResponse {
  user: AuthUser;
  token: string;
}

export interface ChangePasswordRequest {
  oldPassword: string;
  newPassword: string;
}

export interface AdminUser extends AuthUser {
  createdAt: string;
  updatedAt: string;
}

export interface AdminUserListResponse {
  items: AdminUser[];
  total: number;
}

export interface UpdateUserRoleRequest {
  role: UserRole;
}

export interface UpdateUserActiveRequest {
  isActive: boolean;
}
