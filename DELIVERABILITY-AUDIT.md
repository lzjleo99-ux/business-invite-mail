# 邮件退信审计与降低退信概率方案（2026-11-29）

## 一、历史退信原因（基于已记录的实测数据）

| 发件账号 | 记录 | 主要原因 |
|---|---|---|
| `marketing@biopoly.rs` | 22 failed, 0 sent | 550 `inappropriate words or content`（腾讯企业邮内容指纹） |
| `info@chinayytech.com` | 21 bounce | 早期 DNS 未配 SPF/DKIM → Gmail 550-5.7.26（已修复） |
| `infodesk@dreamloom.co.uk` | 64 bounce, 12 sent | 无效地址/拒收（发信量最大，成功率约 16%） |

**归因**：
1. **内容审核**（biopoly 全部失败）：模板营销特征明显 → 已通过 prompt 改造（规则 14-17）解决，实测新内容两账号都 201 放行
2. **域名认证**（chinayytech 早期退信）：SPF/DKIM/DMARC 未配 → 已配置并验证 Gmail 收件箱投递
3. **无效地址/拒收**（dreamloom 主要退信）：名录质量 + 垃圾投诉 → **仍未解决，见下方待办**

## 二、Gmail / Yahoo / Microsoft 2026 规则对照

| 要求 | Gmail | Yahoo | Microsoft (2025-05 起) | 我们的状态 |
|---|---|---|---|---|
| 批量阈值 | >5000/天到个人 Gmail | 未定义量 | >5000/天到 Outlook/Hotmail | 单批 1355，未达标但按 bulk 标准做 |
| SPF | 所有发件人 | 所有发件人 | 必须 | ✅ `include:spf.mail.qq.com` |
| DKIM | 所有发件人，≥1024 bit | 必须，≥1024 bit | 必须 | ✅ 企微后台"已验证" |
| DMARC | bulk 必须，p=none 可 | bulk 必须，p=none 可 | bulk 必须，p=none 起 | ✅ `p=none`（建议后续加 rua） |
| From 域名对齐 | 必须 | 必须（relaxed 可） | 必须，否则 550-5.7.515 | ✅ Message-ID 域名 = From 域名 |
| 一键退订 RFC 8058 | bulk 必须 | bulk 必须 | 推荐 | ✅ 头 + POST 端点 |
| **正文可见退订链接** | bulk 必须 | bulk 必须 | 推荐 | ✅ **本次新增**（此前缺失） |
| 退订 48h 内生效 | 必须 | 必须（2 days） | - | ✅ 抑制名单实时（suppress 立即写库） |
| 垃圾率 | <0.1%，绝不超 0.3% | <0.3% | SNDS/JMRP 监控 | ⚠️ 无法自动查 Postmaster Tools |
| PTR / 反向 DNS | 必须 | 必须 | 必须 | ✅ 腾讯企业邮官方 IP（bg4.exmail.qq.com）带合法 PTR |
| TLS | 必须（2023-12 起） | - | 必须 | ✅ SMTP over SSL 465 |
| RFC 5322 | 必须 | 必须 | 必须 | ✅ 发信前 validateRawEmail |
| 每 SMTP 连接发信数限制 | - | 有限制，超限静默断连 | - | ✅ 每封间隔 3-5 秒，远低于限制 |

## 三、本次改动

1. **正文退订链接**（commit `81c542f`）：新增 `appendUnsubscribeFooter()`，按 HTML/纯文本形态附加带签名 token 的退订 URL，下载 .eml 与实际发送一致
2. 此前完成：prompt 去营销特征、错误分类诊断、SMTP provider 预设、批量发送改后台+3-5秒随机间隔、退信可见性修复、乱码修复

## 四、仍需处理（按优先级）

### P0 — 影响退信率最大
1. **发信前邮箱有效性验证**：历史 64 条 bounce 中大量是无效地址。建议加 MX 记录检查 + 语法校验（零依赖：Node `dns.promises.resolveMx`），在导入/发送前过滤掉域名无 MX 的地址。硬退信率是 Postmaster 评分核心指标。
2. **退信自动入抑制名单**：现在退信只是记录，不会自动抑制该地址。应把硬退信（550 5.1.1 / user unknown）自动写入 suppression，避免反复发被拒地址。

### P1 — 合规增强
3. **DMARC 加 rua**：当前 `v=DMARC1;p=none`，Yahoo 强烈建议 rua 接收报告，便于监控伪造。去 Cloudflare 把记录改成 `v=DMARC1;p=none;rua=mailto:你的邮箱`。
4. **域名预热/发送量爬坡**：新域名不要一天发 1355 封。建议分批（每天 100→200→500），靠后台任务分批发送。

### P2 — 监控
5. **Postmaster Tools 监控**：Gmail/Yahoo 投诉率只能看各自 Postmaster 后台，应用无法直接查。建议定期人工查看（google.com/postmaster、senders.yahooinc.com）。
6. **域名声誉检查**：定期检查域名是否上黑名单（MXToolbox）。

## 五、结论

技术层面（认证、格式、退订）已基本达标。**剩下最影响退信率的是"名录质量"**——发信前验证邮箱有效性 + 硬退信自动抑制，这两项做完能显著降低 bounce 率。
