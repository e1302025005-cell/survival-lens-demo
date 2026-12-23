import * as THREE from "three";
import "./style.css";

const MAP_WIDTH = 20;
const MAP_HEIGHT = 12;
const MAX_HAZARDS = 32;

type CellType = "free" | "wall" | "fire" | "person" | "start" | "goal";
interface Point {
  x: number;
  y: number;
}
interface ThermalTarget extends Point {
  temperature: number;
  confidence: number;
}
interface Hazard extends Point {
  label: string;
}
interface MapState {
  cells: CellType[][];
  version: number;
  targets: ThermalTarget[];
  hazards: Hazard[];
}

function createInitialMap(): MapState {
  const cells: CellType[][] = Array.from(
    { length: MAP_HEIGHT },
    () => Array<CellType>(MAP_WIDTH).fill("free"),
  );
  for (let x = 0; x < MAP_WIDTH; x += 1) {
    cells[0][x] = "wall";
    cells[MAP_HEIGHT - 1][x] = "wall";
  }
  for (let y = 0; y < MAP_HEIGHT; y += 1) {
    cells[y][0] = "wall";
    cells[y][MAP_WIDTH - 1] = "wall";
  }
  for (let y = 2; y <= 8; y += 1) cells[y][7] = "wall";
  for (let x = 10; x <= 14; x += 1) cells[5][x] = "fire";
  cells[3][16] = "person";
  cells[8][4] = "person";
  cells[1][1] = "start";
  cells[10][18] = "goal";

  return {
    cells,
    version: 1,
    targets: [
      { x: 16, y: 3, temperature: 37, confidence: 92 },
      { x: 4, y: 8, temperature: 36, confidence: 84 },
      { x: 12, y: 5, temperature: 245, confidence: 97 },
    ],
    hazards: [],
  };
}

function findRoute(
  cells: CellType[][],
  start: Point,
  goal: Point,
  hazards: Hazard[],
): Point[] | null {
  const directions: Point[] = [
    { x: 1, y: 0 },
    { x: -1, y: 0 },
    { x: 0, y: 1 },
    { x: 0, y: -1 },
  ];
  const blockedHazards = new Set(hazards.map((hazard) => `${hazard.x},${hazard.y}`));
  if (blockedHazards.has(`${start.x},${start.y}`) || blockedHazards.has(`${goal.x},${goal.y}`)) {
    return null;
  }
  const queue: Point[] = [start];
  const previous = new Map<string, Point | null>([[`${start.x},${start.y}`, null]]);

  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    if (current.x === goal.x && current.y === goal.y) break;

    for (const direction of directions) {
      const next = { x: current.x + direction.x, y: current.y + direction.y };
      const key = `${next.x},${next.y}`;
      if (
        next.x < 0 ||
        next.x >= MAP_WIDTH ||
        next.y < 0 ||
        next.y >= MAP_HEIGHT ||
        previous.has(key) ||
        blockedHazards.has(key) ||
        cells[next.y][next.x] === "wall" ||
        cells[next.y][next.x] === "fire"
      ) {
        continue;
      }
      previous.set(key, current);
      queue.push(next);
    }
  }

  const goalKey = `${goal.x},${goal.y}`;
  if (!previous.has(goalKey)) return null;
  const path: Point[] = [];
  let current: Point | null = goal;
  while (current !== null) {
    path.push(current);
    current = previous.get(`${current.x},${current.y}`) ?? null;
  }
  return path.reverse();
}

const host = document.querySelector<HTMLDivElement>("#three-host")!;
const mapStage = document.querySelector<HTMLDivElement>("#map-stage")!;
const mapMessage = document.querySelector<HTMLSpanElement>("#map-message")!;
const versionLabel = document.querySelector<HTMLSpanElement>("#version-label")!;
const routeCard = document.querySelector<HTMLElement>("#route-card")!;
const placementHint = document.querySelector<HTMLDivElement>("#placement-hint")!;
const hazardButton = document.querySelector<HTMLButtonElement>("#hazard-button")!;
const targetList = document.querySelector<HTMLUListElement>("#target-list")!;

let mapState = createInitialMap();
let route: Point[] = [];
let placingHazard = false;

const scene = new THREE.Scene();
scene.background = new THREE.Color("#0a1117");

const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
camera.position.set(18, 23, 22);
camera.lookAt(MAP_WIDTH / 2, 0, MAP_HEIGHT / 2);

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;
host.appendChild(renderer.domElement);

scene.add(new THREE.HemisphereLight("#d9f3ff", "#14212b", 2.1));
const keyLight = new THREE.DirectionalLight("#c6f2ff", 2.2);
keyLight.position.set(-8, 18, 10);
scene.add(keyLight);

const mapGroup = new THREE.Group();
const markerGroup = new THREE.Group();
scene.add(mapGroup, markerGroup);
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();

function addBox(
  parent: THREE.Group,
  width: number,
  height: number,
  depth: number,
  position: THREE.Vector3,
  color: string,
  emissive = "#000000",
  opacity = 1,
): THREE.Mesh {
  const material = new THREE.MeshStandardMaterial({
    color,
    emissive,
    transparent: opacity < 1,
    opacity,
    roughness: 0.66,
    metalness: 0.08,
  });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), material);
  mesh.position.copy(position);
  parent.add(mesh);
  return mesh;
}

function createMapBase(): void {
  addBox(
    mapGroup,
    MAP_WIDTH + 0.4,
    0.3,
    MAP_HEIGHT + 0.4,
    new THREE.Vector3(MAP_WIDTH / 2, -0.28, MAP_HEIGHT / 2),
    "#14232d",
  );
  const gridMaterial = new THREE.MeshStandardMaterial({
    color: "#1b2b35",
    roughness: 0.82,
  });
  for (let y = 0; y < MAP_HEIGHT; y += 1) {
    for (let x = 0; x < MAP_WIDTH; x += 1) {
      const type = mapState.cells[y][x];
      const isBorder = x === 0 || x === MAP_WIDTH - 1 || y === 0 || y === MAP_HEIGHT - 1;
      const color =
        type === "fire" ? "#482522" : type === "wall" ? "#27343c" : isBorder ? "#172832" : "#122029";
      const tile = new THREE.Mesh(
        new THREE.BoxGeometry(0.96, 0.08, 0.96),
        type === "free" ? gridMaterial : new THREE.MeshStandardMaterial({ color, roughness: 0.82 }),
      );
      tile.position.set(x + 0.5, -0.07, y + 0.5);
      mapGroup.add(tile);

      if (type === "wall") {
        addBox(
          mapGroup,
          0.72,
          isBorder ? 0.38 : 0.65,
          0.72,
          new THREE.Vector3(x + 0.5, isBorder ? 0.16 : 0.29, y + 0.5),
          isBorder ? "#33434b" : "#53616a",
        );
      } else if (type === "fire") {
        const beacon = new THREE.Mesh(
          new THREE.OctahedronGeometry(0.3, 0),
          new THREE.MeshStandardMaterial({
            color: "#ff6747",
            emissive: "#e53a1d",
            emissiveIntensity: 1.3,
            roughness: 0.32,
          }),
        );
        beacon.position.set(x + 0.5, 0.34, y + 0.5);
        beacon.userData.fireBeacon = true;
        mapGroup.add(beacon);
        const ring = new THREE.Mesh(
          new THREE.TorusGeometry(0.31, 0.025, 8, 32),
          new THREE.MeshBasicMaterial({ color: "#ff7555" }),
        );
        ring.rotation.x = Math.PI / 2;
        ring.position.set(x + 0.5, 0.12, y + 0.5);
        mapGroup.add(ring);
      } else if (type === "person") {
        const marker = new THREE.Group();
        marker.position.set(x + 0.5, 0.08, y + 0.5);
        const body = new THREE.Mesh(
          new THREE.ConeGeometry(0.22, 0.52, 5),
          new THREE.MeshStandardMaterial({
            color: "#68d6ff",
            emissive: "#167ca3",
            emissiveIntensity: 0.7,
          }),
        );
        body.position.y = 0.34;
        marker.add(body);
        const ring = new THREE.Mesh(
          new THREE.TorusGeometry(0.3, 0.025, 8, 32),
          new THREE.MeshBasicMaterial({ color: "#68d6ff" }),
        );
        ring.rotation.x = Math.PI / 2;
        ring.position.y = 0.03;
        marker.add(ring);
        mapGroup.add(marker);
      } else if (type === "start" || type === "goal") {
        const isStart = type === "start";
        const marker = new THREE.Mesh(
          new THREE.CylinderGeometry(0.28, 0.34, 0.13, 24),
          new THREE.MeshStandardMaterial({
            color: isStart ? "#70e6ba" : "#bba6ff",
            emissive: isStart ? "#16885f" : "#6146ae",
            emissiveIntensity: 0.75,
          }),
        );
        marker.position.set(x + 0.5, 0.07, y + 0.5);
        mapGroup.add(marker);
      }
    }
  }
}

function clearGroup(group: THREE.Group): void {
  for (const child of [...group.children]) {
    group.remove(child);
    child.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.geometry.dispose();
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) material.dispose();
      }
    });
  }
}

function addRoute(): void {
  if (route.length === 0) return;
  const points = route.map((point) => new THREE.Vector3(point.x + 0.5, 0.19, point.y + 0.5));
  const line = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(points),
    new THREE.LineBasicMaterial({ color: "#6af0b2", linewidth: 3 }),
  );
  markerGroup.add(line);
  for (const point of route.slice(1, -1)) {
    const dot = new THREE.Mesh(
      new THREE.SphereGeometry(0.09, 12, 10),
      new THREE.MeshBasicMaterial({ color: "#a4ffd5" }),
    );
    dot.position.set(point.x + 0.5, 0.2, point.y + 0.5);
    markerGroup.add(dot);
  }
}

function addHazardMarkers(): void {
  for (const hazard of mapState.hazards) {
    const marker = new THREE.Group();
    marker.position.set(hazard.x + 0.5, 0, hazard.y + 0.5);
    const base = new THREE.Mesh(
      new THREE.CylinderGeometry(0.3, 0.35, 0.08, 20),
      new THREE.MeshStandardMaterial({ color: "#ff5575", emissive: "#a51c3a", emissiveIntensity: 1 }),
    );
    base.position.y = 0.08;
    const warning = new THREE.Mesh(
      new THREE.ConeGeometry(0.19, 0.48, 3),
      new THREE.MeshStandardMaterial({ color: "#ff8194", emissive: "#c42c4b", emissiveIntensity: 0.75 }),
    );
    warning.position.y = 0.36;
    marker.add(base, warning);
    markerGroup.add(marker);
  }
}

function renderMarkers(): void {
  clearGroup(markerGroup);
  addRoute();
  addHazardMarkers();
}

function setMessage(message: string): void {
  mapMessage.textContent = message;
}

function renderStatus(): void {
  const fireCount = mapState.cells.flat().filter((cell) => cell === "fire").length;
  const personCount = mapState.cells.flat().filter((cell) => cell === "person").length;
  document.querySelector("#fire-count")!.textContent = String(fireCount);
  document.querySelector("#person-count")!.textContent = String(personCount);
  document.querySelector("#hazard-count")!.textContent = String(mapState.hazards.length);
  versionLabel.textContent = `MAP v${String(mapState.version).padStart(2, "0")}`;
  document.querySelector("#target-total")!.textContent = `${mapState.targets.length} DETECTED`;

  targetList.replaceChildren();
  for (const target of mapState.targets) {
    const isFire = target.temperature >= 100;
    const item = document.createElement("li");
    item.className = "target-item";
    const icon = document.createElement("span");
    icon.className = `target-icon ${isFire ? "target-fire" : "target-person"}`;
    icon.textContent = isFire ? "火" : "人";
    const details = document.createElement("span");
    details.className = "target-details";
    const title = document.createElement("strong");
    title.textContent = isFire ? "高温反応・火災候補" : "要救助者候補";
    const location = document.createElement("small");
    location.textContent = `座標 (${target.x}, ${target.y}) · 信頼度 ${target.confidence}%`;
    details.append(title, location);
    const temperature = document.createElement("span");
    temperature.className = `target-temperature ${isFire ? "hot" : ""}`;
    temperature.textContent = `${target.temperature}°`;
    item.append(icon, details, temperature);
    targetList.append(item);
  }
}

function resizeRenderer(): void {
  const width = host.clientWidth;
  const height = host.clientHeight;
  if (width === 0 || height === 0) return;
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}

function render(): void {
  renderer.render(scene, camera);
}

function handleMapClick(event: PointerEvent): void {
  if (!placingHazard) return;
  const bounds = renderer.domElement.getBoundingClientRect();
  pointer.x = ((event.clientX - bounds.left) / bounds.width) * 2 - 1;
  pointer.y = -((event.clientY - bounds.top) / bounds.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const intersection = raycaster.ray.intersectPlane(groundPlane, new THREE.Vector3());
  if (!intersection) return;
  const x = Math.floor(intersection.x);
  const y = Math.floor(intersection.z);
  if (x < 0 || x >= MAP_WIDTH || y < 0 || y >= MAP_HEIGHT) return;
  if (mapState.cells[y][x] === "wall" || mapState.cells[y][x] === "fire") {
    setMessage("壁・火災地点には危険マーカーを置けません");
    return;
  }
  if (mapState.hazards.length >= MAX_HAZARDS) {
    setMessage(`危険地点は最大${MAX_HAZARDS}件までです`);
    return;
  }
  mapState.hazards.push({ x, y, label: "USER_HAZARD" });
  route = [];
  routeCard.hidden = true;
  renderMarkers();
  renderStatus();
  setMessage(`危険地点を (${x}, ${y}) に登録しました`);
  setPlacementMode(false);
  render();
}

function setPlacementMode(enabled: boolean): void {
  placingHazard = enabled;
  hazardButton.setAttribute("aria-pressed", String(enabled));
  hazardButton.classList.toggle("selected", enabled);
  mapStage.classList.toggle("placing-hazard", enabled);
  placementHint.hidden = !enabled;
}

createMapBase();
renderStatus();
renderMarkers();
resizeRenderer();
render();
const resizeObserver = new ResizeObserver(() => {
  resizeRenderer();
  render();
});
resizeObserver.observe(host);
renderer.domElement.addEventListener("pointerdown", handleMapClick);

document.querySelector<HTMLButtonElement>("#route-button")!.addEventListener("click", () => {
  const nextRoute = findRoute(
    mapState.cells,
    { x: 1, y: 1 },
    { x: 18, y: 10 },
    mapState.hazards,
  );
  if (!nextRoute) {
    route = [];
    routeCard.hidden = true;
    setMessage("安全な避難経路が見つかりません");
    return;
  }
  route = nextRoute;
  renderMarkers();
  routeCard.hidden = false;
  document.querySelector("#route-summary")!.textContent = "避難経路を計算しました";
  document.querySelector("#route-distance")!.textContent = `${route.length - 1} マス · 火災・壁を回避`;
  setMessage(`安全な経路を表示中 · ${route.length - 1} マス`);
  render();
});

document.querySelector<HTMLButtonElement>("#scan-button")!.addEventListener("click", () => {
  mapState.version += 1;
  renderStatus();
  setMessage(`ドローンスキャン完了 · MAP v${String(mapState.version).padStart(2, "0")}`);
});

hazardButton.addEventListener("click", () => setPlacementMode(!placingHazard));

document.querySelector<HTMLButtonElement>("#clear-route-button")!.addEventListener("click", () => {
  route = [];
  routeCard.hidden = true;
  renderMarkers();
  setMessage("避難経路を解除しました");
  render();
});

document.querySelector<HTMLButtonElement>("#reset-button")!.addEventListener("click", () => {
  mapState = createInitialMap();
  route = [];
  routeCard.hidden = true;
  setPlacementMode(false);
  clearGroup(mapGroup);
  createMapBase();
  renderStatus();
  renderMarkers();
  setMessage("初期状態に戻しました");
  render();
});

document.querySelector<HTMLButtonElement>("#fullscreen-button")!.addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.querySelector<HTMLElement>("#app-shell")!.requestFullscreen();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setMessage(`全画面表示にできませんでした: ${message}`);
  }
});

document.addEventListener("fullscreenchange", resizeRenderer);

function animate(time: number): void {
  requestAnimationFrame(animate);
  const pulse = 1 + Math.sin(time * 0.003) * 0.08;
  for (const child of mapGroup.children) {
    if (child instanceof THREE.Mesh && child.userData.fireBeacon === true) {
      child.scale.setScalar(pulse);
    }
  }
  render();
}
requestAnimationFrame(animate);
