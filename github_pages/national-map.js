(() => {
  const canvas = document.querySelector("#map-canvas");
  const context = canvas?.getContext("2d");
  const status = document.querySelector("#map-status");
  const routeResult = document.querySelector("#route-result");
  const loading = document.querySelector("#map-loading");
  const mapLocationButton = document.querySelector("#map-location-button");
  const fitButton = document.querySelector("#fit-map-button");
  const routeButton = document.querySelector("#route-button");
  const selectedRouteButton = document.querySelector("#selected-route-button");
  const zoomInButton = document.querySelector("#zoom-in-button");
  const zoomOutButton = document.querySelector("#zoom-out-button");
  const hazardKind = document.querySelector("#hazard-kind");
  const hazardLayer = document.querySelector("#hazard-layer");
  const shelterLayer = document.querySelector("#shelter-layer");
  const hazardButton = document.querySelector("#hazard-button");
  const localHazardKind = document.querySelector("#local-hazard-kind");
  const clearHazardsButton = document.querySelector("#clear-hazards-button");

  if (
    !canvas ||
    !context ||
    !status ||
    !routeResult ||
    !loading ||
    !fitButton ||
    !routeButton ||
    !selectedRouteButton ||
    !zoomInButton ||
    !zoomOutButton ||
    !hazardKind ||
    !hazardLayer ||
    !shelterLayer ||
    !hazardButton ||
    !localHazardKind ||
    !clearHazardsButton
  ) {
    return;
  }

  const TILE_SIZE = 256;
  const DATA_TILE_ZOOM = 10;
  const ROUTE_HAZARD_ZOOM = 14;
  const ROUTE_RADIUS_METERS = 2000;
  const MAX_START_SNAP_METERS = 150;
  const MAX_SHELTER_SNAP_METERS = 250;
  const LOCAL_HAZARD_RADIUS_METERS = 60;
  const STORAGE_KEY = "survival-lens-national-hazards-v1";
  const BASE_TILE_ROOT = "https://cyberjapandata.gsi.go.jp/xyz/std";
  const HAZARD_TILE_ROOT = "https://disaportaldata.gsi.go.jp/raster";
  const OVERPASS_ENDPOINTS = [
    "https://ovp.dresel.systems/api-as/interpreter",
    "https://overpass-api.de/api/interpreter",
  ];
  const HAZARD_TYPES = {
    flood: {
      title: "洪水",
      emergencyLayer: "skhb01",
      disasterCode: 1,
      rasterLayers: ["01_flood_l2_shinsuishin_data"],
    },
    landslide: {
      title: "土砂災害",
      emergencyLayer: "skhb02",
      disasterCode: 2,
      rasterLayers: ["05_dosekiryukeikaikuiki", "05_kyukeishakeikaikuiki"],
    },
    tsunami: {
      title: "津波",
      emergencyLayer: "skhb05",
      disasterCode: 5,
      rasterLayers: ["04_tsunami_newlegend_data"],
    },
    highTide: {
      title: "高潮",
      emergencyLayer: "skhb03",
      disasterCode: 3,
      rasterLayers: ["03_hightide_l2_shinsuishin_data"],
    },
    inlandFlood: {
      title: "内水氾濫",
      emergencyLayer: "skhb07",
      disasterCode: 7,
      rasterLayers: ["02_naisui_data"],
    },
  };
  const JAPAN_BOUNDS = { west: 122, south: 24, east: 146.5, north: 46.5 };
  const imageCache = new Map();
  const rasterCache = new Map();
  const rasterTileResults = new Map();
  const shelterTileCache = new Map();
  const roadQueryCache = new Map();
  let view = { lon: 137.8, lat: 36.2, zoom: 5 };
  let canvasWidth = 0;
  let canvasHeight = 0;
  let deviceScale = 1;
  let drawScheduled = false;
  let pointerStart = null;
  let dragging = false;
  let placingHazard = false;
  let currentLocation = null;
  let graph = null;
  let graphBounds = null;
  let areaRequestBounds = null;
  let roads = [];
  let emergencyShelters = [];
  let generalShelters = [];
  let selectedShelter = null;
  let focusedShelter = null;
  let activeRouteTarget = null;
  let autoRouteTarget = null;
  let routeNodeIds = [];
  let hazards = [];
  let areaRequestId = 0;
  let routeRequestId = 0;
  let autoRouteAfterAreaLoad = false;
  let reportedBaseTileError = false;

  function setStatus(message, isError = false) {
    status.textContent = message;
    status.classList.toggle("error", isError);
  }

  function setRouteResult(message, isError = false) {
    routeResult.textContent = message;
    routeResult.classList.toggle("error", isError);
  }

  function publishCameraNavigation(route = null) {
    window.dispatchEvent(
      new CustomEvent("survival-lens:navigation", { detail: route }),
    );
  }

  function selectedHazard() {
    const definition = HAZARD_TYPES[hazardKind.value];
    if (!definition) throw new Error("災害種別を選択してください。");
    return definition;
  }

  function clampLatitude(latitude) {
    return Math.max(-85.05112878, Math.min(85.05112878, latitude));
  }

  function worldPoint(lon, lat, zoom) {
    const size = TILE_SIZE * 2 ** zoom;
    const safeLatitude = clampLatitude(lat) * (Math.PI / 180);
    return {
      x: ((lon + 180) / 360) * size,
      y: ((1 - Math.asinh(Math.tan(safeLatitude)) / Math.PI) / 2) * size,
    };
  }

  function geographicPoint(x, y, zoom) {
    const size = TILE_SIZE * 2 ** zoom;
    const mercatorY = Math.PI * (1 - (2 * y) / size);
    return {
      lon: (x / size) * 360 - 180,
      lat: (Math.atan(Math.sinh(mercatorY)) * 180) / Math.PI,
    };
  }

  function canvasPoint(lon, lat) {
    const center = worldPoint(view.lon, view.lat, view.zoom);
    const point = worldPoint(lon, lat, view.zoom);
    return {
      x: canvasWidth / 2 + point.x - center.x,
      y: canvasHeight / 2 + point.y - center.y,
    };
  }

  function pointAtScreen(x, y) {
    const center = worldPoint(view.lon, view.lat, view.zoom);
    return geographicPoint(
      center.x + x - canvasWidth / 2,
      center.y + y - canvasHeight / 2,
      view.zoom,
    );
  }

  function tileForCoordinate(lon, lat, zoom) {
    const point = worldPoint(lon, lat, zoom);
    const count = 2 ** zoom;
    const x = Math.max(0, Math.min(count - 1, Math.floor(point.x / TILE_SIZE)));
    const y = Math.max(0, Math.min(count - 1, Math.floor(point.y / TILE_SIZE)));
    return {
      x,
      y,
      pixelX: Math.max(0, Math.min(255, Math.floor(point.x - x * TILE_SIZE))),
      pixelY: Math.max(0, Math.min(255, Math.floor(point.y - y * TILE_SIZE))),
    };
  }

  function tilesForBounds(bounds, zoom) {
    const topLeft = worldPoint(bounds.west, bounds.north, zoom);
    const bottomRight = worldPoint(bounds.east, bounds.south, zoom);
    const count = 2 ** zoom;
    const minX = Math.max(0, Math.floor(topLeft.x / TILE_SIZE));
    const maxX = Math.min(count - 1, Math.floor(bottomRight.x / TILE_SIZE));
    const minY = Math.max(0, Math.floor(topLeft.y / TILE_SIZE));
    const maxY = Math.min(count - 1, Math.floor(bottomRight.y / TILE_SIZE));
    const tiles = [];
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) tiles.push({ x, y });
    }
    return tiles;
  }

  function boundsAround(point, radiusMeters) {
    const latitudeDelta = radiusMeters / 111320;
    const longitudeDelta =
      radiusMeters / (111320 * Math.cos((point.lat * Math.PI) / 180));
    return {
      west: point.lon - longitudeDelta,
      south: point.lat - latitudeDelta,
      east: point.lon + longitudeDelta,
      north: point.lat + latitudeDelta,
    };
  }

  function isWithinBounds(point, bounds) {
    return (
      point.lon >= bounds.west &&
      point.lon <= bounds.east &&
      point.lat >= bounds.south &&
      point.lat <= bounds.north
    );
  }

  function haversineMeters(a, b) {
    const radians = Math.PI / 180;
    const latitude1 = a.lat * radians;
    const latitude2 = b.lat * radians;
    const deltaLatitude = (b.lat - a.lat) * radians;
    const deltaLongitude = (b.lon - a.lon) * radians;
    const value =
      Math.sin(deltaLatitude / 2) ** 2 +
      Math.cos(latitude1) *
        Math.cos(latitude2) *
        Math.sin(deltaLongitude / 2) ** 2;
    return 12710000 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
  }

  function pointNearLocalHazard(point) {
    return hazards.some(
      (hazard) =>
        haversineMeters(point, { lon: hazard.lon, lat: hazard.lat }) <=
        LOCAL_HAZARD_RADIUS_METERS,
    );
  }

  function loadLocalHazards() {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (!stored) return [];
      const parsed = JSON.parse(stored);
      if (
        !Array.isArray(parsed) ||
        parsed.some(
          (item) =>
            !item ||
            !Number.isFinite(item.lon) ||
            !Number.isFinite(item.lat) ||
            typeof item.type !== "string",
        )
      ) {
        throw new Error("保存データの形式が正しくありません。");
      }
      return parsed;
    } catch (error) {
      setStatus(
        `端末内の危険地点を読み込めませんでした: ${
          error instanceof Error ? error.message : String(error)
        }`,
        true,
      );
      return [];
    }
  }

  function saveLocalHazards(nextHazards) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(nextHazards));
      hazards = nextHazards;
      return true;
    } catch (error) {
      setStatus(
        `危険地点を端末内に保存できませんでした: ${
          error instanceof Error ? error.message : String(error)
        }`,
        true,
      );
      return false;
    }
  }

  function requestImage(url) {
    let record = imageCache.get(url);
    if (record) return record;

    const image = new Image();
    record = { image, loaded: false, failed: false };
    imageCache.set(url, record);
    while (imageCache.size > 350) {
      imageCache.delete(imageCache.keys().next().value);
    }
    image.crossOrigin = "anonymous";
    image.onload = () => {
      record.loaded = true;
      loading.hidden = true;
      scheduleDraw();
    };
    image.onerror = () => {
      record.failed = true;
      if (!reportedBaseTileError && url.startsWith(BASE_TILE_ROOT)) {
        reportedBaseTileError = true;
        setStatus("一部の地図タイルを取得できません。通信状況を確認してください。", true);
      }
    };
    image.src = url;
    return record;
  }

  function drawBaseTiles() {
    const center = worldPoint(view.lon, view.lat, view.zoom);
    const firstX = Math.floor((center.x - canvasWidth / 2) / TILE_SIZE);
    const lastX = Math.floor((center.x + canvasWidth / 2) / TILE_SIZE);
    const firstY = Math.floor((center.y - canvasHeight / 2) / TILE_SIZE);
    const lastY = Math.floor((center.y + canvasHeight / 2) / TILE_SIZE);
    const count = 2 ** view.zoom;

    for (let x = firstX; x <= lastX; x += 1) {
      if (x < 0 || x >= count) continue;
      for (let y = firstY; y <= lastY; y += 1) {
        if (y < 0 || y >= count) continue;
        const record = requestImage(`${BASE_TILE_ROOT}/${view.zoom}/${x}/${y}.png`);
        if (!record.loaded) continue;
        const screenX = x * TILE_SIZE - center.x + canvasWidth / 2;
        const screenY = y * TILE_SIZE - center.y + canvasHeight / 2;
        context.drawImage(record.image, screenX, screenY, TILE_SIZE, TILE_SIZE);
      }
    }
    context.fillStyle = "rgba(5, 13, 18, 0.48)";
    context.fillRect(0, 0, canvasWidth, canvasHeight);
  }

  function rasterTileKey(layer, zoom, x, y) {
    return `${layer}/${zoom}/${x}/${y}`;
  }

  function getRasterTile(layer, zoom, x, y) {
    const key = rasterTileKey(layer, zoom, x, y);
    let promise = rasterCache.get(key);
    if (promise) return promise;

    promise = (async () => {
      const url = `${HAZARD_TILE_ROOT}/${layer}/${zoom}/${x}/${y}.png`;
      const response = await fetch(url);
      if (response.status === 404) {
        return { missing: true, bitmap: null, alpha: null };
      }
      if (!response.ok) {
        throw new Error(`ハザードタイルを取得できませんでした (HTTP ${response.status})。`);
      }
      if (typeof createImageBitmap !== "function") {
        throw new Error("このブラウザーはハザードタイルの画素確認に対応していません。");
      }

      const bitmap = await createImageBitmap(await response.blob());
      const maskCanvas = document.createElement("canvas");
      maskCanvas.width = bitmap.width;
      maskCanvas.height = bitmap.height;
      const maskContext = maskCanvas.getContext("2d", { willReadFrequently: true });
      if (!maskContext) throw new Error("ハザード画像を解析できません。");
      maskContext.drawImage(bitmap, 0, 0);
      const rgba = maskContext.getImageData(0, 0, bitmap.width, bitmap.height).data;
      const alpha = new Uint8Array(bitmap.width * bitmap.height);
      for (let index = 0, pixel = 3; index < alpha.length; index += 1, pixel += 4) {
        alpha[index] = rgba[pixel];
      }
      return { missing: false, bitmap, alpha };
    })();

    rasterCache.set(key, promise);
    promise
      .then((tile) => rasterTileResults.set(key, tile))
      .catch((error) => {
        console.error("ハザードタイルを読み込めませんでした。", error);
        setStatus(
          `ハザードタイルを取得できませんでした: ${
            error instanceof Error ? error.message : String(error)
          }`,
          true,
        );
      })
      .finally(scheduleDraw);
    if (rasterCache.size > 100) {
      const oldest = rasterCache.keys().next().value;
      rasterCache.delete(oldest);
      rasterTileResults.delete(oldest);
    }
    return promise;
  }

  function drawHazardTiles() {
    if (!hazardLayer.checked || view.zoom < 10) return;
    const definition = selectedHazard();
    const tileZoom = Math.min(view.zoom, 17);
    const center = worldPoint(view.lon, view.lat, tileZoom);
    const firstX = Math.floor((center.x - canvasWidth / 2) / TILE_SIZE);
    const lastX = Math.floor((center.x + canvasWidth / 2) / TILE_SIZE);
    const firstY = Math.floor((center.y - canvasHeight / 2) / TILE_SIZE);
    const lastY = Math.floor((center.y + canvasHeight / 2) / TILE_SIZE);
    const count = 2 ** tileZoom;
    const tileScale = 2 ** (view.zoom - tileZoom);
    context.save();
    context.globalAlpha = 0.7;

    for (const layer of definition.rasterLayers) {
      for (let x = firstX; x <= lastX; x += 1) {
        if (x < 0 || x >= count) continue;
        for (let y = firstY; y <= lastY; y += 1) {
          if (y < 0 || y >= count) continue;
          const key = rasterTileKey(layer, tileZoom, x, y);
          const tile = rasterTileResults.get(key);
          if (tile?.bitmap && !tile.missing) {
            const screenX = (x * TILE_SIZE - center.x) * tileScale + canvasWidth / 2;
            const screenY = (y * TILE_SIZE - center.y) * tileScale + canvasHeight / 2;
            const tileSize = TILE_SIZE * tileScale;
            context.drawImage(tile.bitmap, screenX, screenY, tileSize, tileSize);
          } else {
            getRasterTile(layer, tileZoom, x, y).catch(() => {});
          }
        }
      }
    }
    context.restore();
  }

  function drawRoads() {
    if (view.zoom < 10 || roads.length === 0) return;
    const upperLeft = pointAtScreen(-10, -10);
    const lowerRight = pointAtScreen(canvasWidth + 10, canvasHeight + 10);
    const visibleBounds = {
      west: Math.min(upperLeft.lon, lowerRight.lon),
      south: Math.min(upperLeft.lat, lowerRight.lat),
      east: Math.max(upperLeft.lon, lowerRight.lon),
      north: Math.max(upperLeft.lat, lowerRight.lat),
    };
    context.save();
    context.lineCap = "round";
    context.lineJoin = "round";
    for (const majorRoads of [false, true]) {
      context.beginPath();
      for (const road of roads) {
        const geometry = road.geometry;
        if (!Array.isArray(geometry) || geometry.length < 2) continue;
        const bounds = road.bounds;
        if (
          bounds &&
          (bounds.maxlon < visibleBounds.west ||
            bounds.minlon > visibleBounds.east ||
            bounds.maxlat < visibleBounds.south ||
            bounds.minlat > visibleBounds.north)
        ) {
          continue;
        }
        const major = ["primary", "secondary", "tertiary"].includes(road.tags?.highway);
        if (major !== majorRoads) continue;
        const first = canvasPoint(geometry[0].lon, geometry[0].lat);
        context.moveTo(first.x, first.y);
        for (let index = 1; index < geometry.length; index += 1) {
          const point = canvasPoint(geometry[index].lon, geometry[index].lat);
          context.lineTo(point.x, point.y);
        }
      }
      context.strokeStyle = majorRoads
        ? "rgba(156, 177, 181, 0.78)"
        : "rgba(115, 139, 145, 0.64)";
      context.lineWidth = majorRoads ? 1.35 : 0.75;
      context.stroke();
    }
    context.restore();
  }

  function drawShelterPoint(shelter, color, radius, shape) {
    const point = canvasPoint(shelter.lon, shelter.lat);
    if (
      point.x < -10 ||
      point.x > canvasWidth + 10 ||
      point.y < -10 ||
      point.y > canvasHeight + 10
    ) {
      return;
    }
    const isSelected =
      focusedShelter === shelter || selectedShelter === shelter;
    context.save();
    if (isSelected) {
      context.beginPath();
      context.arc(point.x, point.y, radius + 5, 0, Math.PI * 2);
      context.fillStyle = "rgba(255, 255, 255, 0.2)";
      context.fill();
      context.strokeStyle = "#ffffff";
      context.lineWidth = 2;
      context.stroke();
    }

    context.beginPath();
    if (shape === "diamond") {
      context.moveTo(point.x, point.y - radius);
      context.lineTo(point.x + radius, point.y);
      context.lineTo(point.x, point.y + radius);
      context.lineTo(point.x - radius, point.y);
      context.closePath();
    } else {
      context.arc(point.x, point.y, radius, 0, Math.PI * 2);
    }
    context.shadowColor = color;
    context.shadowBlur = isSelected ? 10 : 5;
    context.fillStyle = color;
    context.fill();
    context.shadowBlur = 0;
    context.strokeStyle = "#f4f8fa";
    context.lineWidth = 2;
    context.stroke();
    context.restore();
  }

  function drawShelters() {
    if (!shelterLayer.checked) return;
    for (const shelter of generalShelters) {
      drawShelterPoint(shelter, "#d27bf2", 7, "circle");
    }
    for (const shelter of emergencyShelters) {
      drawShelterPoint(shelter, "#ffd166", 8.5, "diamond");
    }
  }

  function drawRoute() {
    if (!graph || routeNodeIds.length === 0 || !currentLocation || !selectedShelter) return;
    context.beginPath();
    const start = canvasPoint(currentLocation.lon, currentLocation.lat);
    context.moveTo(start.x, start.y);
    for (const nodeId of routeNodeIds) {
      const node = graph.nodes[nodeId];
      const point = canvasPoint(node.lon, node.lat);
      context.lineTo(point.x, point.y);
    }
    const destination = canvasPoint(selectedShelter.lon, selectedShelter.lat);
    context.lineTo(destination.x, destination.y);
    context.strokeStyle = "#76f2b8";
    context.lineWidth = 3.2;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.stroke();
  }

  function drawLocation() {
    if (!currentLocation) return;
    const point = canvasPoint(currentLocation.lon, currentLocation.lat);
    const metersPerPixel =
      (156543.03 * Math.cos((currentLocation.lat * Math.PI) / 180)) / 2 ** view.zoom;
    const radius = Math.min(60, (currentLocation.accuracy || 0) / metersPerPixel);
    if (radius > 2) {
      context.beginPath();
      context.arc(point.x, point.y, radius, 0, Math.PI * 2);
      context.fillStyle = "rgba(77, 194, 255, 0.13)";
      context.fill();
      context.strokeStyle = "rgba(77, 194, 255, 0.45)";
      context.lineWidth = 1;
      context.stroke();
    }
    context.beginPath();
    context.arc(point.x, point.y, 6, 0, Math.PI * 2);
    context.fillStyle = "#54c8ff";
    context.fill();
    context.strokeStyle = "#f0fbff";
    context.lineWidth = 2;
    context.stroke();
  }

  function drawLocalHazards() {
    for (const hazard of hazards) {
      const point = canvasPoint(hazard.lon, hazard.lat);
      if (point.x < -20 || point.x > canvasWidth + 20 || point.y < -20 || point.y > canvasHeight + 20) {
        continue;
      }
      context.beginPath();
      context.arc(point.x, point.y, 7, 0, Math.PI * 2);
      context.fillStyle = hazard.type === "火災候補" ? "#ff755f" : "#ffcf70";
      context.fill();
      context.strokeStyle = "#251b16";
      context.lineWidth = 2;
      context.stroke();
    }
  }

  function drawMap() {
    if (canvasWidth === 0 || canvasHeight === 0) return;
    context.clearRect(0, 0, canvasWidth, canvasHeight);
    context.fillStyle = "#0b151a";
    context.fillRect(0, 0, canvasWidth, canvasHeight);
    drawBaseTiles();
    drawHazardTiles();
    drawRoads();
    drawRoute();
    drawShelters();
    drawLocalHazards();
    drawLocation();
  }

  function scheduleDraw() {
    if (drawScheduled) return;
    drawScheduled = true;
    window.requestAnimationFrame(() => {
      drawScheduled = false;
      drawMap();
    });
  }

  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    deviceScale = Math.min(window.devicePixelRatio || 1, 2);
    canvasWidth = rect.width;
    canvasHeight = rect.height;
    canvas.width = Math.round(canvasWidth * deviceScale);
    canvas.height = Math.round(canvasHeight * deviceScale);
    context.setTransform(deviceScale, 0, 0, deviceScale, 0, 0);
    scheduleDraw();
  }

  function setCenter(lon, lat) {
    view.lon = lon;
    view.lat = lat;
  }

  function fitJapan() {
    setCenter(137.8, 36.2);
    view.zoom = 5;
    routeNodeIds = [];
    selectedShelter = null;
    focusedShelter = null;
    activeRouteTarget = null;
    autoRouteTarget = null;
    autoRouteAfterAreaLoad = false;
    updateSelectedRouteButton();
    publishCameraNavigation();
    setStatus("全国地図を表示中です。現在地を取得すると周辺を拡大します。");
    scheduleDraw();
  }

  function zoomBy(delta, screenPoint = null) {
    const nextZoom = Math.max(5, Math.min(18, view.zoom + delta));
    if (nextZoom === view.zoom) return;
    const anchor = screenPoint || { x: canvasWidth / 2, y: canvasHeight / 2 };
    const before = pointAtScreen(anchor.x, anchor.y);
    view.zoom = nextZoom;
    const world = worldPoint(before.lon, before.lat, nextZoom);
    const center = {
      x: world.x - (anchor.x - canvasWidth / 2),
      y: world.y - (anchor.y - canvasHeight / 2),
    };
    const centerGeographic = geographicPoint(center.x, center.y, nextZoom);
    setCenter(centerGeographic.lon, centerGeographic.lat);
    scheduleDraw();
  }

  function pointNearShelter(screenPoint) {
    if (!shelterLayer.checked) return null;
    for (const shelter of [...emergencyShelters, ...generalShelters]) {
      const point = canvasPoint(shelter.lon, shelter.lat);
      if (Math.hypot(point.x - screenPoint.x, point.y - screenPoint.y) <= 12) {
        return shelter;
      }
    }
    return null;
  }

  function updateSelectedRouteButton() {
    selectedRouteButton.disabled =
      !focusedShelter ||
      !currentLocation ||
      !graph ||
      !graphBounds ||
      !isWithinBounds(currentLocation, graphBounds);
  }

  function selectMapShelter(shelter) {
    focusedShelter = shelter;
    updateSelectedRouteButton();
    scheduleDraw();
    if (!shelter) {
      setRouteResult("避難所の選択を解除しました。");
      return;
    }
    const compatibilityNote = shelter.emergency
      ? ""
      : " 一般避難所は選択した災害への対応可否が不明です。";
    setRouteResult(
      `${shelter.name} · ${shelter.type}${shelter.address ? ` · ${shelter.address}` : ""} · 選択中。「選択地点へルート」で経路を表示できます。${compatibilityNote}`,
    );
  }

  function registerHazard(point) {
    const next = [
      ...hazards,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        type: localHazardKind.value,
        lon: point.lon,
        lat: point.lat,
        createdAt: new Date().toISOString(),
      },
    ];
    if (!saveLocalHazards(next)) return;
    routeNodeIds = [];
    selectedShelter = null;
    focusedShelter = null;
    activeRouteTarget = null;
    autoRouteTarget = null;
    autoRouteAfterAreaLoad = false;
    updateSelectedRouteButton();
    publishCameraNavigation();
    setRouteResult("危険地点を端末内に保存しました。");
    setStatus(`${localHazardKind.value}を地図に登録しました（この端末内のみ）。`);
    setPlacementMode(false);
    scheduleDraw();
  }

  function setPlacementMode(enabled) {
    placingHazard = enabled;
    hazardButton.setAttribute("aria-pressed", String(enabled));
    hazardButton.classList.toggle("primary", enabled);
    canvas.classList.toggle("placing-hazard", enabled);
    if (enabled) {
      setStatus("地図をタップして危険地点を登録してください。登録はこの端末内に保存されます。");
    }
  }

  function tileCoordinateUrl(layer, x, y) {
    return `https://cyberjapandata.gsi.go.jp/xyz/${layer}/${DATA_TILE_ZOOM}/${x}/${y}.geojson`;
  }

  function getShelterTile(layer, x, y) {
    const url = tileCoordinateUrl(layer, x, y);
    let promise = shelterTileCache.get(url);
    if (promise) return promise;

    promise = (async () => {
      const response = await fetch(url);
      if (response.status === 404) return [];
      if (!response.ok) {
        throw new Error(`避難所データを取得できませんでした (HTTP ${response.status})。`);
      }
      const collection = await response.json();
      if (!collection || !Array.isArray(collection.features)) {
        throw new Error("避難所データの形式が正しくありません。");
      }
      return collection.features;
    })();
    shelterTileCache.set(url, promise);
    if (shelterTileCache.size > 80) {
      shelterTileCache.delete(shelterTileCache.keys().next().value);
    }
    return promise;
  }

  function parseShelterFeatures(features, bounds, isEmergency, disasterCode) {
    const result = [];
    for (const feature of features) {
      const coordinates = feature?.geometry?.coordinates;
      if (
        feature?.geometry?.type !== "Point" ||
        !Array.isArray(coordinates) ||
        !Number.isFinite(coordinates[0]) ||
        !Number.isFinite(coordinates[1])
      ) {
        continue;
      }
      const point = { lon: coordinates[0], lat: coordinates[1] };
      if (!isWithinBounds(point, bounds)) continue;
      const properties = feature.properties || {};
      if (isEmergency && properties[`disaster${disasterCode}`] !== 1) continue;
      result.push({
        lon: point.lon,
        lat: point.lat,
        name: typeof properties.name === "string" ? properties.name : "名称未登録",
        address: typeof properties.address === "string" ? properties.address : "",
        type: isEmergency ? "指定緊急避難場所" : "指定一般避難所",
        emergency: isEmergency,
      });
    }
    return result;
  }

  async function loadShelters(bounds, definition) {
    const tiles = tilesForBounds(bounds, DATA_TILE_ZOOM);
    const requests = [];
    for (const tile of tiles) {
      requests.push({
        layer: "sih",
        promise: getShelterTile("sih", tile.x, tile.y),
      });
      requests.push({
        layer: definition.emergencyLayer,
        promise: getShelterTile(definition.emergencyLayer, tile.x, tile.y),
      });
    }

    const results = await Promise.all(
      requests.map(async (request) => ({
        layer: request.layer,
        features: await request.promise,
      })),
    );
    const emergency = [];
    const general = [];
    const seenEmergency = new Set();
    const seenGeneral = new Set();
    for (const result of results) {
      const isEmergency = result.layer === definition.emergencyLayer;
      const shelters = parseShelterFeatures(
        result.features,
        bounds,
        isEmergency,
        definition.disasterCode,
      );
      const target = isEmergency ? emergency : general;
      const seen = isEmergency ? seenEmergency : seenGeneral;
      for (const shelter of shelters) {
        const key = `${shelter.name}|${shelter.lon.toFixed(6)}|${shelter.lat.toFixed(6)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        target.push(shelter);
      }
    }
    return { emergency, general };
  }

  function roadCacheKey(bounds) {
    return [
      bounds.south.toFixed(4),
      bounds.west.toFixed(4),
      bounds.north.toFixed(4),
      bounds.east.toFixed(4),
    ].join(",");
  }

  async function fetchRoadWays(bounds) {
    const query =
      `[out:json][timeout:25];way` +
      `["highway"~"^(footway|path|pedestrian|steps|cycleway|track|living_street|residential|unclassified|service|tertiary|secondary|primary)$"]` +
      `["access"!~"^(private|no)$"]["foot"!~"^(private|no)$"]` +
      `(${bounds.south},${bounds.west},${bounds.north},${bounds.east});out geom;`;
    let lastError = null;

    for (const endpoint of OVERPASS_ENDPOINTS) {
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 30000);
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ data: query }),
          signal: controller.signal,
        });
        const text = await response.text();
        if (!response.ok) {
          throw new Error(`道路データ配信元がHTTP ${response.status}を返しました。`);
        }
        let result;
        try {
          result = JSON.parse(text);
        } catch {
          throw new Error("道路データ配信元からJSON以外の応答が返りました。");
        }
        if (!Array.isArray(result.elements)) {
          throw new Error("道路データの形式が正しくありません。");
        }
        const ways = result.elements.filter(
          (element) =>
            element.type === "way" &&
            Array.isArray(element.nodes) &&
            Array.isArray(element.geometry) &&
            element.nodes.length === element.geometry.length,
        );
        if (ways.length === 0) {
          throw new Error("この範囲では経路計算に使える道路が見つかりません。");
        }
        return ways;
      } catch (error) {
        lastError = error;
        console.warn(`道路データ配信元 ${endpoint} を利用できませんでした。`, error);
      } finally {
        window.clearTimeout(timeoutId);
      }
    }

    throw new Error(
      `周辺道路を取得できませんでした。通信状況を確認して再試行してください。${
        lastError instanceof Error ? ` (${lastError.message})` : ""
      }`,
    );
  }

  function loadRoadWays(bounds) {
    const key = roadCacheKey(bounds);
    let promise = roadQueryCache.get(key);
    if (promise) return promise;
    promise = fetchRoadWays(bounds).catch((error) => {
      roadQueryCache.delete(key);
      throw error;
    });
    roadQueryCache.set(key, promise);
    return promise;
  }

  function createGraph(ways) {
    const nodes = [];
    const nodeById = new Map();
    const adjacency = [];
    const edgeKeys = new Set();

    function getNode(id, coordinate) {
      let index = nodeById.get(id);
      if (index !== undefined) return index;
      index = nodes.length;
      nodeById.set(id, index);
      nodes.push({ lon: coordinate.lon, lat: coordinate.lat });
      adjacency.push([]);
      return index;
    }

    for (const way of ways) {
      const tags = way.tags || {};
      if (
        way.geometry.some(
          (coordinate) =>
            !Number.isFinite(coordinate.lon) || !Number.isFinite(coordinate.lat),
        ) ||
        tags.foot === "no" ||
        tags.foot === "private" ||
        tags.access === "no" ||
        tags.access === "private"
      ) {
        continue;
      }
      const indices = way.nodes.map((id, index) => getNode(id, way.geometry[index]));
      const footDirection = tags["oneway:foot"];
      for (let index = 0; index < indices.length - 1; index += 1) {
        const from = indices[index];
        const to = indices[index + 1];
        if (from === to) continue;
        const key = from < to ? `${from}:${to}` : `${to}:${from}`;
        if (edgeKeys.has(key)) continue;
        edgeKeys.add(key);
        const distance = haversineMeters(nodes[from], nodes[to]);
        if (distance <= 0 || distance > 500) continue;
        if (footDirection !== "-1") adjacency[from].push({ to, distance });
        if (footDirection !== "yes") adjacency[to].push({ to: from, distance });
      }
    }
    return { nodes, adjacency };
  }

  function nearestNode(point) {
    let bestIndex = -1;
    let bestDistance = Infinity;
    const longitudeScale = 111320 * Math.cos((point.lat * Math.PI) / 180);
    for (let index = 0; index < graph.nodes.length; index += 1) {
      const node = graph.nodes[index];
      const dx = (node.lon - point.lon) * longitudeScale;
      const dy = (node.lat - point.lat) * 111320;
      const distance = Math.hypot(dx, dy);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    }
    return { index: bestIndex, distance: bestDistance };
  }

  function createMinHeap() {
    const values = [];
    return {
      push(item) {
        values.push(item);
        let index = values.length - 1;
        while (index > 0) {
          const parent = Math.floor((index - 1) / 2);
          if (values[parent].distance <= item.distance) break;
          values[index] = values[parent];
          index = parent;
        }
        values[index] = item;
      },
      pop() {
        if (values.length === 0) return null;
        const first = values[0];
        const last = values.pop();
        if (values.length > 0 && last) {
          let index = 0;
          while (true) {
            const left = index * 2 + 1;
            const right = left + 1;
            if (left >= values.length) break;
            const child =
              right < values.length && values[right].distance < values[left].distance
                ? right
                : left;
            if (values[child].distance >= last.distance) break;
            values[index] = values[child];
            index = child;
          }
          values[index] = last;
        }
        return first;
      },
      get size() {
        return values.length;
      },
    };
  }

  async function loadHazardMask(bounds, definition) {
    const tiles = tilesForBounds(bounds, ROUTE_HAZARD_ZOOM);
    const entries = [];
    for (const layer of definition.rasterLayers) {
      for (const tile of tiles) {
        entries.push({
          layer,
          x: tile.x,
          y: tile.y,
          promise: getRasterTile(layer, ROUTE_HAZARD_ZOOM, tile.x, tile.y),
        });
      }
    }
    const loaded = await Promise.all(
      entries.map(async (entry) => ({
        layer: entry.layer,
        x: entry.x,
        y: entry.y,
        tile: await entry.promise,
      })),
    );
    const tileMap = new Map();
    let missing = 0;
    for (const entry of loaded) {
      tileMap.set(
        rasterTileKey(entry.layer, ROUTE_HAZARD_ZOOM, entry.x, entry.y),
        entry.tile,
      );
      if (entry.tile.missing) missing += 1;
    }
    return { definition, tiles: tileMap, missing };
  }

  function pointInRasterHazard(point, mask) {
    for (const layer of mask.definition.rasterLayers) {
      const tilePosition = tileForCoordinate(point.lon, point.lat, ROUTE_HAZARD_ZOOM);
      const tile = mask.tiles.get(
        rasterTileKey(layer, ROUTE_HAZARD_ZOOM, tilePosition.x, tilePosition.y),
      );
      if (!tile || tile.missing || !tile.alpha) continue;
      const index = tilePosition.pixelY * TILE_SIZE + tilePosition.pixelX;
      if (tile.alpha[index] > 0) return true;
    }
    return false;
  }

  function pointInAnyHazard(point, mask) {
    return pointNearLocalHazard(point) || pointInRasterHazard(point, mask);
  }

  function segmentIsHazardous(a, b, distance, mask, edgeCache, edgeKey) {
    if (edgeCache.has(edgeKey)) return edgeCache.get(edgeKey);
    const steps = Math.max(1, Math.ceil(distance / 12));
    let blocked = false;
    for (let step = 0; step <= steps; step += 1) {
      const fraction = step / steps;
      const point = {
        lon: a.lon + (b.lon - a.lon) * fraction,
        lat: a.lat + (b.lat - a.lat) * fraction,
      };
      if (pointInAnyHazard(point, mask)) {
        blocked = true;
        break;
      }
    }
    edgeCache.set(edgeKey, blocked);
    return blocked;
  }

  function dijkstra(startIndex, mask) {
    const distances = new Float64Array(graph.nodes.length);
    distances.fill(Infinity);
    const previous = new Int32Array(graph.nodes.length);
    previous.fill(-1);
    const heap = createMinHeap();
    const edgeCache = new Map();
    distances[startIndex] = 0;
    heap.push({ node: startIndex, distance: 0 });

    while (heap.size > 0) {
      const current = heap.pop();
      if (!current || current.distance !== distances[current.node]) continue;
      for (const edge of graph.adjacency[current.node]) {
        const from = graph.nodes[current.node];
        const to = graph.nodes[edge.to];
        const key =
          current.node < edge.to
            ? `${current.node}:${edge.to}`
            : `${edge.to}:${current.node}`;
        if (segmentIsHazardous(from, to, edge.distance, mask, edgeCache, key)) continue;
        const nextDistance = current.distance + edge.distance;
        if (nextDistance >= distances[edge.to]) continue;
        distances[edge.to] = nextDistance;
        previous[edge.to] = current.node;
        heap.push({ node: edge.to, distance: nextDistance });
      }
    }
    return { distances, previous };
  }

  function siteRouteConnectorIsHazardous(point, node, distance, mask, key) {
    return segmentIsHazardous(point, node, distance, mask, new Map(), key);
  }

  async function calculateRoute(requestedShelter = null) {
    if (!currentLocation) {
      setRouteResult("先に現在地を取得してください。", true);
      return;
    }
    if (!graph || !graphBounds || !isWithinBounds(currentLocation, graphBounds)) {
      await loadAreaData(currentLocation);
      if (!graph) return;
    }
    if (
      requestedShelter &&
      (!Number.isFinite(requestedShelter.lon) ||
        !Number.isFinite(requestedShelter.lat) ||
        typeof requestedShelter.name !== "string" ||
        typeof requestedShelter.type !== "string")
    ) {
      setRouteResult("選択した避難所の情報を読み取れませんでした。", true);
      return;
    }
    if (!requestedShelter && emergencyShelters.length === 0) {
      setRouteResult(
        "この地域に災害種別が一致する指定緊急避難場所がありません。地図上の指定一般避難所は災害への対応可否が不明なため、ルート先にはしていません。",
        true,
      );
      return;
    }

    const requestId = ++routeRequestId;
    const locationAtStart = currentLocation;
    const graphAtStart = graph;
    const boundsAtStart = graphBounds;
    const emergencySheltersAtStart = emergencyShelters;
    const generalSheltersAtStart = generalShelters;
    const hazardValueAtStart = hazardKind.value;
    const isCurrentRequest = () =>
      requestId === routeRequestId &&
      currentLocation === locationAtStart &&
      graph === graphAtStart &&
      graphBounds === boundsAtStart &&
      emergencyShelters === emergencySheltersAtStart &&
      generalShelters === generalSheltersAtStart &&
      hazardKind.value === hazardValueAtStart;
    routeButton.disabled = true;
    selectedRouteButton.disabled = true;
    routeNodeIds = [];
    selectedShelter = null;
    activeRouteTarget = null;
    publishCameraNavigation();
    const definition = selectedHazard();
    setRouteResult(`${definition.title}のハザードデータを読み込み、経路を計算しています…`);
    scheduleDraw();

    try {
      const mask = await loadHazardMask(boundsAtStart, definition);
      if (!isCurrentRequest()) return;
      if (pointInAnyHazard(currentLocation, mask)) {
        setRouteResult(
          `現在地が${definition.title}の公表区域または登録地点内です。地図と自治体の最新情報を確認してください。`,
          true,
        );
        return;
      }

      const startNode = nearestNode(currentLocation);
      if (startNode.index < 0 || startNode.distance > MAX_START_SNAP_METERS) {
        setRouteResult("現在地の近くに歩行可能な道路データがありません。", true);
        return;
      }
      if (
        siteRouteConnectorIsHazardous(
          currentLocation,
          graph.nodes[startNode.index],
          startNode.distance,
          mask,
          "start-connector",
        )
      ) {
        setRouteResult("現在地から道路への接続区間が危険区域と交差しています。", true);
        return;
      }

      await new Promise((resolve) => window.setTimeout(resolve, 0));
      if (!isCurrentRequest()) return;
      const result = dijkstra(startNode.index, mask);
      let best = null;
      const sheltersToSearch = requestedShelter
        ? [requestedShelter]
        : emergencyShelters;
      for (const shelter of sheltersToSearch) {
        const point = { lon: shelter.lon, lat: shelter.lat };
        if (pointInAnyHazard(point, mask)) continue;
        const target = nearestNode(point);
        if (target.index < 0 || target.distance > MAX_SHELTER_SNAP_METERS) continue;
        if (
          siteRouteConnectorIsHazardous(
            point,
            graph.nodes[target.index],
            target.distance,
            mask,
            `shelter-${shelter.name}`,
          )
        ) {
          continue;
        }
        const pathDistance = result.distances[target.index];
        if (!Number.isFinite(pathDistance)) continue;
        const totalDistance = startNode.distance + pathDistance + target.distance;
        if (!best || totalDistance < best.distance) {
          best = { shelter, targetIndex: target.index, distance: totalDistance };
        }
      }

      if (!best) {
        setRouteResult(
          requestedShelter
            ? `選択した避難所「${requestedShelter.name}」への安全な経路を計算できませんでした。自治体の避難情報を確認してください。`
            : "選択したハザードを避けて到達できる避難場所が見つかりません。自治体の避難情報を確認してください。",
          true,
        );
        return;
      }

      const path = [];
      let node = best.targetIndex;
      while (node !== -1) {
        path.push(node);
        if (node === startNode.index) break;
        node = result.previous[node];
      }
      if (path[path.length - 1] !== startNode.index) {
        throw new Error("経路を復元できませんでした。");
      }
      if (!isCurrentRequest()) return;
      routeNodeIds = path.reverse();
      selectedShelter = best.shelter;
      activeRouteTarget = requestedShelter ? best.shelter : null;
      const minutes = Math.max(1, Math.round(best.distance / 70));
      publishCameraNavigation({
        destination: best.shelter.name,
        distanceMeters: best.distance,
        minutes,
        missingHazardTiles: mask.missing,
        points: [
          { lon: currentLocation.lon, lat: currentLocation.lat },
          ...routeNodeIds.map((index) => ({
            lon: graph.nodes[index].lon,
            lat: graph.nodes[index].lat,
          })),
          { lon: best.shelter.lon, lat: best.shelter.lat },
        ],
      });
      const missingNotice =
        mask.missing > 0
          ? ` ハザード未整備・未取得タイルが${mask.missing}枚あります。`
          : "";
      const routeLabel = requestedShelter
        ? `選択地点: ${best.shelter.name}（${best.shelter.type}）`
        : `候補: ${best.shelter.name}（指定緊急避難場所）`;
      const compatibilityNotice =
        requestedShelter && !best.shelter.emergency
          ? " この一般避難所の災害対応可否は確認できません。"
          : "";
      setRouteResult(
        `${routeLabel} · 約${(
          best.distance / 1000
        ).toFixed(2)} km · 徒歩約${minutes}分。${definition.title}を避ける参考経路です。${compatibilityNotice}${missingNotice}安全は保証されません。`,
      );
      scheduleDraw();
    } catch (error) {
      if (!isCurrentRequest()) return;
      console.error("全国避難経路の計算に失敗しました。", error);
      setRouteResult(
        `経路を計算できませんでした: ${
          error instanceof Error ? error.message : String(error)
        }`,
        true,
      );
    } finally {
      if (isCurrentRequest()) {
        routeButton.disabled = !graph || emergencyShelters.length === 0;
        updateSelectedRouteButton();
      }
    }
  }

  async function loadAreaData(point) {
    const requestId = ++areaRequestId;
    routeRequestId += 1;
    const bounds = boundsAround(point, ROUTE_RADIUS_METERS);
    areaRequestBounds = bounds;
    graph = null;
    graphBounds = null;
    roads = [];
    emergencyShelters = [];
    generalShelters = [];
    routeNodeIds = [];
    selectedShelter = null;
    focusedShelter = null;
    updateSelectedRouteButton();
    publishCameraNavigation();
    routeButton.disabled = true;
    setStatus("現在地周辺の道路・避難所データを取得しています…");
    setRouteResult("道路グラフと災害種別に対応する避難場所を準備しています…");
    scheduleDraw();

    const definition = selectedHazard();
    const [roadResult, shelterResult] = await Promise.allSettled([
      loadRoadWays(bounds),
      loadShelters(bounds, definition),
    ]);
    if (requestId !== areaRequestId) return;
    areaRequestBounds = null;

    if (roadResult.status === "rejected") {
      autoRouteAfterAreaLoad = false;
      autoRouteTarget = null;
      const error = roadResult.reason;
      console.error("全国避難マップの道路データ取得に失敗しました。", error);
      setStatus(
        `周辺道路を取得できませんでした: ${
          error instanceof Error ? error.message : String(error)
        }`,
        true,
      );
      setRouteResult("道路データがないため、経路は計算できません。通信を確認して再試行してください。", true);
      return;
    }

    roads = roadResult.value;
    graph = createGraph(roads);
    graphBounds = bounds;
    if (graph.nodes.length === 0 || !graph.adjacency.some((edges) => edges.length > 0)) {
      autoRouteAfterAreaLoad = false;
      autoRouteTarget = null;
      setStatus("歩行可能な道路グラフを作成できませんでした。", true);
      setRouteResult("道路データがないため、経路は計算できません。", true);
      scheduleDraw();
      return;
    }
    if (shelterResult.status === "rejected") {
      autoRouteAfterAreaLoad = false;
      autoRouteTarget = null;
      const error = shelterResult.reason;
      console.error("全国避難マップの避難所データ取得に失敗しました。", error);
      setStatus(
        `道路は取得しましたが、避難所データを取得できませんでした: ${
          error instanceof Error ? error.message : String(error)
        }`,
        true,
      );
      setRouteResult("避難所データがないため、目的地を選べません。時間をおいて再試行してください。", true);
      scheduleDraw();
      return;
    }

    emergencyShelters = shelterResult.value.emergency;
    generalShelters = shelterResult.value.general;
    routeButton.disabled = graph.nodes.length === 0 || emergencyShelters.length === 0;
    setStatus(
      `周辺データを表示中 · 道路 ${roads.length.toLocaleString()}区間 · ${definition.title}対応の緊急避難場所 ${emergencyShelters.length}件 · 一般避難所 ${generalShelters.length}件`,
    );
    if (emergencyShelters.length === 0) {
      setRouteResult(
        "この範囲で選択中の災害に対応する指定緊急避難場所が見つかりません。地図上の一般避難所は災害種別の対応を確認できません。",
        true,
      );
    } else {
      setRouteResult("避難所候補を検索できます。避難所の開設状況は別途確認してください。");
    }
    scheduleDraw();
    if (autoRouteAfterAreaLoad) {
      autoRouteAfterAreaLoad = false;
      const target = autoRouteTarget;
      autoRouteTarget = null;
      if (target) void calculateRoute(target);
      else if (emergencyShelters.length > 0) void calculateRoute();
    }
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

  function setCurrentLocation(latitude, longitude, accuracy = 0) {
    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      !Number.isFinite(accuracy)
    ) {
      setStatus("現在地の座標を読み取れませんでした。", true);
      return;
    }
    if (
      latitude < JAPAN_BOUNDS.south ||
      latitude > JAPAN_BOUNDS.north ||
      longitude < JAPAN_BOUNDS.west ||
      longitude > JAPAN_BOUNDS.east
    ) {
      setStatus("現在地が地図の対象範囲（日本国内）外です。", true);
      return;
    }

    const nextLocation = { lat: latitude, lon: longitude, accuracy };
    const locationIsInLoadedArea =
      graph !== null &&
      graphBounds !== null &&
      isWithinBounds(nextLocation, graphBounds);
    const locationIsInRequestedArea =
      areaRequestBounds !== null &&
      isWithinBounds(nextLocation, areaRequestBounds);
    const areaDataIsReusable =
      locationIsInLoadedArea || locationIsInRequestedArea;
    const shouldRecalculateRoute =
      !areaDataIsReusable &&
      (routeNodeIds.length > 0 || autoRouteAfterAreaLoad);
    const routeTargetToPreserve = activeRouteTarget || autoRouteTarget;

    if (areaDataIsReusable && currentLocation) {
      Object.assign(currentLocation, nextLocation);
    } else {
      currentLocation = nextLocation;
    }
    view.zoom = Math.max(view.zoom, 13);
    setCenter(longitude, latitude);
    scheduleDraw();
    if (areaDataIsReusable) {
      setStatus(`現在地を追跡中（精度 約${Math.round(accuracy)}m）。`);
      return;
    }

    autoRouteAfterAreaLoad = shouldRecalculateRoute;
    autoRouteTarget = shouldRecalculateRoute ? routeTargetToPreserve : null;
    routeNodeIds = [];
    selectedShelter = null;
    focusedShelter = null;
    activeRouteTarget = null;
    updateSelectedRouteButton();
    publishCameraNavigation();
    setStatus(`現在地へ移動しました（精度 約${Math.round(accuracy)}m）。周辺データを読み込みます。`);
    void loadAreaData(currentLocation);
  }

  if (mapLocationButton) {
    mapLocationButton.addEventListener("click", () => {
      if (!navigator.geolocation) {
        setStatus("このブラウザーでは位置情報を利用できません。", true);
        return;
      }
      if (!window.isSecureContext) {
        setStatus("位置情報にはHTTPSのページが必要です。", true);
        return;
      }

      mapLocationButton.disabled = true;
      setStatus("端末の現在地を取得しています…");
      navigator.geolocation.getCurrentPosition(
        (position) => {
          try {
            setCurrentLocation(
              position.coords.latitude,
              position.coords.longitude,
              position.coords.accuracy,
            );
          } finally {
            mapLocationButton.disabled = false;
          }
        },
        (error) => {
          setStatus(describeLocationError(error), true);
          mapLocationButton.disabled = false;
        },
        { enableHighAccuracy: true, maximumAge: 30000, timeout: 15000 },
      );
    });
  }

  fitButton.addEventListener("click", fitJapan);
  zoomInButton.addEventListener("click", () => zoomBy(1));
  zoomOutButton.addEventListener("click", () => zoomBy(-1));
  routeButton.addEventListener("click", () => void calculateRoute());
  selectedRouteButton.addEventListener("click", () => {
    if (focusedShelter) void calculateRoute(focusedShelter);
  });
  hazardLayer.addEventListener("change", scheduleDraw);
  shelterLayer.addEventListener("change", scheduleDraw);
  hazardKind.addEventListener("change", () => {
    routeNodeIds = [];
    selectedShelter = null;
    focusedShelter = null;
    activeRouteTarget = null;
    autoRouteTarget = null;
    autoRouteAfterAreaLoad = false;
    updateSelectedRouteButton();
    publishCameraNavigation();
    if (currentLocation) void loadAreaData(currentLocation);
    else {
      setRouteResult("現在地を取得すると、選択した災害種別に対応する避難場所を読み込みます。");
      scheduleDraw();
    }
  });
  hazardButton.addEventListener("click", () => setPlacementMode(!placingHazard));
  clearHazardsButton.addEventListener("click", () => {
    if (hazards.length === 0) {
      setStatus("端末内に登録された危険地点はありません。");
      return;
    }
    if (!window.confirm("この端末内に保存した危険地点をすべて削除しますか？")) return;
    if (!saveLocalHazards([])) return;
    routeNodeIds = [];
    selectedShelter = null;
    focusedShelter = null;
    activeRouteTarget = null;
    autoRouteTarget = null;
    autoRouteAfterAreaLoad = false;
    updateSelectedRouteButton();
    publishCameraNavigation();
    setStatus("端末内の危険地点を削除しました。");
    setRouteResult("危険地点を削除しました。");
    scheduleDraw();
  });

  canvas.addEventListener("pointerdown", (event) => {
    canvas.setPointerCapture(event.pointerId);
    pointerStart = { x: event.clientX, y: event.clientY };
    dragging = false;
  });

  canvas.addEventListener("pointermove", (event) => {
    if (!pointerStart || !canvas.hasPointerCapture(event.pointerId)) return;
    const deltaX = event.clientX - pointerStart.x;
    const deltaY = event.clientY - pointerStart.y;
    if (Math.abs(deltaX) + Math.abs(deltaY) > 5) dragging = true;
    if (!dragging) return;
    const center = worldPoint(view.lon, view.lat, view.zoom);
    const location = geographicPoint(center.x - deltaX, center.y - deltaY, view.zoom);
    setCenter(location.lon, location.lat);
    pointerStart = { x: event.clientX, y: event.clientY };
    scheduleDraw();
  });

  canvas.addEventListener("pointerup", (event) => {
    if (!pointerStart) return;
    if (!dragging) {
      const rect = canvas.getBoundingClientRect();
      const screenPoint = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const geographic = pointAtScreen(screenPoint.x, screenPoint.y);
      if (placingHazard) {
        if (
          geographic.lat >= JAPAN_BOUNDS.south &&
          geographic.lat <= JAPAN_BOUNDS.north &&
          geographic.lon >= JAPAN_BOUNDS.west &&
          geographic.lon <= JAPAN_BOUNDS.east
        ) {
          registerHazard(geographic);
        } else {
          setStatus("日本国内をタップして危険地点を登録してください。", true);
        }
      } else {
        const shelter = pointNearShelter(screenPoint);
        if (shelter) {
          selectMapShelter(shelter);
        } else if (focusedShelter) {
          selectMapShelter(null);
        }
      }
    }
    pointerStart = null;
    dragging = false;
  });

  canvas.addEventListener("pointercancel", () => {
    pointerStart = null;
    dragging = false;
  });

  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      zoomBy(
        event.deltaY < 0 ? 1 : -1,
        { x: event.clientX - rect.left, y: event.clientY - rect.top },
      );
    },
    { passive: false },
  );

  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);
  window.setTimeout(() => {
    loading.hidden = true;
  }, 4000);
  fitJapan();
  hazards = loadLocalHazards();
  scheduleDraw();
  setRouteResult(
    "現在地を取得して「避難所候補を検索」を押すと、最寄りの指定緊急避難場所へのルートを表示します。地図上の避難所を選んで個別にルートを計算することもできます。",
  );

  window.nationalMap = { setCurrentLocation };
})();
