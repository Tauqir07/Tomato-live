set -e
B=localhost:3000/api
j(){ node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }
p(){ curl -s -X POST $B/$1 -H "authorization: Bearer $2" -H 'content-type: application/json' -H 'idempotency-key: k1' -d "$3"; echo; }
A=$(curl -s -X POST $B/eval/actors -H 'content-type: application/json' -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":22.8,"lng":86.2}}')
RI=$(echo $A|j riders[0].id); RT=$(echo $A|j riders[0].token); SI=$(echo $A|j restaurants[0].id); ST=$(echo $A|j restaurants[0].token); CT=$(echo $A|j customers[0].token)
O=$(p orders $CT "{\"restaurant_id\":\"$SI\",\"items\":[{\"name\":\"a\",\"qty\":1,\"price\":100}]}"); OI=$(echo $O|j id)
BODY="{\"id\":\"e$OI\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$OI\",\"amount\":100}}"; T=$(date +%s)
S=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac whsec_aiopen_r2_test | awk '{print $NF}')
curl -s -X POST $B/payments/webhook -H "x-signature: t=$T,v1=$S" -d "$BODY"; echo
p riders/$RI/location $RT '{"lat":22.8,"lng":86.2}'
p orders/$OI/status $ST '{"status":"ACCEPTED"}'; p orders/$OI/status $ST '{"status":"READY"}'
sleep 2
F=$(curl -s $B/riders/$RI/offers -H "authorization: Bearer $RT"); echo $F
p riders/$RI/offers/$(echo $F|j offers[0].offer_id)/accept $RT '{}'
p orders/$OI/status $RT '{"status":"PICKED_UP"}'; p orders/$OI/status $RT '{"status":"DELIVERED"}'
p support/ask $CT "{\"order_id\":\"$OI\",\"question\":\"where is my order?\"}"
curl -s -o /dev/null -w 'docs %{http_code}\n' localhost:3000/docs/
