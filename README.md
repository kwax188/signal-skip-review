# シグナルスキップ配達ナビ

原付・バイク配達向けに「信号をなるべく避けた最短ルート」で音声案内するPWA。
Googleマップには信号回避のルート機能が無いので、ルーティングエンジン(OSRM)を自前で立てて実現している。

## 全体像

```
[スマホのブラウザ / ホーム画面PWA]
   ├─ 地図表示・GPS追従: Leaflet + OpenStreetMapタイル
   ├─ 住所検索: Nominatim (OSM、1req/秒を超えないよう自前でスロットル)
   ├─ ルート計算: 自前のOSRMサーバー ← ここが信号回避の心臓部
   ├─ 信号数の実測: Overpass API (OSM、経路周辺だけをaroundクエリで問い合わせ)
   └─ 音声案内: ブラウザ標準のWeb Speech API
```

信号を避ける仕組みは「OSRMのルーティング計算で、信号交差点を通過するのに擬似的な追加コスト(ペナルティ秒数)を課す」というもの。ペナルティを大きくすればするほど、多少遠回りでも信号の少ない道を優先するようになる。

## 1. フロントエンドを公開する(GitHub Pages)

1. このフォルダ一式(`index.html` / `style.css` / `app.js` / `manifest.json` / `sw.js` / `icons/`)をGitHubリポジトリにpush
2. リポジトリの Settings → Pages で公開(`main`ブランチのルート、または`docs/`)
3. `https://ユーザー名.github.io/リポジトリ名/` にアクセスできればOK
4. スマホでそのURLを開き、共有メニューから「ホーム画面に追加」でアプリのように使える

## 2. バックエンド(OSRM)を立てる — ここが本体

`osrm-profile/` フォルダを使う。VPS(さくらVPS・ConoHa・AWS Lightsailなど、月1000円前後のプランで十分)にDockerを入れて実行する想定。

```bash
cd osrm-profile

# (1) 信号回避プロファイルを作る(OSRM公式car.luaを取得して2箇所だけ書き換える)
chmod +x patch-car-profile.sh
./patch-car-profile.sh
# TRAFFIC_SIGNAL_PENALTY=120 ./patch-car-profile.sh  のように環境変数で強さを調整できる
# パッチが正しく当たったかは末尾で自動検証され、失敗時はエラーで停止する

# (2) 日本のOSMデータをダウンロードしてビルド(まずは関東など地方単位がおすすめ)
chmod +x setup-backend.sh
REGION_URL=https://download.geofabrik.de/asia/japan-kanto.osm.pbf ./setup-backend.sh
# 全国データにしたい場合は japan-latest.osm.pbf を指定(容量・処理時間が大きくなる)

# (3) サーバー起動
# Caddyfileのドメイン名とAccess-Control-Allow-Originを自分のものに書き換えてから:
docker compose up -d
```

うまく動けば `https://osrm-signal.example.com/route/v1/driving/139.767,35.681;139.700,35.690?steps=true` のようなリクエストで経路が返る。

アプリ側の設定(⚙アイコン)で、この `https://osrm-signal.example.com` を「信号回避ルート用OSRMサーバーURL」に入れる。

`osrm-signal` / `osrm-normal` コンテナのポート(5000/5001)は `127.0.0.1` にのみバインドしていて外部から直接は叩けない。公開経路はCaddy(443)のみで、Caddyfileの`Access-Control-Allow-Origin`も自分のGitHub PagesのオリジンだけにCORSを制限してある。ワイルドカード(`*`)にすると、誰でも(他サイトからでも)このOSRMサーバーを無断利用できてしまいVPSの負荷になるので推奨しない。

## 3. 信号ペナルティの調整

体感がいちばん大事な部分。`osrm-profile/patch-car-profile.sh` の `TRAFFIC_SIGNAL_PENALTY` を変えて再ビルドすれば調整できる。

| 値の目安 | 傾向 |
|---|---|
| 30〜50 | ほぼ通常の最短ルートと変わらない |
| 80〜120 | それなりに信号を避けつつ、遠回りは常識的な範囲 |
| 200以上 | かなり大回りしてでも信号を避けようとする(住宅街の細道を選びがち) |

配達エリアで実際に何度か試して、体感に合う値を探るのが早い。

## 4. 「通常ルート」比較機能について(任意)

設定画面の「通常ルート用OSRMサーバーURL」は**デフォルトで空欄**になっている。ここに何らかのOSRMサーバー(公開デモサーバーを含む)のURLを入力すると、ルート計算のたびに現在地と目的地がそのサーバーへ送信される。比較表示が不要なら空欄のままにしておくこと。比較したい場合も、できれば`osrm-normal`(このリポジトリのdocker-composeに含めている比較用コンテナ)など自分の管理下のサーバーを指定するのが望ましい。

## できていないこと・現実的な注意点

- **Nominatim / Overpass の利用制限**: どちらもOSMの無料公開サーバー。アプリ側でNominatimは1req/秒を超えないよう簡易スロットルを入れているが、複数端末から常時叩くような業務利用では[利用ポリシー](https://operations.osmfoundation.org/policies/nominatim/)に注意。本格運用するなら自前でホストするのが望ましい(READMEには含めていない、必要なら別途相談して)
- **信号「回避」であって「ゼロ」ではない**: 道路網的にどうしても信号を通らないと着けない場所は当然ある。あくまで「同じくらいの距離なら信号が少ない方を選ぶ」チューニング
- **iOSのPWA制約**: ホーム画面追加したPWAはバックグラウンドでの位置情報取得に制限がある(画面が点いている間の利用が前提)。ナビ中はScreen Wake Lock APIで画面スリープを防いでいるが、対応していないブラウザでは従来通り画面が消えると音声案内も止まる。四六時中バックグラウンドで正確に動かしたい場合は、将来的にネイティブアプリ化(Capacitor等でラップ)する余地あり
- **HTTPS必須**: GitHub Pagesがhttpsなので、OSRMサーバー側もhttpsでないとブラウザにブロックされる(`docker-compose.yml`にCaddyを含めているのはこのため)
- **原付の通行区分**: `exclude=motorway`は自動でつけているが、二段階右折や一方通行の細かい規制まではOSMデータの整備状況次第。過信せず実走で確認を
- **GPSが疎な区間の通過判定**: 交差点通過の検知は、最接近距離からの乖離をみる方式にしているため、GPSが数秒おきにしか更新されない環境でも次の案内に進みやすくなっているが、それでも完璧ではない。実走で違和感があればチューニングの余地あり
