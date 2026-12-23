(() => {
  const canvas = document.querySelector("#map-canvas");
  const status = document.querySelector("#map-status");
  const loading = document.querySelector("#map-loading");
  const routeButton = document.querySelector("#route-button");
  const routeResult = document.querySelector("#route-result");
  const hazardButton = document.querySelector("#hazard-button");
  const hazardKind = document.querySelector("#hazard-kind");
  const clearHazardsButton = document.querySelector("#clear-hazards-button");
  const fitButton = document.querySelector("#fit-map-button");
  const zoomInButton = document.querySelector("#zoom-in-button");
  const zoomOutButton = document.querySelector("#zoom-out-button");
  const floodLayer = document.querySelector("#flood-layer");
  const landslideLayer = document.querySelector("#landslide-layer");
  const shelterLayer = document.querySelector("#shelter-layer");

  if (
    !canvas ||
    !status ||
    !routeButton ||
    !routeResult ||
    !zoomInButton ||
    !zoomOutButton
  ) return;

  const context = canvas.getContext("2d");
  if (!context) {
    status.textContent = "このブラウザーでは地図を表示できません。";
    status.classList.add("error");
    return;
  }

  const scriptUrl = document.currentScript?.src;
  const compressedDataUrl = scriptUrl
    ? new URL("./data/hirakata-map.json.gz", scriptUrl)
    : null;
  const routingHazardsUrl = scriptUrl
    ? new URL("./data/hirakata-hazards.json.gz", scriptUrl)
    : null;
  const floodImageUrl = scriptUrl ? new URL("./data/hirakata-flood.png", scriptUrl) : null;
  const landslideImageUrl = scriptUrl
    ? new URL("./data/hirakata-landslide.png", scriptUrl)
    : null;
  const STORAGE_KEY = "survival-lens-hirakata-hazards-v1";
  const BUCKET_SIZE = 0.005;
  const LOCAL_HAZARD_RADIUS_METERS = 60;
  const MAX_START_SNAP_METERS = 120;
  const MAX_SHELTER_SNAP_METERS = 200;

  let data = null;
  let graph = null;
  let floodImage = null;
  let landslideImage = null;
  let routingHazardsPromise = null;
  let hazards = [];
  let riskZones = [];
  let riskBuckets = new Map();
  let currentLocation = null;
  let routeNodeIds = [];
  let selectedShelter = null;
  let placingHazard = false;
  let dragging = false;
  let pointerStart = null;
  let view = { lon: 135.6804, lat: 34.827, scale: 0.05 };
  let fitScale = 0.05;
  let canvasWidth = 0;
  let canvasHeight = 0;
  let deviceScale = 1;
  let drawScheduled = false;

  function setStatus(message, isError = false) {
    status.textContent = message;
    status.classList.toggle("error", isError);
  }

  function setRouteResult(message, isError = false) {
    routeResult.textContent = message;
    routeResult.classList.toggle("error", isError);
  }

  function haversineMeters(a, b) {
    const radians = Math.PI / 180;
    const lat1 = a.lat * radians;
    const lat2 = b.lat * radians;
    const deltaLat = (b.lat - a.lat) * radians;
    const deltaLon = (b.lon - a.lon) * radians;
    const value =
      Math.sin(deltaLat / 2) ** 2 +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
    return 12710000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
  }

  function pointInRing(lon, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      const crosses = yi > lat !== yj > lat;
      if (crosses && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
    return inside;
  }

  function polygonsForZone(zone) {
    if (zone.kind === "landslide") return [zone.feature.r];
    if (zone.feature.t === "Polygon") return [zone.feature.g];
    if (zone.feature.t === "MultiPolygon") return zone.feature.g;
    return [];
  }

  function ringsForZone(zone) {
    return polygonsForZone(zone).flat();
  }

  function boundsForRings(rings) {
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    for (const ring of rings) {
      for (const [lon, lat] of ring) {
        west = Math.min(west, lon);
        south = Math.min(south, lat);
        east = Math.max(east, lon);
        north = Math.max(north, lat);
      }
    }
    return { west, south, east, north };
  }

  function polygonContains(rings, lon, lat) {
    if (rings.length === 0 || !pointInRing(lon, lat, rings[0])) return false;
    for (let index = 1; index < rings.length; index += 1) {
      if (pointInRing(lon, lat, rings[index])) return false;
    }
    return true;
  }

  function pointInZone(zone, lon, lat) {
    const bounds = zone.bounds;
    if (
      lon < bounds.west ||
      lon > bounds.east ||
      lat < bounds.south ||
      lat > bounds.north
    ) {
      return false;
    }

    return polygonsForZone(zone).some((polygon) => polygonContains(polygon, lon, lat));
  }

  function bucketKey(lonIndex, latIndex) {
    return `${lonIndex},${latIndex}`;
  }

  function addZoneToBuckets(zone) {
    const minLon = Math.floor(zone.bounds.west / BUCKET_SIZE);
    const maxLon = Math.floor(zone.bounds.east / BUCKET_SIZE);
    const minLat = Math.floor(zone.bounds.south / BUCKET_SIZE);
    const maxLat = Math.floor(zone.bounds.north / BUCKET_SIZE);
    for (let lonIndex = minLon; lonIndex <= maxLon; lonIndex += 1) {
      for (let latIndex = minLat; latIndex <= maxLat; latIndex += 1) {
        const key = bucketKey(lonIndex, latIndex);
        const zones = riskBuckets.get(key) || [];
        zones.push(zone);
        riskBuckets.set(key, zones);
      }
    }
  }

  function zonesAt(lon, lat) {
    return riskBuckets.get(
      bucketKey(Math.floor(lon / BUCKET_SIZE), Math.floor(lat / BUCKET_SIZE)),
    ) || [];
  }

  function pointInPublishedHazard(lon, lat) {
    return zonesAt(lon, lat).some((zone) => pointInZone(zone, lon, lat));
  }

  function pointNearLocalHazard(lon, lat) {
    const point = { lon, lat };
    return hazards.some(
      (hazard) =>
        haversineMeters(point, { lon: hazard.lon, lat: hazard.lat }) <=
        LOCAL_HAZARD_RADIUS_METERS,
    );
  }

  function pointInAnyHazard(lon, lat) {
    return pointInPublishedHazard(lon, lat) || pointNearLocalHazard(lon, lat);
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

  function createGraph(roads) {
    const nodes = [];
    const nodeById = new Map();
    const adjacency = [];
    const edgeKeys = new Set();

    function getNode(id, coordinate) {
      let index = nodeById.get(id);
      if (index !== undefined) return index;
      index = nodes.length;
      nodeById.set(id, index);
      nodes.push({ lon: coordinate[0], lat: coordinate[1] });
      adjacency.push([]);
      return index;
    }

    for (const road of roads) {
      if (!Array.isArray(road.n) || !Array.isArray(road.c) || road.n.length !== road.c.length) {
        continue;
      }
      const indices = road.n.map((id, index) => getNode(id, road.c[index]));
      for (let index = 0; index < indices.length - 1; index += 1) {
        const from = indices[index];
        const to = indices[index + 1];
        if (from === to) continue;
        const key = from < to ? `${from}:${to}` : `${to}:${from}`;
        if (edgeKeys.has(key)) continue;
        edgeKeys.add(key);
        const distance = haversineMeters(nodes[from], nodes[to]);
        if (distance <= 0 || distance > 500) continue;
        adjacency[from].push({ to, distance });
        adjacency[to].push({ to: from, distance });
      }
    }
    return { nodes, adjacency };
  }

  function nearestNode(point) {
    let bestIndex = -1;
    let bestDistance = Infinity;
    for (let index = 0; index < graph.nodes.length; index += 1) {
      const distance = haversineMeters(point, graph.nodes[index]);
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

  function segmentIsHazardous(a, b, distance, edgeCache, edgeKey) {
    if (edgeCache.has(edgeKey)) return edgeCache.get(edgeKey);
    const steps = Math.max(1, Math.ceil(distance / 12));
    let blocked = false;
    for (let step = 0; step <= steps; step += 1) {
      const fraction = step / steps;
      const lon = a.lon + (b.lon - a.lon) * fraction;
      const lat = a.lat + (b.lat - a.lat) * fraction;
      if (pointInAnyHazard(lon, lat)) {
        blocked = true;
        break;
      }
    }
    edgeCache.set(edgeKey, blocked);
    return blocked;
  }

  function dijkstra(startIndex) {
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
        if (segmentIsHazardous(from, to, edge.distance, edgeCache, key)) continue;
        const nextDistance = current.distance + edge.distance;
        if (nextDistance >= distances[edge.to]) continue;
        distances[edge.to] = nextDistance;
        previous[edge.to] = current.node;
        heap.push({ node: edge.to, distance: nextDistance });
      }
    }
    return { distances, previous };
  }

  function pointInCity(lon, lat) {
    const geometry = data.outline;
    if (!geometry || geometry.type !== "Polygon") return false;
    return polygonContains(geometry.coordinates, lon, lat);
  }

  function findShelterRoute(start) {
    if (!graph || !currentLocation) {
      setRouteResult("先に現在地を取得してください。", true);
      return;
    }
    if (!pointInCity(start.lon, start.lat)) {
      setRouteResult("現在地が枚方市のデータ対象範囲外です。", true);
      return;
    }
    if (pointInAnyHazard(start.lon, start.lat)) {
      setRouteResult(
        "現在地が公表済みの危険区域または登録地点内です。地図を確認し、自治体の最新情報に従ってください。",
        true,
      );
      routeNodeIds = [];
      selectedShelter = null;
      scheduleDraw();
      return;
    }

    const startNode = nearestNode(start);
    if (startNode.index < 0 || startNode.distance > MAX_START_SNAP_METERS) {
      setRouteResult("現在地の近くに歩行可能な道路データがありません。", true);
      return;
    }
    if (
      segmentIsHazardous(
        start,
        graph.nodes[startNode.index],
        startNode.distance,
        new Map(),
        "start-connector",
      )
    ) {
      setRouteResult(
        "現在地から道路への接続区間が危険区域と交差しています。地図を確認し、自治体の最新情報に従ってください。",
        true,
      );
      return;
    }

    routeButton.disabled = true;
    setRouteResult("危険区域を避ける経路を計算しています…");
    window.setTimeout(() => {
      try {
        const result = dijkstra(startNode.index);
        let best = null;
        for (const shelter of data.shelters) {
          if (pointInAnyHazard(shelter.lon, shelter.lat)) continue;
          const target = nearestNode({ lon: shelter.lon, lat: shelter.lat });
          if (target.index < 0 || target.distance > MAX_SHELTER_SNAP_METERS) continue;
          if (
            segmentIsHazardous(
              { lon: shelter.lon, lat: shelter.lat },
              graph.nodes[target.index],
              target.distance,
              new Map(),
              "shelter-connector",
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
          routeNodeIds = [];
          selectedShelter = null;
          setRouteResult(
            "危険区域を避けて到達できる避難所が見つかりません。公式の避難情報を確認してください。",
            true,
          );
          scheduleDraw();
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
        routeNodeIds = path.reverse();
        selectedShelter = best.shelter;
        const minutes = Math.max(1, Math.round(best.distance / 70));
        setRouteResult(
          `候補: ${best.shelter.name}（${best.shelter.type}） · 約${(
            best.distance / 1000
          ).toFixed(2)} km · 徒歩約${minutes}分。避難所の災害種別適合性は未確認です。`,
        );
        centerOnLocation(start.lon, start.lat, true);
        scheduleDraw();
      } catch (error) {
        console.error("避難経路の計算に失敗しました。", error);
        setRouteResult(
          `避難経路を計算できませんでした: ${
            error instanceof Error ? error.message : String(error)
          }`,
          true,
        );
      } finally {
        routeButton.disabled = !graph || !currentLocation;
      }
    }, 0);
  }

  function canvasPoint(lon, lat) {
    const metersPerLongitude = 111320 * Math.cos((view.lat * Math.PI) / 180);
    return {
      x: canvasWidth / 2 + (lon - view.lon) * metersPerLongitude * view.scale,
      y: canvasHeight / 2 - (lat - view.lat) * 111320 * view.scale,
    };
  }

  function geographicPoint(x, y) {
    const metersPerLongitude = 111320 * Math.cos((view.lat * Math.PI) / 180);
    return {
      lon: view.lon + (x - canvasWidth / 2) / (metersPerLongitude * view.scale),
      lat: view.lat - (y - canvasHeight / 2) / (111320 * view.scale),
    };
  }

  function visible(bounds) {
    const halfLon =
      canvasWidth / (2 * view.scale * 111320 * Math.cos((view.lat * Math.PI) / 180));
    const halfLat = canvasHeight / (2 * view.scale * 111320);
    return (
      bounds.east >= view.lon - halfLon &&
      bounds.west <= view.lon + halfLon &&
      bounds.north >= view.lat - halfLat &&
      bounds.south <= view.lat + halfLat
    );
  }

  function drawPolygon(rings, fill, stroke = null, lineWidth = 1) {
    context.beginPath();
    for (const ring of rings) {
      if (ring.length < 3) continue;
      const first = canvasPoint(ring[0][0], ring[0][1]);
      context.moveTo(first.x, first.y);
      for (let index = 1; index < ring.length; index += 1) {
        const point = canvasPoint(ring[index][0], ring[index][1]);
        context.lineTo(point.x, point.y);
      }
      context.closePath();
    }
    if (fill) {
      context.fillStyle = fill;
      context.fill("evenodd");
    }
    if (stroke) {
      context.strokeStyle = stroke;
      context.lineWidth = lineWidth;
      context.stroke();
    }
  }

  function drawHazardImage(image) {
    if (!image || !data) return;
    const [west, south, east, north] = data.bounds;
    const upperLeft = canvasPoint(west, north);
    const lowerRight = canvasPoint(east, south);
    context.drawImage(
      image,
      upperLeft.x,
      upperLeft.y,
      lowerRight.x - upperLeft.x,
      lowerRight.y - upperLeft.y,
    );
  }

  function drawFloodLayer() {
    if (floodLayer.checked) drawHazardImage(floodImage);
  }

  function drawLandslideLayer() {
    if (landslideLayer.checked) drawHazardImage(landslideImage);
  }

  function drawRoads() {
    context.lineCap = "round";
    context.lineJoin = "round";
    for (const road of data.roads) {
      const coords = road.c;
      if (coords.length < 2) continue;
      const first = canvasPoint(coords[0][0], coords[0][1]);
      const last = canvasPoint(coords[coords.length - 1][0], coords[coords.length - 1][1]);
      const padding = 4;
      if (
        Math.max(first.x, last.x) < -padding ||
        Math.min(first.x, last.x) > canvasWidth + padding ||
        Math.max(first.y, last.y) < -padding ||
        Math.min(first.y, last.y) > canvasHeight + padding
      ) {
        continue;
      }
      const major = ["primary", "primary_link", "secondary", "secondary_link"].includes(road.t);
      const local = ["footway", "path", "steps", "cycleway"].includes(road.t);
      context.strokeStyle = major ? "#71838a" : local ? "#40545a" : "#52656b";
      context.lineWidth = major ? 1.5 : local ? 0.65 : 0.9;
      context.beginPath();
      const start = canvasPoint(coords[0][0], coords[0][1]);
      context.moveTo(start.x, start.y);
      for (let index = 1; index < coords.length; index += 1) {
        const point = canvasPoint(coords[index][0], coords[index][1]);
        context.lineTo(point.x, point.y);
      }
      context.stroke();
    }
  }

  function drawCityOutline() {
    if (!data.outline || data.outline.type !== "Polygon") return;
    drawPolygon(data.outline.coordinates, null, "rgba(137, 226, 196, 0.8)", 1.2);
  }

  function drawShelters() {
    if (!shelterLayer.checked) return;
    for (const shelter of data.shelters) {
      const point = canvasPoint(shelter.lon, shelter.lat);
      if (point.x < -10 || point.x > canvasWidth + 10 || point.y < -10 || point.y > canvasHeight + 10) {
        continue;
      }
      context.beginPath();
      context.arc(point.x, point.y, selectedShelter === shelter ? 6 : 4, 0, Math.PI * 2);
      context.fillStyle = selectedShelter === shelter ? "#d4c8ff" : "#a995e8";
      context.fill();
      context.strokeStyle = "#171321";
      context.lineWidth = 1;
      context.stroke();
    }
  }

  function drawRoute() {
    if (!graph || routeNodeIds.length === 0 || !currentLocation) return;
    context.beginPath();
    const start = canvasPoint(currentLocation.lon, currentLocation.lat);
    context.moveTo(start.x, start.y);
    routeNodeIds.forEach((nodeIndex) => {
      const node = graph.nodes[nodeIndex];
      const point = canvasPoint(node.lon, node.lat);
      context.lineTo(point.x, point.y);
    });
    if (selectedShelter) {
      const destination = canvasPoint(selectedShelter.lon, selectedShelter.lat);
      context.lineTo(destination.x, destination.y);
    }
    context.strokeStyle = "#76f2b8";
    context.lineWidth = 3.5;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.stroke();
  }

  function drawLocation() {
    if (!currentLocation) return;
    const point = canvasPoint(currentLocation.lon, currentLocation.lat);
    const accuracyRadius = Math.min(60, (currentLocation.accuracy || 0) * view.scale);
    if (accuracyRadius > 2) {
      context.beginPath();
      context.arc(point.x, point.y, accuracyRadius, 0, Math.PI * 2);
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
    if (!data || canvasWidth === 0 || canvasHeight === 0) return;
    context.clearRect(0, 0, canvasWidth, canvasHeight);
    context.fillStyle = "#0b151a";
    context.fillRect(0, 0, canvasWidth, canvasHeight);
    context.save();
    drawFloodLayer();
    drawLandslideLayer();
    drawRoads();
    drawCityOutline();
    drawShelters();
    drawRoute();
    drawLocalHazards();
    drawLocation();
    context.restore();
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
    if (data) fitToCity();
    scheduleDraw();
  }

  function fitToCity() {
    if (!data || canvasWidth === 0 || canvasHeight === 0) return;
    const [west, south, east, north] = data.bounds;
    const widthMeters =
      (east - west) * 111320 * Math.cos((((south + north) / 2) * Math.PI) / 180);
    const heightMeters = (north - south) * 111320;
    fitScale = Math.min(
      (canvasWidth - 32) / widthMeters,
      (canvasHeight - 32) / heightMeters,
    );
    view = {
      lon: (west + east) / 2,
      lat: (south + north) / 2,
      scale: fitScale,
    };
    scheduleDraw();
  }

  function centerOnLocation(lon, lat, zoomIn = false) {
    view.lon = lon;
    view.lat = lat;
    if (zoomIn) view.scale = Math.max(view.scale, fitScale * 3.2);
    scheduleDraw();
  }

  function prepareRiskZones(hazardData) {
    riskZones = [];
    riskBuckets = new Map();
    for (const feature of hazardData.flood) {
      const bounds = {
        west: feature.b[0],
        south: feature.b[1],
        east: feature.b[2],
        north: feature.b[3],
      };
      const zone = { kind: "flood", feature, bounds };
      riskZones.push(zone);
      addZoneToBuckets(zone);
    }
    for (const feature of hazardData.landslides) {
      const bounds = {
        west: feature.b[0],
        south: feature.b[1],
        east: feature.b[2],
        north: feature.b[3],
      };
      const zone = { kind: "landslide", feature, bounds };
      riskZones.push(zone);
      addZoneToBuckets(zone);
    }
  }

  function validateMapData(value) {
    if (
      !value ||
      !Array.isArray(value.bounds) ||
      !Array.isArray(value.roads) ||
      !Array.isArray(value.shelters) ||
      !value.outline
    ) {
      throw new Error("地図データの形式が正しくありません。");
    }
  }

  function validateRoutingHazards(value) {
    if (
      !value ||
      !Array.isArray(value.flood) ||
      !Array.isArray(value.landslides) ||
      [...value.flood, ...value.landslides].some(
        (feature) =>
          !Array.isArray(feature.b) ||
          feature.b.length !== 4 ||
          feature.b.some((coordinate) => !Number.isFinite(coordinate)),
      )
    ) {
      throw new Error("経路検索用の危険区域データの形式が正しくありません。");
    }
  }

  async function loadCompressedJson(url, label) {
    if (!url) throw new Error(`${label}のURLを決定できません。`);
    if (typeof DecompressionStream !== "function") {
      throw new Error("このブラウザーは圧縮地図データに対応していません。最新のブラウザーで開いてください。");
    }
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`${label}を取得できませんでした (HTTP ${response.status})。`);
    }
    if (!response.body) throw new Error(`${label}の読み込みストリームがありません。`);
    const decompressed = response.body.pipeThrough(new DecompressionStream("gzip"));
    const text = await new Response(decompressed).text();
    return JSON.parse(text);
  }

  function loadImage(url, label) {
    if (!url) return Promise.reject(new Error(`${label}のURLを決定できません。`));
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error(`${label}を読み込めませんでした。`));
      image.src = url;
    });
  }

  async function loadMapData() {
    const [value, flood, landslide] = await Promise.all([
      loadCompressedJson(compressedDataUrl, "地図データ"),
      loadImage(floodImageUrl, "洪水想定画像"),
      loadImage(landslideImageUrl, "土砂災害画像"),
    ]);
    validateMapData(value);
    floodImage = flood;
    landslideImage = landslide;
    return value;
  }

  function loadRoutingHazards() {
    if (routingHazardsPromise) return routingHazardsPromise;
    routingHazardsPromise = loadCompressedJson(
      routingHazardsUrl,
      "経路検索用の危険区域データ",
    )
      .then((value) => {
        validateRoutingHazards(value);
        prepareRiskZones(value);
      })
      .catch((error) => {
        routingHazardsPromise = null;
        throw error;
      });
    return routingHazardsPromise;
  }

  function storeHazard(lon, lat) {
    const next = [
      ...hazards,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        type: hazardKind.value,
        lon,
        lat,
        createdAt: new Date().toISOString(),
      },
    ];
    if (!saveLocalHazards(next)) return;
    routeNodeIds = [];
    selectedShelter = null;
    setRouteResult("危険地点を端末内に保存しました。");
    setStatus(`${hazardKind.value}を地図に登録しました（この端末内のみ）。`);
    setPlacementMode(false);
    scheduleDraw();
  }

  function setPlacementMode(enabled) {
    placingHazard = enabled;
    hazardButton.setAttribute("aria-pressed", String(enabled));
    hazardButton.classList.toggle("selected", enabled);
    canvas.classList.toggle("placing-hazard", enabled);
    if (enabled) {
      setStatus("地図をタップして危険地点を登録してください。登録はこの端末内に保存されます。");
    }
  }

  function pointNearShelter(screenPoint) {
    for (const shelter of data.shelters) {
      const point = canvasPoint(shelter.lon, shelter.lat);
      if (Math.hypot(point.x - screenPoint.x, point.y - screenPoint.y) <= 12) {
        return shelter;
      }
    }
    return null;
  }

  function zoomBy(factor) {
    view.scale = Math.min(Math.max(view.scale * factor, 0.01), 2);
    scheduleDraw();
  }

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
    const metersPerLongitude = 111320 * Math.cos((view.lat * Math.PI) / 180);
    view.lon -= deltaX / (view.scale * metersPerLongitude);
    view.lat += deltaY / (view.scale * 111320);
    pointerStart = { x: event.clientX, y: event.clientY };
    scheduleDraw();
  });

  canvas.addEventListener("pointerup", (event) => {
    if (!pointerStart) return;
    if (!dragging) {
      const rect = canvas.getBoundingClientRect();
      const point = geographicPoint(event.clientX - rect.left, event.clientY - rect.top);
      if (placingHazard) {
        if (pointInCity(point.lon, point.lat)) storeHazard(point.lon, point.lat);
        else setStatus("枚方市の境界内をタップしてください。", true);
      } else {
        const shelter = pointNearShelter({
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        });
        if (shelter) {
          setRouteResult(
            `${shelter.name} · ${shelter.type} · ${shelter.address}（避難所情報CSV: 2022年）`,
          );
        }
      }
    }
    pointerStart = null;
    dragging = false;
  });

  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const before = geographicPoint(event.clientX - rect.left, event.clientY - rect.top);
      zoomBy(event.deltaY < 0 ? 1.15 : 1 / 1.15);
      const after = geographicPoint(event.clientX - rect.left, event.clientY - rect.top);
      view.lon += before.lon - after.lon;
      view.lat += before.lat - after.lat;
      scheduleDraw();
    },
    { passive: false },
  );

  routeButton.addEventListener("click", async () => {
    if (!currentLocation) return;
    if (!routingHazardsPromise) {
      routeButton.disabled = true;
      setRouteResult("詳細な危険区域データを読み込んでいます（初回のみ）…");
      try {
        await loadRoutingHazards();
      } catch (error) {
        console.error("経路検索用の危険区域データを読み込めませんでした。", error);
        setRouteResult(
          `経路検索用データを読み込めませんでした: ${
            error instanceof Error ? error.message : String(error)
          }`,
          true,
        );
        routeButton.disabled = !graph || !currentLocation;
        return;
      }
      routeButton.disabled = !graph || !currentLocation;
    }
    if (currentLocation) findShelterRoute(currentLocation);
  });
  fitButton.addEventListener("click", fitToCity);
  zoomInButton.addEventListener("click", () => zoomBy(1.5));
  zoomOutButton.addEventListener("click", () => zoomBy(1 / 1.5));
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
    setStatus("端末内の危険地点を削除しました。");
    setRouteResult("危険地点を削除しました。");
    scheduleDraw();
  });
  for (const checkbox of [floodLayer, landslideLayer, shelterLayer]) {
    checkbox.addEventListener("change", scheduleDraw);
  }

  window.hirakataMap = {
    setCurrentLocation(latitude, longitude, accuracy) {
      if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        !Number.isFinite(accuracy)
      ) {
        setStatus("現在地データが正しくありません。", true);
        return;
      }
      currentLocation = { lat: latitude, lon: longitude, accuracy };
      routeNodeIds = [];
      selectedShelter = null;
      setRouteResult("現在地を取得すると、危険区域を避けた避難所候補を検索できます。");
      routeButton.disabled = !graph;
      centerOnLocation(longitude, latitude, true);
      if (data && !pointInCity(longitude, latitude)) {
        setStatus("現在地は枚方市の対象範囲外です。地図・経路は枚方市内のみ対応します。", true);
      } else {
        setStatus("現在地を地図に表示しました。GPS座標は端末内でのみ使用します。");
      }
    },
  };

  hazards = loadLocalHazards();
  resizeCanvas();
  setStatus("枚方市のオフライン地図データを読み込んでいます…");
  setRouteResult("現在地を取得すると、危険区域を避けた避難所候補を検索できます。");

  loadMapData()
    .then((value) => {
      data = value;
      graph = createGraph(data.roads);
      loading.hidden = true;
      routeButton.disabled = !currentLocation;
      fitToCity();
      setStatus(
        `枚方市の地図を表示中 · 道路 ${data.roads.length.toLocaleString()}区間 · 避難所 ${
          data.shelters.length
        }件`,
      );
      if (currentLocation) {
        centerOnLocation(currentLocation.lon, currentLocation.lat, true);
        if (!pointInCity(currentLocation.lon, currentLocation.lat)) {
          setStatus("現在地は枚方市の対象範囲外です。地図・経路は枚方市内のみ対応します。", true);
        }
      }
      scheduleDraw();
    })
    .catch((error) => {
      console.error("枚方市の地図データを読み込めませんでした。", error);
      loading.textContent = "地図データを読み込めませんでした。";
      setStatus(
        `地図を表示できません: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    });

  if ("ResizeObserver" in window) {
    new ResizeObserver(resizeCanvas).observe(canvas);
  } else {
    window.addEventListener("resize", resizeCanvas);
  }
})();
