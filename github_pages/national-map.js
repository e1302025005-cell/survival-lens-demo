(() => {
  const mapElement = document.querySelector("#map");
  const status = document.querySelector("#map-status");
  const locationButton = document.querySelector("#location-button");
  const japanViewButton = document.querySelector("#japan-view-button");

  if (!mapElement || !status || !locationButton || !japanViewButton) return;
  if (!window.L) {
    status.textContent = "地図ライブラリを読み込めませんでした。インターネット接続を確認してください。";
    return;
  }

  const transparentTile =
    "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
  const hazardTileRoot = "https://disaportaldata.gsi.go.jp/raster/";
  const japanBounds = L.latLngBounds([23.5, 122], [46.5, 146.5]);
  const map = L.map(mapElement, {
    center: [36.2, 137.8],
    zoom: 5,
    minZoom: 5,
    maxZoom: 18,
    maxBounds: L.latLngBounds([20, 120], [48, 150]),
    maxBoundsViscosity: 0.6,
    zoomControl: false,
    scrollWheelZoom: true,
    worldCopyJump: false,
  });

  L.control.zoom({ position: "topleft" }).addTo(map);
  const baseMap = L.tileLayer("https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png", {
    minZoom: 5,
    maxZoom: 18,
    maxNativeZoom: 18,
    attribution:
      '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener noreferrer">地理院タイル（国土地理院）</a>',
    errorTileUrl: transparentTile,
    crossOrigin: false,
    updateWhenIdle: true,
    keepBuffer: 2,
  }).addTo(map);

  function hazardLayer(path, label) {
    return L.tileLayer(`${hazardTileRoot}${path}/{z}/{x}/{y}.png`, {
      minZoom: 5,
      maxZoom: 18,
      maxNativeZoom: 17,
      opacity: 0.68,
      attribution:
        '<a href="https://disaportal.gsi.go.jp/hazardmapportal/hazardmap/copyright/opendata.html" target="_blank" rel="noopener noreferrer">ハザードマップポータルサイト（国土交通省）</a>',
      errorTileUrl: transparentTile,
      crossOrigin: false,
      updateWhenIdle: true,
      keepBuffer: 1,
      pane: "hazardPane",
      className: `hazard-${label}`,
    });
  }

  map.createPane("hazardPane");
  map.getPane("hazardPane").style.zIndex = "350";

  const overlays = {
    "洪水浸水想定（想定最大規模）": hazardLayer(
      "01_flood_l2_shinsuishin_data",
      "flood",
    ),
    "土砂災害警戒区域（土石流）": hazardLayer(
      "05_dosekiryukeikaikuiki",
      "debris-flow",
    ),
    "土砂災害警戒区域（急傾斜地）": hazardLayer(
      "05_kyukeishakeikaikuiki",
      "steep-slope",
    ),
    "津波浸水想定": hazardLayer("04_tsunami_newlegend_data", "tsunami"),
    "高潮浸水想定": hazardLayer("03_hightide_l2_shinsuishin_data", "storm-surge"),
    "内水浸水想定": hazardLayer("02_naisui_data", "inland-flood"),
  };

  overlays["洪水浸水想定（想定最大規模）"].addTo(map);
  L.control.layers(null, overlays, { collapsed: true, position: "topright" }).addTo(map);

  let currentMarker = null;
  let reportedTileError = false;
  let locationFound = false;

  function setStatus(message, isError = false) {
    status.textContent = message;
    status.style.color = isError ? "#ff9ba5" : "";
  }

  function reportTileError(event) {
    if (reportedTileError) return;
    reportedTileError = true;
    console.warn("全国防災マップのタイルを取得できませんでした。", event);
    setStatus(
      "一部の地図・ハザードタイルを取得できませんでした。通信状況やデータ提供範囲をご確認ください。",
      true,
    );
  }

  map.eachLayer((layer) => {
    if (layer instanceof L.TileLayer) layer.on("tileerror", reportTileError);
  });

  baseMap.on("load", () => {
    if (!reportedTileError && !locationFound) {
      setStatus("日本全国の地図を表示中です。災害レイヤーは右上のレイヤー一覧から切り替えられます。");
    }
  });

  function showCurrentLocation(position) {
    const { latitude, longitude, accuracy } = position.coords;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      setStatus("現在地の座標を読み取れませんでした。", true);
      return;
    }

    const point = L.latLng(latitude, longitude);
    if (!japanBounds.contains(point)) {
      setStatus("現在地が地図の対象範囲（日本国内）外です。", true);
      return;
    }

    if (currentMarker) map.removeLayer(currentMarker);
    locationFound = true;
    currentMarker = L.circleMarker(point, {
      radius: 8,
      color: "#f0fbff",
      weight: 2,
      fillColor: "#168cc4",
      fillOpacity: 1,
    }).addTo(map);
    currentMarker.bindTooltip("現在地（この端末内で表示）");
    map.setView(point, Math.max(map.getZoom(), 13));
    setStatus(
      `現在地を地図に表示しました（精度 約${Math.round(accuracy)}m）。GPS座標はアプリのサーバーへ送っていません。`,
    );
  }

  function describeLocationError(error) {
    switch (error.code) {
      case error.PERMISSION_DENIED:
        return "位置情報の許可がありません。ブラウザーのサイト設定で許可してください。";
      case error.POSITION_UNAVAILABLE:
        return "現在地を取得できません。端末の位置情報設定を確認してください。";
      case error.TIMEOUT:
        return "位置情報の取得がタイムアウトしました。電波状況を確認して再試行してください。";
      default:
        return `現在地を取得できませんでした: ${error.message}`;
    }
  }

  locationButton.addEventListener("click", () => {
    if (!navigator.geolocation) {
      setStatus("このブラウザーでは位置情報を利用できません。", true);
      return;
    }
    if (!window.isSecureContext) {
      setStatus("位置情報にはHTTPSのページが必要です。", true);
      return;
    }

    locationButton.disabled = true;
    setStatus("端末の現在地を取得しています…");
    navigator.geolocation.getCurrentPosition(
      (position) => {
        try {
          showCurrentLocation(position);
        } finally {
          locationButton.disabled = false;
        }
      },
      (error) => {
        setStatus(describeLocationError(error), true);
        locationButton.disabled = false;
      },
      { enableHighAccuracy: true, maximumAge: 30000, timeout: 15000 },
    );
  });

  japanViewButton.addEventListener("click", () => {
    map.fitBounds(japanBounds, { padding: [20, 20], maxZoom: 5 });
  });

  map.whenReady(() => {
    map.fitBounds(japanBounds, { padding: [20, 20], maxZoom: 5 });
    setStatus("日本全国の地図を読み込んでいます…");
  });
})();
