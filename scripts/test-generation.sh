#!/usr/bin/env bash
# 生成邮件性能/成功率测试脚本
# 用法：
#   1) 浏览器登录 https://shanghaitrade.cn/
#   2) F12 → Console → 粘贴：localStorage.getItem('auth_token')  → 复制输出的 token（含引号去掉）
#   3) TOKEN=<粘贴的token> bash scripts/test-generation.sh [数量，默认5]
#
# 脚本会：取 N 个待生成的公司 → 逐家串行调用 generate → 计时 → 统计成功率

set -euo pipefail
BASE="${BASE_URL:-https://shanghaitrade.cn}"
N="${1:-5}"
TOKEN="${TOKEN:?请设置 TOKEN 环境变量（见脚本顶部说明）}"

echo "== 获取 CSRF =="
CSRF=$(curl -s --noproxy '*' -c - "$BASE/" -o /dev/null | grep -i suda-csrf-token | awk '{print $NF}')
H=(-H "Authorization: Bearer $TOKEN" -H "x-suda-csrf-token: $CSRF" -b "suda-csrf-token=$CSRF")

echo "== 取项目列表 =="
PROJECTS=$(curl -s --noproxy '*' "${H[@]}" "$BASE/api/projects" | python3 -c '
import sys,json
d=json.load(sys.stdin)
items=d if isinstance(d,list) else d.get("items",[])
for p in items[:5]: print(p["id"], p.get("name","")[:30])
')
echo "$PROJECTS"

# 默认取第一个项目（用环境变量 PROJECT_ID 覆盖）
PID="${PROJECT_ID:-$(echo "$PROJECTS" | head -1 | awk '{print $1}')}"
echo "== 使用项目 $PID =="

echo "== 取 $N 个待生成的公司 =="
IDS=$(curl -s --noproxy '*' "${H[@]}" "$BASE/api/restaurants?projectId=$PID&pageSize=200" | python3 -c '
import sys,json,os
n=int(os.environ.get("N","5"))
d=json.load(sys.stdin)
out=[]
for r in d.get("items",[]):
    st=(r.get("contactStatus") or {})
    if r.get("status")!="generated" and not st.get("emailContactedAt"):
        out.append(r["id"])
    if len(out)>=n: break
print("\n".join(out))
' 2>/dev/null || true)
NIDS=$(echo "$IDS" | grep -c . || true)
echo "  找到 $NIDS 个（目标 $N）"
[ "$NIDS" -eq 0 ] && { echo "没有待生成的公司，换个项目或调大 pageSize"; exit 1; }

START=$(date +%s)
OK=0; FAIL=0
while IFS= read -r cid; do
  [ -z "$cid" ] && continue
  T0=$(date +%s%3N)
  RESP=$(curl -s --noproxy '*' --max-time 400 -X POST "${H[@]}" -H 'Content-Type: application/json' -d '{}' -w '\n|%{http_code}' "$BASE/api/email-generator/generate/$cid")
  CODE=$(echo "$RESP" | tail -1 | cut -d'|' -f2)
  BODY=$(echo "$RESP" | head -n -1)
  T1=$(date +%s%3N)
  MS=$((T1-T0))
  if [ "$CODE" = "200" ] || [ "$CODE" = "201" ]; then
    OK=$((OK+1)); printf '  ✓ %s  %ss  %s\n' "${cid:0:8}" "$((MS/1000))" "$(echo "$BODY" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("subject","")[:35])' 2>/dev/null || echo ok)"
  else
    FAIL=$((FAIL+1)); printf '  ✗ %s  %ss  http=%s  %s\n' "${cid:0:8}" "$((MS/1000))" "$CODE" "$(echo "$BODY" | head -c 120)"
  fi
done <<< "$IDS"
END=$(date +%s)
echo ""
echo "== 结果 =="
echo "  成功: $OK / 失败: $FAIL / 总计: $((OK+FAIL))"
echo "  总耗时: $((END-START)) 秒，平均 $(( (END-START) / $((OK+FAIL)) )) 秒/家"
