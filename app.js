/* ============================================================
   シグナルスキップ配達ナビ
   - OSRM互換のルーティングサーバーに投げて経路を取得
   - 「信号回避」ルートと「通常最短」ルートを両方取得して比較表示
   - 信号の数はOverpass API(OpenStreetMap)から実データを取得してカウント
   - 到着まで音声で誘導(Web Speech API)
   ============================================================ */

const CFG_KEY = "signalskip_cfg_v1";
const DEFAULT_CFG = {
  osrmSignal: "",   // 信号回避用の自前OSRM(必須)
  osrmNormal: "",   // 比較用(任意)。入力すると現在地・目的地がそのサーバーに送信される
  voice: true,
  volume: 1.0
};

function loadCfg(){
  try{ return { ...DEFAULT_CFG, ...JSON.parse(localStorage.getItem(CFG_KEY) || "{}") }; }
  catch(e){ return { ...DEFAULT_CFG }; }
}
function saveCfg(cfg){ localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); }

let cfg = loadCfg();

/* ---------------- 地図初期化 ---------------- */
const map = L.map("map", { zoomControl:false, attributionControl:true }).setView([35.681236, 139.767125], 15);
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: "&copy; OpenStreetMap contributors"
}).addTo(map);

let userMarker = null;
let userLatLng = null;
let destLatLng = null;
let watchId = null;

const routeLayers = { signal: null, normal: null };
let candidateRoutes = { signal: null, normal: null }; // {coords, distance, duration, steps, signalCount}
let selectedKey = "signal";
let activeNav = null; // ナビ中の状態
let wakeLock = null;

/* ---------------- ユーティリティ ---------------- */
function haversine(a, b){
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(b[0]-a[0]);
  const dLng = toRad(b[1]-a[1]);
  const la1 = toRad(a[0]), la2 = toRad(b[0]);
  const h = Math.sin(dLat/2)**2 + Math.cos(la1)*Math.cos(la2)*Math.sin(dLng/2)**2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// 点pから線分ab(緯度経度)までの近似距離(メートル)。短距離前提の平面近似。
function distPointToSegment(p, a, b){
  const lat0 = a[0];
  const mPerDegLat = 111320;
  const mPerDegLng = 111320 * Math.cos(lat0 * Math.PI/180);
  const toXY = pt => [ (pt[1]-a[1]) * mPerDegLng, (pt[0]-a[0]) * mPerDegLat ];
  const P = toXY(p), A = [0,0], B = toXY(b);
  const ABx = B[0]-A[0], ABy = B[1]-A[1];
  const APx = P[0]-A[0], APy = P[1]-A[1];
  const len2 = ABx*ABx + ABy*ABy;
  let t = len2 === 0 ? 0 : (APx*ABx + APy*ABy) / len2;
  t = Math.max(0, Math.min(1, t));
  const Cx = A[0] + ABx*t, Cy = A[1] + ABy*t;
  return Math.hypot(P[0]-Cx, P[1]-Cy);
}
function minDistToPolyline(p, coords){
  let min = Infinity;
  for(let i=0;i<coords.length-1;i++){
    const d = distPointToSegment(p, coords[i], coords[i+1]);
    if(d < min) min = d;
  }
  return min;
}
function fmtDist(m){ return m >= 1000 ? (m/1000).toFixed(1) + " km" : Math.round(m) + " m"; }
function fmtDuration(s){
  const min = Math.round(s/60);
  return min < 60 ? `${min}分` : `${Math.floor(min/60)}時間${min%60}分`;
}
function toast(msg, ms=2200){
  const t = document.getElementById("toast");
  t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(toast._h);
  toast._h = setTimeout(()=> t.classList.add("hidden"), ms);
}
// 比較カード/ナビパネル表示中は右下の現在地ボタンと重なるので隠す(style.css: body.sheet-open)
function setSheetOpen(open){
  document.body.classList.toggle("sheet-open", open);
}

/* ---------------- 画面スリープ防止(ナビ中) ---------------- */
async function requestWakeLock(){
  if(!("wakeLock" in navigator)) return;
  try{
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", ()=>{ wakeLock = null; });
  }catch(e){ console.warn("wakeLock取得失敗", e); }
}
function releaseWakeLock(){
  if(wakeLock){ wakeLock.release().catch(()=>{}); wakeLock = null; }
}
document.addEventListener("visibilitychange", ()=>{
  if(document.visibilityState === "visible" && activeNav) requestWakeLock();
});

/* ---------------- 現在地追跡 ---------------- */
function startTracking(){
  if(!navigator.geolocation){ toast("この端末は位置情報に対応していません"); return; }
  watchId = navigator.geolocation.watchPosition(pos=>{
    const ll = [pos.coords.latitude, pos.coords.longitude];
    userLatLng = ll;
    if(!userMarker){
      userMarker = L.marker(ll, {
        icon: L.divIcon({ className:"user-marker", iconSize:[22,22] })
      }).addTo(map);
      map.setView(ll, 16);
    } else {
      userMarker.setLatLng(ll);
    }
    if(activeNav) updateNavProgress(ll);
  }, err=>{
    console.warn(err);
    toast("位置情報を取得できません。設定で許可してください");
  }, { enableHighAccuracy:true, maximumAge:1000, timeout:15000 });
}

document.getElementById("btn-locate").addEventListener("click", ()=>{
  if(userLatLng) map.setView(userLatLng, 17);
});

/* ---------------- 目的地検索 (Nominatim) ---------------- */
const searchInput = document.getElementById("search-input");
const searchResults = document.getElementById("search-results");
let searchTimer = null;
let searchToken = 0;
let lastNominatimAt = 0;

// Nominatimの利用ポリシー(1リクエスト/秒まで)を守るための簡易スロットル
async function fetchNominatim(url){
  const wait = Math.max(0, 1100 - (Date.now() - lastNominatimAt));
  if(wait > 0) await new Promise(r=>setTimeout(r, wait));
  lastNominatimAt = Date.now();
  return fetch(url, { headers: { "Accept-Language":"ja" } });
}

searchInput.addEventListener("input", ()=>{
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  if(q.length < 2){ searchResults.classList.remove("show"); return; }
  searchTimer = setTimeout(()=> runSearch(q), 700);
});

async function runSearch(q){
  const myToken = ++searchToken;
  try{
    const bias = userLatLng ? `&viewbox=${userLatLng[1]-0.2},${userLatLng[0]+0.2},${userLatLng[1]+0.2},${userLatLng[0]-0.2}&bounded=0` : "";
    const url = `https://nominatim.openstreetmap.org/search?format=json&countrycodes=jp&limit=6&q=${encodeURIComponent(q)}${bias}`;
    const res = await fetchNominatim(url);
    if(myToken !== searchToken) return; // その間に新しい入力があった古い結果は捨てる
    if(!res.ok) throw new Error(`Nominatim error ${res.status}`);
    const data = await res.json();
    searchResults.innerHTML = "";
    if(!data.length){ searchResults.classList.remove("show"); return; }
    data.forEach(item=>{
      const div = document.createElement("div");
      div.className = "result-item";
      div.textContent = item.display_name;
      div.addEventListener("click", ()=>{
        searchInput.value = item.display_name.split("、")[0];
        searchResults.classList.remove("show");
        setDestination([parseFloat(item.lat), parseFloat(item.lon)]);
      });
      searchResults.appendChild(div);
    });
    searchResults.classList.add("show");
  }catch(e){ console.error(e); toast("検索に失敗しました"); }
}

function setDestination(ll){
  destLatLng = ll;
  planRoutes();
}

// 地図の長押しでも目的地指定できるように(スマホ:ポインター長押し / PC:右クリック)
let longPressTimer = null;
let longPressLatLng = null;
const mapEl = map.getContainer();

function clearLongPress(){
  if(longPressTimer){ clearTimeout(longPressTimer); longPressTimer = null; }
}
mapEl.addEventListener("pointerdown", e=>{
  if(e.pointerType === "mouse") return; // マウスは右クリック(contextmenu)側で処理
  longPressLatLng = map.mouseEventToLatLng(e);
  longPressTimer = setTimeout(()=>{
    setDestination([longPressLatLng.lat, longPressLatLng.lng]);
    toast("この地点を目的地に設定しました");
  }, 550);
});
mapEl.addEventListener("pointermove", e=>{
  if(!longPressTimer || !longPressLatLng) return;
  const now = map.mouseEventToLatLng(e);
  if(map.distance(now, longPressLatLng) > 12) clearLongPress();
});
mapEl.addEventListener("pointerup", clearLongPress);
mapEl.addEventListener("pointercancel", clearLongPress);
map.on("contextmenu", e=>{
  setDestination([e.latlng.lat, e.latlng.lng]);
  toast("この地点を目的地に設定しました");
});

/* ---------------- ルート取得 ---------------- */
function osrmUrlFor(key){
  return key === "normal" ? cfg.osrmNormal : cfg.osrmSignal;
}

async function fetchOSRMRoute(baseUrl, profile, from, to){
  // exclude=motorway: 原付は高速道路・自動車専用道路を通れないため常に除外
  const url = `${baseUrl.replace(/\/$/,"")}/route/v1/${profile}/${from[1]},${from[0]};${to[1]},${to[0]}` +
              `?overview=full&geometries=geojson&steps=true&alternatives=false&exclude=motorway`;
  const res = await fetch(url);
  if(!res.ok) throw new Error(`OSRM error ${res.status}`);
  const data = await res.json();
  if(data.code !== "Ok" || !data.routes || !data.routes.length) throw new Error("経路が見つかりません");
  const r = data.routes[0];
  const coords = r.geometry.coordinates.map(c => [c[1], c[0]]); // [lng,lat] -> [lat,lng]
  const steps = r.legs[0].steps.map(s => ({
    instruction: buildInstruction(s),
    distance: s.distance,
    location: [s.maneuver.location[1], s.maneuver.location[0]],
    type: s.maneuver.type,
    modifier: s.maneuver.modifier
  }));
  return { coords, distance: r.distance, duration: r.duration, steps };
}

function buildInstruction(step){
  const road = step.name && step.name.length ? step.name : "この道";
  const dirMap = {
    "left":"左折", "right":"右折", "sharp left":"急な左折", "sharp right":"急な右折",
    "slight left":"やや左方向", "slight right":"やや右方向", "straight":"直進", "uturn":"Uターン"
  };
  if(step.type === "arrive") return "目的地に到着します";
  if(step.type === "depart") return `${road}を出発します`;
  const dir = dirMap[step.modifier] || "直進";
  if(step.type === "roundabout") return `ロータリーで${dir}方向に進みます`;
  return `${road}で${dir}です`;
}

// Overpassで経路周辺の信号ノード数を数える。
// 経路のサンプル点それぞれの半径18m以内(around)を直接問い合わせることで、
// 経路全体のbboxを取得する場合よりOverpassサーバーへの負荷を抑えている。
async function countSignalsNearRoute(coords){
  if(coords.length < 2) return 0;
  const sampled = coords.filter((_,i)=> i % Math.max(1, Math.floor(coords.length/300)) === 0);
  const around = sampled.map(c => `${c[0]},${c[1]}`).join(",");
  const query = `[out:json][timeout:25];node(around:18,${around})["highway"="traffic_signals"];out body;`;
  try{
    const res = await fetch("https://overpass-api.de/api/interpreter", {
      method: "POST", body: "data=" + encodeURIComponent(query)
    });
    if(!res.ok) throw new Error(`Overpass error ${res.status}`);
    const data = await res.json();
    return data.elements.length;
  }catch(e){
    console.warn("Overpass取得失敗", e);
    return null; // 取得不可時はnull(参考値なしと表示)
  }
}

async function planRoutes(){
  if(!userLatLng){ toast("現在地を取得中です。少し待ってね"); return; }
  if(!destLatLng){ toast("目的地を選んでください"); return; }
  if(!cfg.osrmSignal){
    toast("設定で信号回避用OSRMサーバーのURLを入力してください");
    document.getElementById("settings-modal").showModal();
    return;
  }
  toast("ルートを計算中…");

  const jobs = [];
  jobs.push(fetchOSRMRoute(cfg.osrmSignal, "driving", userLatLng, destLatLng)
    .then(r=>({key:"signal", r})).catch(e=>({key:"signal", error:e})));
  if(cfg.osrmNormal){
    jobs.push(fetchOSRMRoute(cfg.osrmNormal, "driving", userLatLng, destLatLng)
      .then(r=>({key:"normal", r})).catch(e=>({key:"normal", error:e})));
  }

  const results = await Promise.all(jobs);
  candidateRoutes = { signal: null, normal: null };
  for(const res of results){
    if(res.error){ console.warn(res.key, res.error); continue; }
    candidateRoutes[res.key] = res.r;
  }
  if(!candidateRoutes.signal && !candidateRoutes.normal){
    toast("ルートを取得できませんでした。OSRMサーバーの設定を確認してください");
    return;
  }

  drawRoute("signal", candidateRoutes.signal, "#3DDC97");
  drawRoute("normal", candidateRoutes.normal, "#FFB400");
  fitAllRoutes();
  showCompareCard();

  // 信号数はバックグラウンドで取得して埋める(遅いので後追い表示)
  for(const key of ["signal","normal"]){
    const rt = candidateRoutes[key];
    if(!rt) continue;
    countSignalsNearRoute(rt.coords).then(n=>{
      rt.signalCount = n;
      updateCompareStats(key);
    });
  }
}

function drawRoute(key, route, color){
  if(routeLayers[key]){ map.removeLayer(routeLayers[key]); routeLayers[key] = null; }
  if(!route) return;
  routeLayers[key] = L.polyline(route.coords, { color, weight: key===selectedKey?7:5, opacity: key===selectedKey?0.95:0.5 }).addTo(map);
}
function fitAllRoutes(){
  const all = [candidateRoutes.signal, candidateRoutes.normal].filter(Boolean);
  if(!all.length) return;
  const bounds = L.latLngBounds(all.flatMap(r=>r.coords));
  map.fitBounds(bounds, { padding:[60,60] });
}

/* ---------------- 比較カードUI ---------------- */
const compareCard = document.getElementById("compare-card");
function showCompareCard(){
  document.getElementById("nav-panel").classList.add("hidden");
  compareCard.classList.remove("hidden");
  setSheetOpen(true);
  ["signal","normal"].forEach(updateCompareStats);
  selectOption(candidateRoutes.signal ? "signal" : "normal");
}
function updateCompareStats(key){
  const row = document.getElementById(key === "signal" ? "opt-signal" : "opt-normal");
  const rt = candidateRoutes[key];
  if(!rt){ row.style.display = "none"; return; }
  row.style.display = "flex";
  row.querySelector(".stat-dist").textContent = fmtDist(rt.distance);
  row.querySelector(".stat-time").textContent = fmtDuration(rt.duration);
  row.querySelector(".stat-signals").textContent =
    rt.signalCount == null ? "信号 集計中…" : `信号 約${rt.signalCount}箇所`;
}
function selectOption(key){
  selectedKey = key;
  document.getElementById("opt-signal").classList.toggle("selected", key==="signal");
  document.getElementById("opt-normal").classList.toggle("selected", key==="normal");
  drawRoute("signal", candidateRoutes.signal, "#3DDC97");
  drawRoute("normal", candidateRoutes.normal, "#FFB400");
}
document.getElementById("opt-signal").addEventListener("click", ()=> candidateRoutes.signal && selectOption("signal"));
document.getElementById("opt-normal").addEventListener("click", ()=> candidateRoutes.normal && selectOption("normal"));

/* ---------------- ナビ開始/進行 ---------------- */
document.getElementById("btn-start-nav").addEventListener("click", ()=>{
  const rt = candidateRoutes[selectedKey];
  if(!rt){ toast("ルートが選択されていません"); return; }
  activeNav = {
    route: rt,
    key: selectedKey,
    stepIndex: 0,
    minDistToManeuver: Infinity,
    spoken300: false,
    spoken100: false
  };
  compareCard.classList.add("hidden");
  document.getElementById("nav-panel").classList.remove("hidden");
  setSheetOpen(true);
  requestWakeLock();
  speak(`案内を開始します。${rt.steps.length}回の案内があります。`);
  updateNavPanel();
});
document.getElementById("btn-stop-nav").addEventListener("click", stopNav);

function stopNav(){
  activeNav = null;
  document.getElementById("nav-panel").classList.add("hidden");
  setSheetOpen(false);
  releaseWakeLock();
  speechSynthesis.cancel();
}

const arrowMap = {
  "left":"↰","right":"↱","sharp left":"↰","sharp right":"↱",
  "slight left":"↖","slight right":"↗","straight":"↑","uturn":"↩",
  "roundabout":"⟳","arrive":"🏁","depart":"↑"
};
function updateNavPanel(){
  if(!activeNav) return;
  const step = activeNav.route.steps[activeNav.stepIndex];
  if(!step) return;
  document.getElementById("nav-arrow").textContent = arrowMap[step.modifier] || arrowMap[step.type] || "↑";
  document.getElementById("nav-distance").textContent = fmtDist(step.distance);
  document.getElementById("nav-street").textContent = step.instruction;
  document.getElementById("nav-eta").textContent = "到着 " + etaString(activeNav.route.duration);
  document.getElementById("nav-remaining").textContent = "残り " + fmtDist(activeNav.route.distance);
  document.getElementById("nav-signal-count").textContent =
    "信号 " + (activeNav.route.signalCount != null ? `約${activeNav.route.signalCount}箇所` : "--");
}
function etaString(durationSec){
  const d = new Date(Date.now() + durationSec*1000);
  return d.getHours().toString().padStart(2,"0") + ":" + d.getMinutes().toString().padStart(2,"0");
}

function updateNavProgress(userLL){
  if(!activeNav) return;
  const route = activeNav.route;
  const step = route.steps[activeNav.stepIndex];
  if(!step) return;

  // ルートから大きく外れたら再計算
  const dToRoute = minDistToPolyline(userLL, route.coords);
  if(dToRoute > 45){
    toast("ルートを外れました。再計算します");
    speak("ルートを外れました。再計算します。");
    userLatLng = userLL;
    planRoutesForReroute();
    return;
  }

  const dToManeuver = haversine(userLL, step.location);
  if(dToManeuver < activeNav.minDistToManeuver) activeNav.minDistToManeuver = dToManeuver;

  // 300m / 100m の事前案内(近い方のしきい値のみ発話。GPS更新が飛んで一気に近づいても2重に喋らない)
  if(!activeNav.spoken100 && dToManeuver <= 100){
    speak(`100メートル先、${step.instruction}`);
    activeNav.spoken100 = true;
    activeNav.spoken300 = true;
  } else if(!activeNav.spoken300 && dToManeuver <= 300){
    speak(`まもなく300メートル先、${step.instruction}`);
    activeNav.spoken300 = true;
  }

  // 通過判定: 20m以内に入った、または直近の最接近点(closest)より15m以上離れ始めたら
  // 「通過した」とみなして次のステップへ進む。GPS更新が疎で20m圏内を一度も観測できなかった
  // ケースでも、最接近距離からの乖離で通過を検出できるようにしている。
  const closest = activeNav.minDistToManeuver;
  const passed = dToManeuver <= 20 || (closest < 40 && dToManeuver > closest + 15);

  if(passed){
    speak(step.instruction);
    activeNav.stepIndex++;
    activeNav.minDistToManeuver = Infinity;
    activeNav.spoken300 = false;
    activeNav.spoken100 = false;
    if(activeNav.stepIndex >= route.steps.length){
      speak("目的地に到着しました。お疲れ様でした。");
      stopNav();
      return;
    }
  }
  updateNavPanel();
}

async function planRoutesForReroute(){
  if(!activeNav) return;
  const key = activeNav.key;
  const baseUrl = osrmUrlFor(key);
  if(!baseUrl){ toast("再計算に失敗しました"); return; }
  try{
    const rt = await fetchOSRMRoute(baseUrl, "driving", userLatLng, destLatLng);
    candidateRoutes[key] = rt;
    drawRoute(key, rt, key === "signal" ? "#3DDC97" : "#FFB400");
    activeNav = {
      route: rt, key,
      stepIndex: 0,
      minDistToManeuver: Infinity,
      spoken300: false,
      spoken100: false
    };
    updateNavPanel();
    countSignalsNearRoute(rt.coords).then(n=>{ rt.signalCount = n; updateNavPanel(); });
  }catch(e){ console.warn(e); toast("再計算に失敗しました"); }
}

/* ---------------- 音声 ---------------- */
function speak(text){
  if(!cfg.voice) return;
  if(!("speechSynthesis" in window)) return;
  // 古い案内が読み上げキューに溜まって遅れて再生されるのを防ぐため、常に直前の発話を打ち切って発話する
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "ja-JP";
  u.volume = cfg.volume;
  u.rate = 1.02;
  speechSynthesis.speak(u);
}
document.getElementById("btn-mute").addEventListener("click", (e)=>{
  cfg.voice = !cfg.voice; saveCfg(cfg);
  e.target.textContent = cfg.voice ? "🔊" : "🔇";
  if(!cfg.voice) speechSynthesis.cancel();
});

/* ---------------- 設定モーダル ---------------- */
const modal = document.getElementById("settings-modal");
document.getElementById("btn-settings").addEventListener("click", ()=>{
  document.getElementById("cfg-osrm-signal").value = cfg.osrmSignal;
  document.getElementById("cfg-osrm-normal").value = cfg.osrmNormal;
  document.getElementById("cfg-voice").checked = cfg.voice;
  document.getElementById("cfg-volume").value = Math.round(cfg.volume*100);
  document.getElementById("cfg-volume-val").textContent = Math.round(cfg.volume*100) + "%";
  modal.showModal();
});
document.getElementById("cfg-volume").addEventListener("input", e=>{
  document.getElementById("cfg-volume-val").textContent = e.target.value + "%";
});
document.getElementById("btn-close-settings").addEventListener("click", ()=>{
  cfg.osrmSignal = document.getElementById("cfg-osrm-signal").value.trim();
  cfg.osrmNormal = document.getElementById("cfg-osrm-normal").value.trim();
  cfg.voice = document.getElementById("cfg-voice").checked;
  cfg.volume = parseInt(document.getElementById("cfg-volume").value,10)/100;
  saveCfg(cfg);
  modal.close();
});

/* ---------------- 初期化 ---------------- */
startTracking();
if(!cfg.osrmSignal){
  setTimeout(()=>{
    toast("初回設定: ⚙から信号回避用OSRMサーバーを設定してください");
  }, 1200);
}
if("serviceWorker" in navigator){
  window.addEventListener("load", ()=> navigator.serviceWorker.register("sw.js").catch(()=>{}));
}
