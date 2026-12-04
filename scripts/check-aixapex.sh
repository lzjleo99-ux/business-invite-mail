#!/usr/bin/env bash
# aixapex 平台恢复检测（供定时任务调用）
# 输出 STATUS=RECOVERED / PARTIAL / STILL_DOWN
BASE="${BASE_URL:-https://shanghaitrade.cn}"
TOKEN_FILE="/tmp/tok.txt"

echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] aixapex 恢复检测"

# 1) 平台站点状态
WWW=$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' --max-time 15 -L https://www.aixapex.com 2>/dev/null || echo 000)
CONSOLE=$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' --max-time 15 -L https://console.aixapex.com 2>/dev/null || echo 000)
echo "  官网: $WWW  控制台: $CONSOLE"
SITE_UP=false
[ "$WWW" != "503" ] && [ "$WWW" != "000" ] && [ "$CONSOLE" != "503" ] && [ "$CONSOLE" != "000" ] && SITE_UP=true

# 2) API 长自然语言 prompt（之前稳定超时；xxxxxxxx 填充不算数）
API_OK=unknown
if [ -f "$TOKEN_FILE" ]; then
  TOKEN=$(cat "$TOKEN_FILE" 2>/dev/null)
  CSRF=$(curl -s --noproxy '*' -c - "$BASE/" -o /dev/null | grep -i suda-csrf-token | awk '{print $NF}')
  python3 - <<'PY' > /tmp/aixchk.json
import json
msg = ("Write a professional B2B outreach email for a Serbian egg wholesaler. "
       "Explain how our sourcing service helps, with a genuine question as the call to action. "
       "Return a JSON object with subject and body. " * 12)
print(json.dumps({'messages': [{'role': 'user', 'content': msg}], 'temperature': 0.9}))
PY
  RESP=$(curl -s --noproxy '*' --max-time 45 -X POST \
    -H "Authorization: Bearer $TOKEN" -H "x-suda-csrf-token: $CSRF" -b "suda-csrf-token=$CSRF" \
    -H 'Content-Type: application/json' --data-binary @/tmp/aixchk.json \
    "$BASE/api/model-config/debug-length" 2>/dev/null)
  if printf '%s' "$RESP" | grep -q '"ok":true'; then
    API_OK=true; echo "  API 长自然语言 prompt: 正常"
  else
    API_OK=false; echo "  API 长自然语言 prompt: 仍失败"
  fi
else
  echo "  API 检查: 跳过（无 token）"
fi

if [ "$API_OK" = "true" ] && [ "$SITE_UP" = "true" ]; then echo "STATUS=RECOVERED"
elif [ "$API_OK" = "true" ] || [ "$SITE_UP" = "true" ]; then echo "STATUS=PARTIAL"
else echo "STATUS=STILL_DOWN"; fi
