#!/usr/bin/env bash
# ============================================================
# OSRM公式のcar.luaを取得し、信号回避ルーティング用に2箇所だけ書き換える。
# 公式ファイルをそのまま流用するので、著作権的にも安全＆最新版に追従できる。
#
# 変更点:
#  1. left_hand_driving = false → true   (日本は左側通行)
#  2. traffic_signal_penalty を追加      (信号1つ通過するごとに擬似的なペナルティ秒数を加算)
#     デフォルトはこの値が未設定だと2秒しか付かない(=ほぼ考慮されない)。
#     ここを大きくするほど「多少遠回りしてでも信号の少ない道」を選ぶようになる。
#     目安: 60〜120くらいから試して、遠回りしすぎるようなら下げる。
#
# 注意: sedは対象パターンが見つからなくてもエラーにならないため、OSRMのバージョンが
# 変わってcar.luaのフォーマットが変わった場合、パッチが当たらないまま「信号回避なし」の
# 標準プロファイルが黙って出来上がってしまう危険がある。そのため末尾で必ず変更後の内容を
# 検証し、想定通り書き換わっていなければエラーで停止する。
# ============================================================
set -euo pipefail

OSRM_VERSION="${OSRM_VERSION:-v5.27.1}"   # 動作確認済みのタグを指定。必要に応じて変更可
PENALTY="${TRAFFIC_SIGNAL_PENALTY:-90}"   # 信号1つあたりの疑似ペナルティ(秒)

echo "==> osrm-backend (${OSRM_VERSION}) の profiles/ を取得"
rm -rf osrm-backend-src
git clone --depth 1 --branch "${OSRM_VERSION}" https://github.com/Project-OSRM/osrm-backend.git osrm-backend-src

cd osrm-backend-src/profiles

echo "==> 左側通行(日本仕様)に変更"
sed -i.bak "s/left_hand_driving *= *false,/left_hand_driving              = true,/" car.lua

echo "==> traffic_signal_penalty = ${PENALTY} を追加"
sed -i.bak "s/u_turn_penalty *= *20,/u_turn_penalty                 = 20,\n      traffic_signal_penalty         = ${PENALTY},/" car.lua

rm -f car.lua.bak

echo "==> パッチ内容を検証"
if ! grep -q "left_hand_driving *= *true" car.lua; then
  echo "!! left_hand_driving の書き換えに失敗しました。" >&2
  echo "!! osrm-backend側でcar.luaのフォーマットが変わった可能性があります。手動で確認してください。" >&2
  exit 1
fi
if ! grep -q "traffic_signal_penalty *= *${PENALTY}" car.lua; then
  echo "!! traffic_signal_penalty の追加に失敗しました。" >&2
  echo "!! osrm-backend側でcar.luaのフォーマットが変わった可能性があります。手動で確認してください。" >&2
  exit 1
fi
echo "==> 検証OK: 2箇所とも正しく書き換わっています"

echo "==> 完成。以下を signal.lua として使う:"
cp car.lua ../../signal.lua
cp -r lib ../../lib

cd ../..
rm -rf osrm-backend-src
echo "==> ./signal.lua と ./lib/ ができました。docker-compose.yml から参照します。"
