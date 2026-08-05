---
name: security-review
description: このリポジトリ(位置情報を扱う配達ナビPWA)の変更をプライバシー/セキュリティ観点でセルフチェックする。app.jsの外部通信まわり、osrm-profile/のDocker・Caddy設定を変更した後に実行する。
---

# security-review

`.claude/rules/security.md`のチェックリストに沿って、直近の変更(`git diff`)を確認する:

1. `git diff`で変更箇所を確認する。
2. 以下を上から順にチェックする:
   - 新しい外部送信先(fetch先URL、Overpass/Nominatim/OSRM以外のドメイン)が増えていないか
   - Nominatim呼び出しのスロットル(`fetchNominatim`の1100ms待機)やデバウンス(700ms)を削っていないか
   - Overpassクエリがbbox全体取得に戻っていないか(`around`クエリの維持を確認)
   - `osrm-profile/docker-compose.yml`のポートが`127.0.0.1:`prefixを保っているか
   - `osrm-profile/Caddyfile`の`Access-Control-Allow-Origin`がワイルドカードに戻っていないか
   - `cfg`のデフォルト値(特に`osrmNormal`)が空欄以外に変更されていないか
3. 引っかかった項目があれば、該当箇所を提示して修正するかどうかユーザーに確認する。全て問題なければ「security-review: 問題なし」とだけ報告する。
