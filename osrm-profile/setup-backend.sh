#!/usr/bin/env bash
# ============================================================
# 日本のOSMデータをダウンロードし、
#   1) 信号回避プロファイル(signal.lua) でビルド → osrm-signal/
#   2) 通常プロファイル(標準car.lua)     でビルド → osrm-normal/ (比較用、任意)
# を作る。Docker公式のosrm-backendイメージを使うのでOSRM自体のビルドは不要。
#
# 事前に ./patch-car-profile.sh を実行して signal.lua と lib/ を作っておくこと。
#
# 実行時間の目安: 日本全国データだと抽出だけで数十分〜1時間程度かかることがある。
# まずは関東など地方単位のデータ(数分で終わる)で試すのがおすすめ。
#   例: Geofabrik の地方別データ一覧 https://download.geofabrik.de/asia/japan.html
# ============================================================
set -euo pipefail

REGION_URL="${REGION_URL:-https://download.geofabrik.de/asia/japan-kanto.osm.pbf}"
DATA_NAME="${DATA_NAME:-japan-kanto}"

if [ ! -f "signal.lua" ]; then
  echo "!! signal.lua がありません。先に ./patch-car-profile.sh を実行してください。" >&2
  exit 1
fi

mkdir -p data
if [ ! -f "data/${DATA_NAME}.osm.pbf" ]; then
  echo "==> ${REGION_URL} をダウンロード"
  curl -L "${REGION_URL}" -o "data/${DATA_NAME}.osm.pbf"
fi

echo "==> [1/2] 信号回避プロファイルでビルド"
mkdir -p osrm-signal
cp "data/${DATA_NAME}.osm.pbf" osrm-signal/map.osm.pbf
cp signal.lua osrm-signal/profile.lua
cp -r lib osrm-signal/lib

docker run -t -v "$(pwd)/osrm-signal:/data" ghcr.io/project-osrm/osrm-backend osrm-extract -p /data/profile.lua /data/map.osm.pbf
docker run -t -v "$(pwd)/osrm-signal:/data" ghcr.io/project-osrm/osrm-backend osrm-partition /data/map.osrm
docker run -t -v "$(pwd)/osrm-signal:/data" ghcr.io/project-osrm/osrm-backend osrm-customize /data/map.osrm

if [ "${BUILD_NORMAL:-yes}" = "yes" ]; then
  echo "==> [2/2] 比較用: 通常プロファイル(標準car.lua)でビルド"
  mkdir -p osrm-normal
  cp "data/${DATA_NAME}.osm.pbf" osrm-normal/map.osm.pbf
  docker run -t -v "$(pwd)/osrm-normal:/data" ghcr.io/project-osrm/osrm-backend osrm-extract -p /opt/car.lua /data/map.osm.pbf
  docker run -t -v "$(pwd)/osrm-normal:/data" ghcr.io/project-osrm/osrm-backend osrm-partition /data/map.osrm
  docker run -t -v "$(pwd)/osrm-normal:/data" ghcr.io/project-osrm/osrm-backend osrm-customize /data/map.osrm
fi

echo "==> ビルド完了。次は 'docker compose up -d' でサーバーを起動してください。"
