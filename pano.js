/* 環景：把同一個點位的照片依方向組成球形全景，先用照片內容互相對齊，再在手機與電腦上轉動觀看。 */

const pui = {
  screen: document.getElementById("pano-screen"),
  canvas: document.getElementById("pano-canvas"),
  close: document.getElementById("pano-close"),
  info: document.getElementById("pano-info"),
  map: document.getElementById("pano-map"),
  status: document.getElementById("pano-status"),
  gyro: document.getElementById("pano-gyro"),
  mapOpen: document.getElementById("pano-map-open"),
  save: document.getElementById("pano-save"),
  rebuild: document.getElementById("pano-rebuild"),
};

// seamFeather：接縫羽化寬度（以視角邊緣為單位）。越小越接近硬接縫，視差造成的重影越少。
const PANO_OPTIONS = { align: true, seamFeather: 0.03 };
const PANO_ALGO = 4;
const PANO_WIDTH = 2048;
const COMPOSE_SRC_W = 1024;
const ALIGN_W = 320;
const ALIGN_GX = 28;
const ALIGN_GY = 21;
const ALIGN_MIN_OVERLAP = 30;
// 失去重疊的代價必須不低於「有重疊但完全不像」（1 - 0 = 1），否則把照片推開反而比較划算，畫面會裂開。
const ALIGN_LOSS_PENALTY = 1;
// 重疊點數掉到原本的這個比例以下，就視為失去重疊。
const ALIGN_KEEP_OVERLAP = 0.6;
// 每張只和重疊最多的幾張比對，張數多時才不會太慢。
const ALIGN_MAX_NEIGHBORS = 12;
// 修正角依序為 左右、上下、傾斜（度）。感應器的角度大致可信，偏離越多代價越高，也不能超過上限。
const ALIGN_AXES = [0, 1, 2];
const ALIGN_LIMITS = [12, 4, 3];
const ALIGN_SIGMA = [8, 3, 2];
const ALIGN_PRIOR = 0.08;
const ALIGN_GRID_YAW = [-12, -10, -8, -6, -4, -2, 0, 2, 4, 6, 8, 10, 12];
const ALIGN_STEPS = [1.2, 0.6, 0.3, 0.15];
const ALIGN_ROUNDS = 6;
// 鏡頭實際視角常和設定值不同，用照片內容試出最合的比例（1 = 設定值）。
const SCALE_TRIES = [0.88, 0.92, 0.96, 1, 1.04, 1.08, 1.12];
const SCALE_SAMPLE = 12;
const SCALE_MIN_GAIN = 0.01;
const NODE_X = Array.from({ length: ALIGN_GX }, (_, i) => -0.9 + (1.8 * i) / (ALIGN_GX - 1));
const NODE_Y = Array.from({ length: ALIGN_GY }, (_, i) => -0.9 + (1.8 * i) / (ALIGN_GY - 1));

const pano = {
  open: false,
  spotId: "",
  token: 0,
  gl: null,
  program: null,
  uniforms: null,
  texture: null,
  hasTexture: false,
  yaw: 0,
  pitch: 0,
  fov: 75,
  frame: 0,
  gyro: false,
  gyroSince: 0,
  blob: null,
  filename: "時間相機_全景.jpg",
  shotCount: 0,
  lat: null,
  lon: null,
  map: null,
  cone: null,
  mapAt: 0,
  mapYaw: -999,
  mapFov: -999,
  pointers: new Map(),
  pinch: 0,
  statusTimer: 0,
  busy: false,
};

const PANO_VERT = `attribute vec2 aPos;
varying vec2 vNdc;
void main() {
  vNdc = aPos;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const PANO_VIEW_FRAG = `precision highp float;
varying vec2 vNdc;
uniform sampler2D uTex;
uniform vec2 uTan;
uniform float uYaw;
uniform float uPitch;
const float PI = 3.14159265358979;
void main() {
  vec3 r = normalize(vec3(vNdc.x * uTan.x, vNdc.y * uTan.y, 1.0));
  float cp = cos(uPitch);
  float sp = sin(uPitch);
  vec3 w = vec3(r.x, -r.y * sp + r.z * cp, r.y * cp + r.z * sp);
  float cy = cos(uYaw);
  float sy = sin(uYaw);
  vec3 d = vec3(w.x * cy + w.y * sy, -w.x * sy + w.y * cy, w.z);
  float lon = atan(d.x, d.y);
  float lat = asin(clamp(d.z, -1.0, 1.0));
  gl_FragColor = texture2D(uTex, vec2(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI));
}`;

function isPanoOpen() {
  return pano.open;
}

function panoClamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalize3(v) {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function rotateAz(v, deltaDeg) {
  const c = Math.cos(deltaDeg * DEG);
  const s = Math.sin(deltaDeg * DEG);
  return [v[0] * c + v[1] * s, -v[0] * s + v[1] * c, v[2]];
}

// 繞單位軸 k 旋轉向量 v（Rodrigues）。
function rotVec(v, k, angle) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const kv = cross3(k, v);
  const kd = dot3(k, v) * (1 - c);
  return [v[0] * c + kv[0] * s + k[0] * kd, v[1] * c + kv[1] * s + k[1] * kd, v[2] * c + kv[2] * s + k[2] * kd];
}

// 多個角度的圓平均（處理 359° 與 1° 相鄰的情況）。
function circularMeanDeg(values) {
  if (!values.length) return null;
  let sx = 0;
  let sy = 0;
  for (const value of values) {
    sx += Math.sin(value * DEG);
    sy += Math.cos(value * DEG);
  }
  if (Math.hypot(sx, sy) < 1e-9) return null;
  return Math.atan2(sx, sy) / DEG;
}

// 同一次環景拍攝中，羅盤校正值應該一樣。取圓平均並剔除離群值，避免每張照片的雜訊直接變成接縫。
function sessionYawOf(shots) {
  const values = shots
    .filter((shot) => shot.yawKnown === true && Number.isFinite(shot.yawFix))
    .map((shot) => shot.yawFix);
  const first = circularMeanDeg(values);
  if (first == null) return null;
  const kept = values.filter((value) => Math.abs(wrap180(value - first)) < 25);
  return circularMeanDeg(kept.length ? kept : values);
}

function setPanoStatus(message, hideAfter = 0) {
  clearTimeout(pano.statusTimer);
  if (!message) {
    pui.status.hidden = true;
    return;
  }
  pui.status.textContent = message;
  pui.status.hidden = false;
  if (hideAfter) pano.statusTimer = setTimeout(() => { pui.status.hidden = true; }, hideAfter);
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(shader) || "shader");
  }
  return shader;
}

function buildProgram(gl, fragSource) {
  const program = gl.createProgram();
  gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, PANO_VERT));
  gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, fragSource));
  gl.bindAttribLocation(program, 0, "aPos");
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) || "link");
  }
  return program;
}

function bindQuad(gl) {
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
}

function setupTexture(gl) {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return texture;
}

async function loadBitmap(blob) {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob);
    } catch {
      /* 改用 Image */
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
}

function bitmapSize(bitmap) {
  return { width: bitmap.naturalWidth || bitmap.width, height: bitmap.naturalHeight || bitmap.height };
}

// 以較小尺寸讀出照片像素，記憶體比完整解碼省很多。
async function readPixels(blob, maxWidth) {
  let source = null;
  if (typeof createImageBitmap === "function") {
    try {
      source = await createImageBitmap(blob, { resizeWidth: maxWidth, resizeQuality: "medium" });
    } catch {
      source = null;
    }
  }
  if (!source) source = await loadBitmap(blob);
  const size = bitmapSize(source);
  const w = Math.min(maxWidth, size.width);
  const h = Math.max(1, Math.round((w * size.height) / size.width));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d", { willReadFrequently: true }).drawImage(source, 0, 0, w, h);
  source.close?.();
  return { canvas, w, h };
}

// 由照片的方向與視角算出相機的 前、上、右 與水平/垂直半視角正切值。
function basisFor(record, width, height) {
  let f = null;
  let u = null;
  const yawFix = Number.isFinite(record.yawFix) ? record.yawFix : 0;
  if (Array.isArray(record.rot) && record.rot.length === 6 && record.rot.every(Number.isFinite)) {
    f = rotateAz(record.rot.slice(0, 3), yawFix);
    u = rotateAz(record.rot.slice(3), yawFix);
  } else if (Number.isFinite(record.nomPitch) && !Number.isFinite(record.heading)) {
    const az = Number.isFinite(record.nomAz) ? record.nomAz : 0;
    f = dirVector(az, record.nomPitch);
    u = dirVector(az, record.nomPitch + 90);
  } else if (Number.isFinite(record.heading) && Number.isFinite(record.pitch)) {
    f = dirVector(record.heading, record.pitch);
    u = dirVector(record.heading, record.pitch + 90);
  }
  if (!f || !u) return null;
  f = normalize3(f);
  const along = dot3(u, f);
  u = normalize3([u[0] - f[0] * along, u[1] - f[1] * along, u[2] - f[2] * along]);
  let fovH = record.fovH;
  let fovV = record.fovV;
  if (!Number.isFinite(fovH) || !Number.isFinite(fovV)) {
    const focal = Math.max(width, height) / 2 / Math.tan((settings.cameraFov * DEG) / 2);
    fovH = (2 * Math.atan(width / 2 / focal)) / DEG;
    fovV = (2 * Math.atan(height / 2 / focal)) / DEG;
  }
  return {
    f,
    u,
    r: cross3(f, u),
    tanH: Math.tan((fovH * DEG) / 2),
    tanV: Math.tan((fovV * DEG) / 2),
  };
}

// 照片的姿態 = 基準姿態 + 三個修正角（繞垂直軸=左右、繞右軸=上下、繞前軸=傾斜）。
function poseWith(item, p) {
  const b = item.base;
  let f = b.f;
  let u = b.u;
  const steps = [
    [[0, 0, 1], p[0]],
    [b.r, p[1]],
    [b.f, p[2]],
  ];
  for (const [axis, deg] of steps) {
    if (!deg) continue;
    const a = deg * DEG;
    f = rotVec(f, axis, a);
    u = rotVec(u, axis, a);
  }
  f = normalize3(f);
  const along = dot3(u, f);
  u = normalize3([u[0] - f[0] * along, u[1] - f[1] * along, u[2] - f[2] * along]);
  return { f, u, r: cross3(f, u), tanH: b.tanH, tanV: b.tanV };
}

function sampleGray(img, px, py) {
  const fx = (px + 1) * 0.5 * (img.w - 1);
  const fy = (1 - py) * 0.5 * (img.h - 1);
  const x0 = Math.max(0, Math.min(img.w - 2, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(img.h - 2, Math.floor(fy)));
  const tx = panoClamp(fx - x0, 0, 1);
  const ty = panoClamp(fy - y0, 0, 1);
  const g = img.g;
  const i = y0 * img.w + x0;
  const top = g[i] + (g[i + 1] - g[i]) * tx;
  const bottom = g[i + img.w] + (g[i + img.w + 1] - g[i + img.w]) * tx;
  return top + (bottom - top) * ty;
}

// 兩張照片在重疊區的相似度（正規化互相關）。只看目前的姿態，回傳 null 代表重疊太少。
function pairScore(gridA, poseA, imgB, poseB) {
  let n = 0;
  let sa = 0;
  let sb = 0;
  let saa = 0;
  let sbb = 0;
  let sab = 0;
  for (let j = 0; j < ALIGN_GY; j += 1) {
    for (let i = 0; i < ALIGN_GX; i += 1) {
      const x = NODE_X[i];
      const y = NODE_Y[j];
      const d0 = poseA.f[0] + poseA.r[0] * x * poseA.tanH + poseA.u[0] * y * poseA.tanV;
      const d1 = poseA.f[1] + poseA.r[1] * x * poseA.tanH + poseA.u[1] * y * poseA.tanV;
      const d2 = poseA.f[2] + poseA.r[2] * x * poseA.tanH + poseA.u[2] * y * poseA.tanV;
      const cz = d0 * poseB.f[0] + d1 * poseB.f[1] + d2 * poseB.f[2];
      if (cz < 0.05) continue;
      const px = (d0 * poseB.r[0] + d1 * poseB.r[1] + d2 * poseB.r[2]) / cz / poseB.tanH;
      const py = (d0 * poseB.u[0] + d1 * poseB.u[1] + d2 * poseB.u[2]) / cz / poseB.tanV;
      if (Math.abs(px) > 0.95 || Math.abs(py) > 0.95) continue;
      const va = gridA[j * ALIGN_GX + i];
      const vb = sampleGray(imgB, px, py);
      n += 1;
      sa += va;
      sb += vb;
      saa += va * va;
      sbb += vb * vb;
      sab += va * vb;
    }
  }
  if (n < ALIGN_MIN_OVERLAP) return null;
  const ma = sa / n;
  const mb = sb / n;
  const varA = saa / n - ma * ma;
  const varB = sbb / n - mb * mb;
  const cov = sab / n - ma * mb;
  const ncc = varA < 1e-5 || varB < 1e-5 ? 0 : cov / Math.sqrt(varA * varB);
  return { n, ncc };
}

function itemCost(items, j, p) {
  const item = items[j];
  const pose = poseWith(item, p);
  let cost = 0;
  let weight = 0;
  for (const { k, n } of item.neighbors) {
    const other = items[k];
    const score = pairScore(item.grid, pose, other.gray, other.pose);
    const lost = !score || score.n < n * ALIGN_KEEP_OVERLAP;
    cost += n * (lost ? ALIGN_LOSS_PENALTY : 1 - score.ncc);
    weight += n;
  }
  let prior = 0;
  for (let axis = 0; axis < 3; axis += 1) prior += (p[axis] / ALIGN_SIGMA[axis]) ** 2;
  return (weight ? cost / weight : 0) + ALIGN_PRIOR * prior;
}

// 第一輪先做左右方向的粗略搜尋（避開局部最低點），之後每輪只做逐步縮小步長的微調。
function refineItem(items, j, coarse) {
  const item = items[j];
  let p = item.p.slice();
  let best = itemCost(items, j, p);
  if (coarse) {
    for (const yaw of ALIGN_GRID_YAW) {
      const q = [yaw, p[1], p[2]];
      const cost = itemCost(items, j, q);
      if (cost < best - 1e-6) {
        best = cost;
        p = q;
      }
    }
  }
  for (const step of ALIGN_STEPS) {
    for (let guard = 0; guard < 10; guard += 1) {
      let moved = false;
      for (const axis of ALIGN_AXES) {
        for (const sign of [1, -1]) {
          const q = p.slice();
          q[axis] += sign * step;
          if (Math.abs(q[axis]) > ALIGN_LIMITS[axis]) continue;
          const cost = itemCost(items, j, q);
          if (cost < best - 1e-6) {
            best = cost;
            p = q;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }
  }
  item.p = p;
  item.pose = poseWith(item, p);
  return best;
}

// 比對對象在開始時就固定，並記下原本的重疊點數；搜尋時才不會靠減少重疊來降低代價。
function linkNeighbors(items) {
  items.forEach((item, i) => {
    const found = [];
    items.forEach((other, k) => {
      if (k === i || angleBetween(item.base.f, other.base.f) >= 85) return;
      const score = pairScore(item.grid, item.pose, other.gray, other.pose);
      if (score) found.push({ k, n: score.n });
    });
    item.neighbors = found.sort((a, b) => b.n - a.n).slice(0, ALIGN_MAX_NEIGHBORS);
  });
}

function scaledItems(items, scale) {
  return items.map((item) => {
    const base = { ...item.base, tanH: item.base.tanH * scale, tanV: item.base.tanV * scale };
    return { ...item, base, p: [0, 0, 0], pose: poseWith({ base }, [0, 0, 0]), neighbors: [] };
  });
}

// 取互相靠近的一小群照片，用不同視角比例各對齊一次，選整體最像的那個。
function estimateScale(items) {
  const center = items.reduce((a, b) => (b.neighbors.length > a.neighbors.length ? b : a));
  const sample = [...items]
    .sort((a, b) => angleBetween(center.base.f, a.base.f) - angleBetween(center.base.f, b.base.f))
    .slice(0, SCALE_SAMPLE);
  const costAt = (scale) => {
    const trial = scaledItems(sample, scale);
    linkNeighbors(trial);
    for (let round = 0; round < 3; round += 1) trial.forEach((_, j) => refineItem(trial, j, round === 0));
    return trial.reduce((sum, item, j) => sum + itemCost(trial, j, item.p), 0) / trial.length;
  };
  const neutral = costAt(1);
  let best = { scale: 1, cost: neutral - SCALE_MIN_GAIN };
  for (const scale of SCALE_TRIES) {
    if (scale === 1) continue;
    const cost = costAt(scale);
    if (cost < best.cost) best = { scale, cost };
  }
  return best.scale;
}

// 讓狀態文字有機會畫出來，張數多時畫面才不會像當掉。
function yieldToUi() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function alignItems(items, onProgress) {
  linkNeighbors(items);
  onProgress?.("估算鏡頭視角");
  await yieldToUi();
  const scale = estimateScale(items);
  if (scale !== 1) {
    scaledItems(items, scale).forEach((scaled, i) => Object.assign(items[i], scaled));
    linkNeighbors(items);
  }
  for (let round = 0; round < ALIGN_ROUNDS; round += 1) {
    onProgress?.(`第 ${round + 1}/${ALIGN_ROUNDS} 輪`);
    await yieldToUi();
    for (let j = 0; j < items.length; j += 1) refineItem(items, j, round === 0);
  }
  return scale;
}

function blurGray(img) {
  const { w, h, g } = img;
  const out = new Float32Array(g.length);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = panoClamp(y + dy, 0, h - 1);
        for (let dx = -1; dx <= 1; dx += 1) {
          sum += g[yy * w + panoClamp(x + dx, 0, w - 1)];
        }
      }
      out[y * w + x] = sum / 9;
    }
  }
  return { w, h, g: out };
}

async function prepareItems(shots, sessionYaw) {
  const items = [];
  let skipped = 0;
  for (const shot of shots) {
    const record = Number.isFinite(sessionYaw) ? { ...shot, yawFix: sessionYaw } : shot;
    let pix;
    try {
      pix = await readPixels(shot.blob, COMPOSE_SRC_W);
    } catch {
      skipped += 1;
      continue;
    }
    const base = basisFor(record, pix.w, pix.h);
    if (!base) {
      skipped += 1;
      continue;
    }
    const small = document.createElement("canvas");
    small.width = ALIGN_W;
    small.height = Math.max(1, Math.round((ALIGN_W * pix.h) / pix.w));
    const smallCtx = small.getContext("2d", { willReadFrequently: true });
    smallCtx.drawImage(pix.canvas, 0, 0, small.width, small.height);
    const data = smallCtx.getImageData(0, 0, small.width, small.height).data;
    const g = new Float32Array(small.width * small.height);
    for (let i = 0, j = 0; i < g.length; i += 1, j += 4) {
      g[i] = (0.2126 * data[j] + 0.7152 * data[j + 1] + 0.0722 * data[j + 2]) / 255;
    }
    // 輕微模糊後再比對，可以減少雜訊，又保留細節。
    const gray = blurGray({ w: small.width, h: small.height, g });
    const grid = new Float32Array(ALIGN_GX * ALIGN_GY);
    for (let j = 0; j < ALIGN_GY; j += 1) {
      for (let i = 0; i < ALIGN_GX; i += 1) {
        grid[j * ALIGN_GX + i] = sampleGray(gray, NODE_X[i], NODE_Y[j]);
      }
    }
    items.push({
      shot,
      base,
      tanV0: base.tanV,
      mesh: null,
      pose: poseWith({ base }, [0, 0, 0]),
      p: [0, 0, 0],
      gray,
      grid,
      neighbors: [],
      gain: 1,
    });
  }
  return { items, skipped };
}

// ---- 局部對齊：近距離拍攝時鏡頭會位移（視差），整張旋轉對不齊，改以特徵點配對後做平滑的網格微調 ----
const MESH_X = 7;
const MESH_Y = 11;
// 第一輪找大位移，第二輪在修正後的位置上找得更密。[橫向點數, 直向點數, 搜尋半徑]
const MATCH_PASSES = [[9, 14, 12], [15, 24, 7]];
const MATCH_NEIGHBORS = 8;
const ZOOM_SIGMA = 0.05;
const ZOOM_RANGE = [0.88, 1.12];
const MATCH_MIN_NCC = 0.72;
const LOW_BAND_W = 24;

function halveGray(img) {
  const w = img.w >> 1;
  const h = img.h >> 1;
  const g = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * 2 * img.w + x * 2;
      g[y * w + x] = (img.g[i] + img.g[i + 1] + img.g[i + img.w] + img.g[i + img.w + 1]) / 4;
    }
  }
  return { w, h, g };
}

function rayOf(pose, x, y) {
  const a = x * pose.tanH;
  const b = y * pose.tanV;
  return [
    pose.f[0] + pose.r[0] * a + pose.u[0] * b,
    pose.f[1] + pose.r[1] * a + pose.u[1] * b,
    pose.f[2] + pose.r[2] * a + pose.u[2] * b,
  ];
}

function projectRay(pose, d) {
  const cz = dot3(d, pose.f);
  if (cz < 0.05) return null;
  return [dot3(d, pose.r) / cz / pose.tanH, dot3(d, pose.u) / cz / pose.tanV];
}

function patchFrom(img, cx, cy, half, m, out) {
  // m = [xx, xy, yx, yy]：區塊的 1 像素位移對應到影像的位移。
  let k = 0;
  for (let v = -half; v <= half; v += 1) {
    for (let u = -half; u <= half; u += 1) {
      const fx = panoClamp(cx + m[0] * u + m[1] * v, 0, img.w - 1.001);
      const fy = panoClamp(cy + m[2] * u + m[3] * v, 0, img.h - 1.001);
      const x0 = fx | 0;
      const y0 = fy | 0;
      const tx = fx - x0;
      const ty = fy - y0;
      const i = y0 * img.w + x0;
      const g = img.g;
      const top = g[i] + (g[i + 1] - g[i]) * tx;
      const bottom = g[i + img.w] + (g[i + img.w + 1] - g[i + img.w]) * tx;
      out[k] = top + (bottom - top) * ty;
      k += 1;
    }
  }
  return out;
}

// 在 B 的搜尋窗中找和 A 區塊最像的位置，回傳位移（像素，含次像素）與相似度。
function searchPatch(imgA, ax, ay, imgB, bx, by, m, half, radius, unique) {
  const n = 2 * half + 1;
  const size = n + 2 * radius;
  const a = patchFrom(imgA, ax, ay, half, [1, 0, 0, 1], new Float32Array(n * n));
  let sa = 0;
  let saa = 0;
  for (const v of a) {
    sa += v;
    saa += v * v;
  }
  const count = n * n;
  const varA = saa / count - (sa / count) ** 2;
  if (varA < 2.5e-4) return null;
  // 結構張量：直線邊緣只有「垂直於邊」的位移可信，角點則兩個方向都可信。
  let gxx = 0;
  let gxy = 0;
  let gyy = 0;
  for (let y = 1; y < n - 1; y += 1) {
    for (let x = 1; x < n - 1; x += 1) {
      const i = y * n + x;
      const gx = a[i + 1] - a[i - 1];
      const gy = a[i + n] - a[i - n];
      gxx += gx * gx;
      gxy += gx * gy;
      gyy += gy * gy;
    }
  }
  const mean = (gxx + gyy) / 2;
  const spread = Math.hypot((gxx - gyy) / 2, gxy);
  const weak = Math.max(0, mean - spread) / Math.max(1e-9, mean + spread);
  const angle = Math.atan2(gxy, (gxx - gyy) / 2) / 2;
  const axis = [Math.cos(angle), Math.sin(angle)];
  const b = patchFrom(imgB, bx, by, half + radius, m, new Float32Array(size * size));
  const span = 2 * radius + 1;
  const scores = new Float32Array(span * span);
  let best = -1;
  let bestRank = -9;
  let bestAt = 0;
  let meanB = 0;
  for (let sy = 0; sy < span; sy += 1) {
    for (let sx = 0; sx < span; sx += 1) {
      let sb = 0;
      let sbb = 0;
      let sab = 0;
      for (let y = 0; y < n; y += 1) {
        let ib = (sy + y) * size + sx;
        let ia = y * n;
        for (let x = 0; x < n; x += 1, ib += 1, ia += 1) {
          const vb = b[ib];
          sb += vb;
          sbb += vb * vb;
          sab += a[ia] * vb;
        }
      }
      const varB = sbb / count - (sb / count) ** 2;
      const score = varB < 1e-4 ? 0 : (sab / count - (sa * sb) / count / count) / Math.sqrt(varA * varB);
      scores[sy * span + sx] = score;
      const rank = score - 0.04 * (((sx - radius) ** 2 + (sy - radius) ** 2) / radius ** 2);
      if (rank > bestRank) {
        bestRank = rank;
        best = score;
        meanB = sb / count;
        bestAt = sy * span + sx;
      }
    }
  }
  const px = bestAt % span;
  const py = (bestAt / span) | 0;
  if (px === 0 || py === 0 || px === span - 1 || py === span - 1) return null;
  if (unique) {
    // 另一個位置也差不多像（直線邊緣、重複花紋）就不採用。
    for (let sy = 0; sy < span; sy += 1) {
      for (let sx = 0; sx < span; sx += 1) {
        const along = (sx - px) * axis[0] + (sy - py) * axis[1];
        const side = (sy - py) * axis[0] - (sx - px) * axis[1];
        if (along * along + weak * side * side > 9 && scores[sy * span + sx] > best - unique) return null;
      }
    }
  }
  const peak = (l, c, r) => {
    const d = l - 2 * c + r;
    return d < -1e-6 ? panoClamp((0.5 * (l - r)) / d, -0.5, 0.5) : 0;
  };
  return {
    dx: px - radius + peak(scores[bestAt - 1], best, scores[bestAt + 1]),
    dy: py - radius + peak(scores[bestAt - span], best, scores[bestAt + span]),
    ncc: best,
    light: Math.log(Math.max(0.02, meanB) / Math.max(0.02, sa / count)),
    axis,
    weak,
  };
}

function matchPair(A, B, i, k, out, [nodesX, nodesY, radius]) {
  const toPix = (img, p) => [((p[0] + 1) / 2) * (img.w - 1), ((1 - p[1]) / 2) * (img.h - 1)];
  const toNorm = (img, x, y) => [(x / (img.w - 1)) * 2 - 1, 1 - (y / (img.h - 1)) * 2];
  const mapPix = (la, lb, x, y) => {
    const q = projectRay(B.pose, rayOf(A.pose, ...toNorm(la, x, y)));
    return q && toPix(lb, q);
  };
  const local = (la, lb, x, y) => {
    const c = mapPix(la, lb, x, y);
    const r = mapPix(la, lb, x + 4, y);
    const d = mapPix(la, lb, x, y + 4);
    return c && r && d ? { c, m: [(r[0] - c[0]) / 4, (d[0] - c[0]) / 4, (r[1] - c[1]) / 4, (d[1] - c[1]) / 4] } : null;
  };
  const found = [];
  for (let gy = 0; gy < nodesY; gy += 1) {
    for (let gx = 0; gx < nodesX; gx += 1) {
      const p = [-0.88 + (1.76 * gx) / (nodesX - 1), -0.92 + (1.84 * gy) / (nodesY - 1)];
      const q = projectRay(B.pose, rayOf(A.pose, p[0], p[1]));
      if (!q || Math.abs(q[0]) > 1 || Math.abs(q[1]) > 1) continue;
      const [la, lb] = [A.pyramid[1], B.pyramid[1]];
      const [cx, cy] = toPix(la, p);
      const near = local(la, lb, cx, cy);
      if (!near) continue;
      const coarse = searchPatch(la, cx, cy, lb, near.c[0], near.c[1], near.m, 5, radius, 0.05);
      if (!coarse || coarse.ncc < 0.6) continue;
      const move = (n, s) => [n.c[0] + n.m[0] * s.dx + n.m[1] * s.dy, n.c[1] + n.m[2] * s.dx + n.m[3] * s.dy];
      const hit = toNorm(lb, ...move(near, coarse));
      const [fa, fb] = [A.pyramid[0], B.pyramid[0]];
      const [ax, ay] = toPix(fa, p);
      const fineNear = local(fa, fb, ax, ay);
      if (!fineNear) continue;
      fineNear.c = toPix(fb, hit);
      const fine = searchPatch(fa, ax, ay, fb, fineNear.c[0], fineNear.c[1], fineNear.m, 9, 5, 0);
      if (!fine || fine.ncc < MATCH_MIN_NCC) continue;
      const b = toNorm(fb, ...move(fineNear, fine));
      if (Math.abs(b[0]) > 0.97 || Math.abs(b[1]) > 0.97) continue;
      found.push({ i, k, a: p, b, w: (fine.ncc - 0.6) / 0.4, light: fine.light, axis: fine.axis, weak: fine.weak, flow: [b[0] - q[0], b[1] - q[1]] });
    }
  }
  // 位移和周圍的配對差太多，多半是配錯。
  const aspect = B.pose.tanV / B.pose.tanH;
  for (const m of found) {
    const near = found
      .filter((o) => o !== m)
      .map((o) => ({ o, d: Math.hypot(o.a[0] - m.a[0], (o.a[1] - m.a[1]) * aspect) }))
      .sort((x, y) => x.d - y.d)
      .slice(0, 6);
    if (near.length < 3) continue;
    const mid = (axis) => near.map((x) => x.o.flow[axis]).sort((x, y) => x - y)[near.length >> 1];
    if (Math.hypot(m.flow[0] - mid(0), (m.flow[1] - mid(1)) * aspect) < 0.12) out.push(m);
  }
}

function unitRay(pose, p) {
  const v = rayOf(pose, p[0], p[1]);
  const length = Math.hypot(v[0], v[1], v[2]);
  return { d: [v[0] / length, v[1] / length, v[2] / length], length };
}

// 每組配對的兩個量測方向（切線向量）與權重：第一個垂直於邊緣，第二個沿著邊緣。
function matchAxes(pose, ray, m) {
  const t1 = normalize3(pose.r.map((r, c) => r * m.axis[0] - pose.u[c] * m.axis[1]));
  const along = dot3(t1, ray.d);
  const a = normalize3(t1.map((v, c) => v - ray.d[c] * along));
  return [[a, 1], [cross3(ray.d, a), Math.min(1, m.weak * 2)]];
}

function solveDense(A, b, n) {
  for (let c = 0; c < n; c += 1) {
    const pivot = A[c * n + c] || 1e-12;
    for (let r = c + 1; r < n; r += 1) {
      const t = A[r * n + c] / pivot;
      if (!t) continue;
      for (let k = c; k < n; k += 1) A[r * n + k] -= t * A[c * n + k];
      b[r] -= t * b[c];
    }
  }
  for (let r = n - 1; r >= 0; r -= 1) {
    let s = b[r];
    for (let k = r + 1; k < n; k += 1) s -= A[r * n + k] * b[k];
    b[r] = s / (A[r * n + r] || 1e-12);
  }
  return b;
}

// 目前姿態相對於感應器姿態的旋轉向量（小角度）。
function driftOf(item) {
  const sum = [0, 0, 0];
  for (const key of ["f", "u", "r"]) cross3(item.base[key], item.pose[key]).forEach((v, c) => { sum[c] += v / 2; });
  return sum;
}

// 由所有配對一次解出每張照片的旋轉與共同的視角比例，誤差平均分攤，不會一張張累積。
// 必須以感應器角度與設定視角為準：只看配對的話，把整體縮小也能降低誤差，拍滿一圈時就會留下缺口。
function solveRotations(items, matches) {
  const n = items.length * 3 + 1;
  const priorW = [1 / (1.2 * DEG) ** 2, 1 / (1.2 * DEG) ** 2, 1 / (3 * DEG) ** 2];
  const share = Math.min(1, (10 * items.length) / matches.length);
  const zoomOf = () => items[0].pose.tanV / items[0].tanV0;
  for (let round = 0; round < 6; round += 1) {
    const A = new Float64Array(n * n);
    const g = new Float64Array(n);
    for (const m of matches) {
      const [pi, pk] = [items[m.i].pose, items[m.k].pose];
      const [ri, rk] = [unitRay(pi, m.a), unitRay(pk, m.b)];
      const e = [ri.d[0] - rk.d[0], ri.d[1] - rk.d[1], ri.d[2] - rk.d[2]];
      const axes = matchAxes(pi, ri, m);
      const size = Math.hypot(...axes.map(([t, tw]) => tw * dot3(e, t)));
      const w = (share * m.w * Math.min(1, DEG / Math.max(size, 1e-9))) / (0.7 * DEG) ** 2;
      const grow = (ray, pose) => {
        const t = pose.f.map((f, c) => ray.d[c] - f / ray.length);
        const along = dot3(t, ray.d);
        return t.map((v, c) => v - ray.d[c] * along);
      };
      const [si, sk] = [grow(ri, pi), grow(rk, pk)];
      const cross = (d) => [[0, d[2], -d[1]], [-d[2], 0, d[0]], [d[1], -d[0], 0]];
      const [ci, ck] = [cross(ri.d), cross(rk.d)];
      const at = [m.i * 3, m.i * 3 + 1, m.i * 3 + 2, m.k * 3, m.k * 3 + 1, m.k * 3 + 2, n - 1];
      const J3 = [0, 1, 2].map((c) => [ci[c][0], ci[c][1], ci[c][2], -ck[c][0], -ck[c][1], -ck[c][2], si[c] - sk[c]]);
      for (const [t, tw] of axes) {
        const J = J3[0].map((_, x) => t[0] * J3[0][x] + t[1] * J3[1][x] + t[2] * J3[2][x]);
        const err = dot3(e, t);
        const wt = w * tw * tw;
        for (let x = 0; x < 7; x += 1) {
          g[at[x]] -= wt * J[x] * err;
          for (let y = 0; y < 7; y += 1) A[at[x] * n + at[y]] += wt * J[x] * J[y];
        }
      }
    }
    items.forEach((item, j) => {
      driftOf(item).forEach((drift, c) => {
        A[(j * 3 + c) * (n + 1)] += priorW[c];
        g[j * 3 + c] -= priorW[c] * drift;
      });
    });
    const zoomW = items.length / ZOOM_SIGMA ** 2;
    A[n * n - 1] += zoomW;
    g[n - 1] -= zoomW * Math.log(zoomOf());
    const step = solveDense(A, g, n);
    const grow = panoClamp(zoomOf() * Math.exp(step[n - 1]), ZOOM_RANGE[0], ZOOM_RANGE[1]) / zoomOf();
    items.forEach((item, j) => {
      const w = [step[j * 3], step[j * 3 + 1], step[j * 3 + 2]];
      const angle = Math.hypot(...w);
      let { f, u } = item.pose;
      if (angle > 1e-9) {
        const axis = w.map((v) => v / angle);
        f = normalize3(rotVec(f, axis, angle));
        u = rotVec(u, axis, angle);
        const along = dot3(u, f);
        u = normalize3(u.map((v, c) => v - f[c] * along));
      }
      item.pose = { f, u, r: cross3(f, u), tanH: item.pose.tanH * grow, tanV: item.pose.tanV * grow };
    });
  }
}

function meshWeights(x, y) {
  const gx = panoClamp(((x + 1) / 2) * (MESH_X - 1), 0, MESH_X - 1.0001);
  const gy = panoClamp(((y + 1) / 2) * (MESH_Y - 1), 0, MESH_Y - 1.0001);
  const x0 = gx | 0;
  const y0 = gy | 0;
  const tx = gx - x0;
  const ty = gy - y0;
  const i = y0 * MESH_X + x0;
  return [[i, (1 - tx) * (1 - ty)], [i + 1, tx * (1 - ty)], [i + MESH_X, (1 - tx) * ty], [i + MESH_X + 1, tx * ty]];
}

// 解出每張照片的平滑網格位移，讓配對點落在同一個方向（以共軛梯度法解最小平方）。
function solveMeshes(items, matches) {
  const nodes = MESH_X * MESH_Y;
  const n = items.length * nodes * 2;
  const x = new Float64Array(n);
  const rows = [];
  for (const m of matches) {
    const [pi, pk] = [items[m.i].pose, items[m.k].pose];
    const [ri, rk] = [unitRay(pi, m.a), unitRay(pk, m.b)];
    const pair = [];
    for (const [t, tw] of matchAxes(pi, ri, m)) {
      const idx = [];
      const val = [];
      for (const [j, pose, ray, p, sign] of [[m.i, pi, ri, m.a, 1], [m.k, pk, rk, m.b, -1]]) {
        const td = dot3(t, ray.d);
        const jx = (sign * pose.tanH * (dot3(t, pose.r) - td * dot3(ray.d, pose.r))) / ray.length;
        const jy = (sign * pose.tanV * (dot3(t, pose.u) - td * dot3(ray.d, pose.u))) / ray.length;
        for (const [node, w] of meshWeights(p[0], p[1])) {
          const at = (j * nodes + node) * 2;
          idx.push(at, at + 1);
          val.push(tw * jx * w, tw * jy * w);
        }
      }
      pair.push({ idx, val, rhs: -tw * (dot3(t, ri.d) - dot3(t, rk.d)), w: 0 });
    }
    rows.push({ pair, base: m.w / (0.12 * DEG) ** 2 });
  }
  const smooth = [];
  const diag = new Float64Array(n);
  items.forEach((item, j) => {
    const scale = [item.pose.tanH, item.pose.tanV];
    for (let node = 0; node < nodes; node += 1) {
      const gx = node % MESH_X;
      const gy = (node / MESH_X) | 0;
      for (let c = 0; c < 2; c += 1) {
        const at = (j * nodes + node) * 2 + c;
        diag[at] = scale[c] ** 2 / (5 * DEG) ** 2;
        const w = scale[c] ** 2 / (0.45 * DEG) ** 2;
        if (gx < MESH_X - 1) smooth.push([at, at + 2, w]);
        if (gy < MESH_Y - 1) smooth.push([at, at + MESH_X * 2, w]);
      }
    }
  });
  const value = (row, v) => {
    let s = 0;
    for (let q = 0; q < row.idx.length; q += 1) s += row.val[q] * v[row.idx[q]];
    return s;
  };
  const apply = (v, out) => {
    for (let q = 0; q < n; q += 1) out[q] = diag[q] * v[q];
    for (const [a, b, w] of smooth) {
      const d = w * (v[a] - v[b]);
      out[a] += d;
      out[b] -= d;
    }
    for (const { pair } of rows) {
      for (const row of pair) {
        const s = row.w * value(row, v);
        for (let q = 0; q < row.idx.length; q += 1) out[row.idx[q]] += s * row.val[q];
      }
    }
    return out;
  };
  for (let round = 0; round < 4; round += 1) {
    const r = new Float64Array(n);
    for (const { pair, base } of rows) {
      const left = Math.hypot(value(pair[0], x) - pair[0].rhs, value(pair[1], x) - pair[1].rhs);
      const w = base * Math.min(1, (0.35 * DEG) / Math.max(left, 1e-9));
      for (const row of pair) {
        row.w = w;
        for (let q = 0; q < row.idx.length; q += 1) r[row.idx[q]] += w * row.rhs * row.val[q];
      }
    }
    const Ap = apply(x, new Float64Array(n));
    for (let q = 0; q < n; q += 1) r[q] -= Ap[q];
    const p = r.slice();
    let rr = r.reduce((s, v) => s + v * v, 0);
    const stop = rr * 1e-8;
    for (let step = 0; step < 150 && rr > stop && rr > 1e-20; step += 1) {
      apply(p, Ap);
      let pAp = 0;
      for (let q = 0; q < n; q += 1) pAp += p[q] * Ap[q];
      const alpha = rr / pAp;
      let next = 0;
      for (let q = 0; q < n; q += 1) {
        x[q] += alpha * p[q];
        r[q] -= alpha * Ap[q];
        next += r[q] * r[q];
      }
      const beta = next / rr;
      rr = next;
      for (let q = 0; q < n; q += 1) p[q] = r[q] + beta * p[q];
    }
  }
  items.forEach((item, j) => { item.mesh = Float32Array.from(x.subarray(j * nodes * 2, (j + 1) * nodes * 2)); });
}

async function refineByMatches(items, onProgress) {
  for (const item of items) item.pyramid = [item.gray, halveGray(halveGray(item.gray))];
  let matches = [];
  for (let pass = 0; pass < MATCH_PASSES.length; pass += 1) {
    linkNeighbors(items);
    const near = items.map((item) => item.neighbors.slice(0, MATCH_NEIGHBORS).map((o) => o.k));
    matches = [];
    for (let i = 0; i < items.length; i += 1) {
      onProgress?.(`比對特徵 ${i + 1}/${items.length}（第 ${pass + 1}/${MATCH_PASSES.length} 輪）`);
      await yieldToUi();
      for (const k of near[i]) {
        if (k > i || !near[k].includes(i)) matchPair(items[i], items[k], i, k, matches, MATCH_PASSES[pass]);
      }
    }
    if (matches.length >= 6) solveRotations(items, matches);
  }
  for (const item of items) item.pyramid = null;
  if (matches.length >= 6) solveMeshes(items, matches);
  solveGains(items, matches);
}

// 投影到照片平面後，再扣掉網格位移，得到實際取樣位置。out = [px, py, 離邊距離]。
function projectWarped(item, dx, dy, dz, out) {
  const { f, r, u, tanH, tanV } = item.pose;
  const cz = dx * f[0] + dy * f[1] + dz * f[2];
  if (cz < 0.05) return false;
  const qx = (dx * r[0] + dy * r[1] + dz * r[2]) / cz / tanH;
  if (qx <= -1.3 || qx >= 1.3) return false;
  const qy = (dx * u[0] + dy * u[1] + dz * u[2]) / cz / tanV;
  if (qy <= -1.3 || qy >= 1.3) return false;
  let px = qx;
  let py = qy;
  const mesh = item.mesh;
  if (mesh) {
    for (let round = 0; round < 3; round += 1) {
      const gx = panoClamp(((px + 1) / 2) * (MESH_X - 1), 0, MESH_X - 1.0001);
      const gy = panoClamp(((py + 1) / 2) * (MESH_Y - 1), 0, MESH_Y - 1.0001);
      const x0 = gx | 0;
      const y0 = gy | 0;
      const tx = gx - x0;
      const ty = gy - y0;
      const i = (y0 * MESH_X + x0) * 2;
      const j = i + MESH_X * 2;
      const mx = (mesh[i] * (1 - tx) + mesh[i + 2] * tx) * (1 - ty) + (mesh[j] * (1 - tx) + mesh[j + 2] * tx) * ty;
      const my = (mesh[i + 1] * (1 - tx) + mesh[i + 3] * tx) * (1 - ty) + (mesh[j + 1] * (1 - tx) + mesh[j + 3] * tx) * ty;
      px = qx - mx;
      py = qy - my;
    }
  }
  if (px <= -1 || px >= 1 || py <= -1 || py >= 1) return false;
  out[0] = px;
  out[1] = py;
  out[2] = 1 - Math.max(Math.abs(px), Math.abs(py));
  return true;
}

// 由配對到的同一特徵比較亮度，解出每張照片的曝光倍率。不能用整張平均，否則拍到黑色螢幕的那張會被錯誤調亮。
function solveGains(items, matches) {
  const logs = new Float64Array(items.length);
  for (let round = 0; round < 80; round += 1) {
    const sum = new Float64Array(items.length);
    const weight = new Float64Array(items.length).fill(3);
    for (const m of matches) {
      sum[m.i] += m.w * (logs[m.k] + m.light);
      sum[m.k] += m.w * (logs[m.i] - m.light);
      weight[m.i] += m.w;
      weight[m.k] += m.w;
    }
    for (let j = 0; j < items.length; j += 1) logs[j] = (logs[j] + sum[j] / weight[j]) / 2;
  }
  items.forEach((item, j) => { item.gain = panoClamp(Math.exp(logs[j]), 0.7, 1.4); });
}
// 等距圓柱每個像素對應的方向向量。
function panoDirs(width) {
  const height = width / 2;
  const dirs = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const lat = (0.5 - (y + 0.5) / height) * Math.PI;
    const cl = Math.cos(lat);
    const sl = Math.sin(lat);
    for (let x = 0; x < width; x += 1) {
      const lon = ((x + 0.5) / width - 0.5) * 2 * Math.PI;
      const k = (y * width + x) * 3;
      dirs[k] = Math.sin(lon) * cl;
      dirs[k + 1] = Math.cos(lon) * cl;
      dirs[k + 2] = sl;
    }
  }
  return dirs;
}

// 在照片上做雙線性取樣，結果寫入 out[0..2]（0–255）。
function sampleRgb(data, w, h, px, py, out) {
  const fx = (px + 1) * 0.5 * (w - 1);
  const fy = (1 - py) * 0.5 * (h - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, w - 1);
  const y1 = Math.min(y0 + 1, h - 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const i00 = (y0 * w + x0) * 4;
  const i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4;
  const i11 = (y1 * w + x1) * 4;
  for (let c = 0; c < 3; c += 1) {
    const top = data[i00 + c] * (1 - tx) + data[i10 + c] * tx;
    const bottom = data[i01 + c] * (1 - tx) + data[i11 + c] * tx;
    out[c] = top * (1 - ty) + bottom * ty;
  }
}

// 把所有照片依各自的姿態合成等距圓柱全景：每個像素以最靠近照片中心的那張為主，只在窄接縫處混合。
// 視差造成的錯位不會被平均成一片重影；接縫寬度由 PANO_OPTIONS.seamFeather 決定（越小越接近硬接縫）。
async function composeEquirect(items, width, onProgress) {
  const height = width / 2;
  const total = width * height;
  const dirs = panoDirs(width);
  const proj = new Float32Array(3);
  const rgb = new Float32Array(3);

  // 第一段：只看幾何，記下每個像素離任一張照片邊緣最遠的距離。
  const bestEdge = new Float32Array(total).fill(-1);
  for (const item of items) {
    for (let p = 0; p < total; p += 1) {
      const k = p * 3;
      if (!projectWarped(item, dirs[k], dirs[k + 1], dirs[k + 2], proj)) continue;
      if (proj[2] > bestEdge[p]) bestEdge[p] = proj[2];
    }
  }

  // 第二段：只有離該像素最佳照片中心不超過羽化寬度的照片參與混合。
  const feather = Math.max(1e-3, PANO_OPTIONS.seamFeather);
  const sums = [new Float32Array(total), new Float32Array(total), new Float32Array(total)];
  const sumW = new Float32Array(total);
  // 大範圍明暗另外以寬漸層混合，接縫兩側的亮度才不會有明顯界線；細節仍走窄接縫，避免重影。
  const lows = [new Float32Array(total), new Float32Array(total), new Float32Array(total)];
  const lowW = new Float32Array(total);
  const low = new Float32Array(3);
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    onProgress?.(`${index + 1}/${items.length}`);
    const pix = await readPixels(item.shot.blob, COMPOSE_SRC_W);
    const data = pix.canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, pix.w, pix.h).data;
    const gain = item.gain;
    const tiny = document.createElement("canvas");
    tiny.width = LOW_BAND_W;
    tiny.height = Math.max(2, Math.round((LOW_BAND_W * pix.h) / pix.w));
    const tinyCtx = tiny.getContext("2d", { willReadFrequently: true });
    tinyCtx.imageSmoothingQuality = "high";
    tinyCtx.drawImage(pix.canvas, 0, 0, tiny.width, tiny.height);
    const tinyData = tinyCtx.getImageData(0, 0, tiny.width, tiny.height).data;
    for (let p = 0; p < total; p += 1) {
      const k = p * 3;
      if (!projectWarped(item, dirs[k], dirs[k + 1], dirs[k + 2], proj)) continue;
      sampleRgb(tinyData, tiny.width, tiny.height, proj[0], proj[1], low);
      const wide = proj[2] * proj[2] + 1e-5;
      lows[0][p] += wide * gain * low[0];
      lows[1][p] += wide * gain * low[1];
      lows[2][p] += wide * gain * low[2];
      lowW[p] += wide;
      const wt = Math.min(1, Math.max(0, (proj[2] - bestEdge[p] + feather) / feather));
      if (wt <= 0) continue;
      sampleRgb(data, pix.w, pix.h, proj[0], proj[1], rgb);
      sums[0][p] += wt * gain * (rgb[0] - low[0]);
      sums[1][p] += wt * gain * (rgb[1] - low[1]);
      sums[2][p] += wt * gain * (rgb[2] - low[2]);
      sumW[p] += wt;
    }
    pix.canvas.width = 0;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const out = ctx.createImageData(width, height);
  const o = out.data;
  let covered = 0;
  for (let p = 0; p < total; p += 1) {
    const k = p * 4;
    const wsum = sumW[p];
    if (wsum > 1e-6) {
      o[k] = sums[0][p] / wsum + lows[0][p] / lowW[p];
      o[k + 1] = sums[1][p] / wsum + lows[1][p] / lowW[p];
      o[k + 2] = sums[2][p] / wsum + lows[2][p] / lowW[p];
      covered += 1;
    } else {
      o[k] = 28;
      o[k + 1] = 26;
      o[k + 2] = 22;
    }
    o[k + 3] = 255;
  }
  ctx.putImageData(out, 0, 0);
  return { canvas, coverage: covered / total };
}

async function withPanoXmp(blob, width, height) {
  const input = new Uint8Array(await blob.arrayBuffer());
  if (input[0] !== 0xff || input[1] !== 0xd8) return blob;
  const xml = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:GPano="http://ns.google.com/photos/1.0/panorama/"><GPano:UsePanoramaViewer>True</GPano:UsePanoramaViewer><GPano:ProjectionType>equirectangular</GPano:ProjectionType><GPano:FullPanoWidthPixels>${width}</GPano:FullPanoWidthPixels><GPano:FullPanoHeightPixels>${height}</GPano:FullPanoHeightPixels><GPano:CroppedAreaImageWidthPixels>${width}</GPano:CroppedAreaImageWidthPixels><GPano:CroppedAreaImageHeightPixels>${height}</GPano:CroppedAreaImageHeightPixels><GPano:CroppedAreaLeftPixels>0</GPano:CroppedAreaLeftPixels><GPano:CroppedAreaTopPixels>0</GPano:CroppedAreaTopPixels><GPano:PoseHeadingDegrees>0</GPano:PoseHeadingDegrees></rdf:Description></rdf:RDF></x:xmpmeta>`;
  const encoder = new TextEncoder();
  const header = encoder.encode("http://ns.adobe.com/xap/1.0/\0");
  const body = encoder.encode(xml);
  const length = 2 + header.length + body.length;
  if (length > 65535) return blob;
  const segment = new Uint8Array(2 + length);
  segment[0] = 0xff;
  segment[1] = 0xe1;
  segment[2] = length >> 8;
  segment[3] = length & 255;
  segment.set(header, 4);
  segment.set(body, 4 + header.length);
  const out = new Uint8Array(input.length + segment.length);
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(segment, 2);
  out.set(input.subarray(2), 2 + segment.length);
  return new Blob([out], { type: "image/jpeg" });
}

function averagePosition(records) {
  const located = records.filter((record) => Number.isFinite(record.lat) && Number.isFinite(record.lon));
  if (!located.length) return { lat: null, lon: null };
  return {
    lat: located.reduce((sum, record) => sum + record.lat, 0) / located.length,
    lon: located.reduce((sum, record) => sum + record.lon, 0) / located.length,
  };
}

async function buildPano(spotId, shots) {
  setPanoStatus("讀取照片…");
  const prepared = await prepareItems(shots, sessionYawOf(shots));
  const items = prepared.items;
  if (!items.length) throw new Error("no-basis");
  if (PANO_OPTIONS.align && items.length > 1) {
    setPanoStatus("對齊照片…");
    await alignItems(items, (text) => setPanoStatus(`對齊照片… ${text}`));
    await refineByMatches(items, (text) => setPanoStatus(`對齊照片… ${text}`));
  }
  const result = await composeEquirect(items, PANO_WIDTH, (text) => setPanoStatus(`組合中… ${text}`));
  let blob = await new Promise((resolve, reject) => {
    result.canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("blob"))), "image/jpeg", 0.9);
  });
  const pixelWidth = result.canvas.width;
  const pixelHeight = result.canvas.height;
  blob = await withPanoXmp(blob, pixelWidth, pixelHeight);
  const position = averagePosition(shots);
  const built = new Date();
  try {
    blob = await withExif(blob, {
      when: exifDate(built),
      model: "TimeCam Panorama",
      width: pixelWidth,
      height: pixelHeight,
      lat: position.lat,
      lon: position.lon,
    });
  } catch {
    /* 位置寫不進檔案時，仍保留全景圖 */
  }
  const first = [...shots].sort((a, b) => String(a.takenAt).localeCompare(String(b.takenAt)))[0] || {};
  const filename = filenameFor(built).replace("時間相機_", "時間相機_全景_");
  const record = {
    id: `pano-${spotId}-${built.getTime().toString(36)}`,
    kind: "pano",
    panoOf: spotId,
    takenAt: built.toISOString(),
    place: first.place || "",
    lat: position.lat,
    lon: position.lon,
    weather: first.weather || "",
    heading: null,
    pitch: null,
    altitude: Number.isFinite(first.altitude) ? first.altitude : null,
    camera: `全景 ${items.length} 張`,
    direction: "",
    spotId: "",
    filename,
    source: "環景",
    shots: items.length,
    algo: PANO_ALGO,
    coverage: Math.round(result.coverage * 1000) / 1000,
    blob,
  };
  const all = await idbAll();
  for (const old of all.filter((item) => item.kind === "pano" && item.panoOf === spotId)) {
    await idbDelete(old.id);
  }
  await idbPut(record);
  maybeSync();
  return { record, count: items.length, skipped: prepared.skipped, coverage: result.coverage };
}

function ensureViewerGl() {
  if (pano.gl) return pano.gl;
  const options = { antialias: false, alpha: false, depth: false, preserveDrawingBuffer: false };
  const gl = pui.canvas.getContext("webgl", options) || pui.canvas.getContext("experimental-webgl", options);
  if (!gl) throw new Error("webgl");
  const program = buildProgram(gl, PANO_VIEW_FRAG);
  gl.useProgram(program);
  bindQuad(gl);
  pano.gl = gl;
  pano.program = program;
  pano.uniforms = {
    tex: gl.getUniformLocation(program, "uTex"),
    tan: gl.getUniformLocation(program, "uTan"),
    yaw: gl.getUniformLocation(program, "uYaw"),
    pitch: gl.getUniformLocation(program, "uPitch"),
  };
  pano.texture = setupTexture(gl);
  return gl;
}

async function uploadEquirect(blob) {
  const gl = ensureViewerGl();
  let source = await loadBitmap(blob);
  const size = bitmapSize(source);
  const max = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
  if (size.width > max) {
    const scaled = document.createElement("canvas");
    scaled.width = max;
    scaled.height = Math.round((max * size.height) / size.width);
    scaled.getContext("2d").drawImage(source, 0, 0, scaled.width, scaled.height);
    source.close?.();
    source = scaled;
  }
  gl.bindTexture(gl.TEXTURE_2D, pano.texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  source.close?.();
  pano.hasTexture = true;
}

function requestPanoDraw() {
  if (!pano.frame && pano.open) pano.frame = requestAnimationFrame(drawPano);
}

function drawPano() {
  pano.frame = 0;
  if (!pano.open || !pano.gl || !pano.hasTexture) return;
  if (pano.gyro) {
    if (state.rot) {
      const f = state.rot.f;
      const targetYaw = Math.atan2(f[0], f[1]) / DEG + (Number.isFinite(state.yawFix) ? state.yawFix : 0);
      const targetPitch = Math.asin(panoClamp(f[2], -1, 1)) / DEG;
      pano.yaw += wrap180(targetYaw - pano.yaw) * 0.35;
      pano.pitch += (targetPitch - pano.pitch) * 0.35;
    } else if (performance.now() - pano.gyroSince > 1800) {
      stopPanoGyro();
      setPanoStatus("這台裝置沒有方向感應器，請改用拖曳", 2600);
    }
  }
  pano.yaw = ((pano.yaw % 360) + 360) % 360;
  pano.pitch = panoClamp(pano.pitch, -89, 89);
  const gl = pano.gl;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const width = Math.max(1, Math.round(pui.canvas.clientWidth * dpr));
  const height = Math.max(1, Math.round(pui.canvas.clientHeight * dpr));
  if (pui.canvas.width !== width || pui.canvas.height !== height) {
    pui.canvas.width = width;
    pui.canvas.height = height;
  }
  gl.viewport(0, 0, width, height);
  gl.useProgram(pano.program);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, pano.texture);
  gl.uniform1i(pano.uniforms.tex, 0);
  const tanV = Math.tan((pano.fov * DEG) / 2);
  gl.uniform2f(pano.uniforms.tan, tanV * (width / height), tanV);
  gl.uniform1f(pano.uniforms.yaw, pano.yaw * DEG);
  gl.uniform1f(pano.uniforms.pitch, pano.pitch * DEG);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  updatePanoInfo(width / height);
  if (pano.gyro) requestPanoDraw();
}

function updatePanoInfo(aspect) {
  const text = `${pano.shotCount} 張 · 朝向 ${Math.round(pano.yaw)}° · 拖曳轉動，滾輪或雙指縮放`;
  if (pui.info.textContent !== text) pui.info.textContent = text;
  if (!pano.cone) return;
  const hfov = (2 * Math.atan(Math.tan((pano.fov * DEG) / 2) * aspect)) / DEG;
  const now = performance.now();
  if (now - pano.mapAt < 90) return;
  if (Math.abs(wrap180(pano.yaw - pano.mapYaw)) < 1 && Math.abs(hfov - pano.mapFov) < 1) return;
  pano.mapAt = now;
  pano.mapYaw = pano.yaw;
  pano.mapFov = hfov;
  pano.cone.setLatLngs(viewCone(pano.lat, pano.lon, pano.yaw, Math.min(150, hfov), 60));
}

async function setupPanoMap() {
  if (pano.map) {
    pano.map.remove();
    pano.map = null;
    pano.cone = null;
  }
  if (!Number.isFinite(pano.lat) || !Number.isFinite(pano.lon)) {
    pui.map.hidden = true;
    return;
  }
  pui.map.hidden = false;
  try {
    await loadLeaflet();
  } catch {
    pui.map.hidden = true;
    return;
  }
  if (!pano.open) return;
  const map = L.map(pui.map, { zoomControl: false, attributionControl: false, scrollWheelZoom: false });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(map);
  map.setView([pano.lat, pano.lon], 18);
  L.circleMarker([pano.lat, pano.lon], {
    radius: 6,
    color: "#fff",
    weight: 2,
    fillColor: "#e7a322",
    fillOpacity: 1,
  }).addTo(map);
  pano.cone = L.polygon(viewCone(pano.lat, pano.lon, pano.yaw, 60, 60), {
    color: "#e7a322",
    weight: 1,
    fillColor: "#e7a322",
    fillOpacity: 0.4,
  }).addTo(map);
  pano.map = map;
  pano.mapYaw = -999;
  requestAnimationFrame(() => map.invalidateSize());
  requestPanoDraw();
}

function stopPanoGyro() {
  pano.gyro = false;
  pui.gyro.classList.remove("is-on");
  pui.gyro.setAttribute("aria-pressed", "false");
}

function panoShots(all, spotId) {
  return all.filter((record) => record.spotId === spotId && record.kind !== "pano" && record.blob);
}

function latestPano(all, spotId) {
  return all
    .filter((record) => record.kind === "pano" && record.panoOf === spotId && record.blob)
    .sort((a, b) => String(b.takenAt).localeCompare(String(a.takenAt)))[0] || null;
}

function coverageText(coverage) {
  return coverage < 0.98 ? `有 ${Math.round((1 - coverage) * 100)}% 沒有照片覆蓋，可再補拍該方向` : "";
}

function panoErrorText(error) {
  const code = String(error?.message || "");
  if (code === "webgl") return "這個瀏覽器不支援 WebGL，無法顯示全景。";
  if (code === "no-basis") return "這些照片沒有方向資料，無法組合。請用環景模式重拍。";
  return "全景組合失敗，請再按一次重新組合。";
}

async function openPano(spotId, fromHash = false) {
  if (!spotId) return;
  const token = pano.token + 1;
  pano.token = token;
  pano.spotId = spotId;
  pano.open = true;
  pano.hasTexture = false;
  pui.screen.hidden = false;
  pui.info.textContent = "讀取照片…";
  stopPanoGyro();
  if (!fromHash) {
    const hash = `#pano=${encodeURIComponent(spotId)}`;
    if (location.hash !== hash) history.pushState(null, "", hash);
  }
  setPanoStatus("讀取照片…");
  try {
    const all = await idbAll();
    const shots = panoShots(all, spotId);
    const cached = latestPano(all, spotId);
    const position = averagePosition(shots.length ? shots : cached ? [cached] : []);
    pano.lat = position.lat;
    pano.lon = position.lon;
    let record = null;
    if (cached && cached.algo === PANO_ALGO && cached.shots >= shots.length) {
      record = cached;
    } else if (shots.length) {
      const built = await buildPano(spotId, shots);
      if (token !== pano.token) return;
      record = built.record;
      if (built.skipped) setPanoStatus(`有 ${built.skipped} 張沒有方向資料，沒放進全景`, 3200);
    }
    if (!record) {
      setPanoStatus("這台裝置沒有這個點位的照片。請先到設定按「立即同步」。");
      pui.info.textContent = "找不到照片";
      return;
    }
    if (token !== pano.token) return;
    pano.blob = record.blob;
    pano.filename = record.filename || pano.filename;
    pano.shotCount = record.shots || shots.length;
    await uploadEquirect(record.blob);
    if (token !== pano.token) return;
    pano.yaw = 0;
    pano.pitch = 0;
    pano.fov = 75;
    const note = coverageText(Number(record.coverage ?? 1));
    setPanoStatus(note, note ? 4200 : 0);
    requestPanoDraw();
    setupPanoMap();
  } catch (error) {
    setPanoStatus(panoErrorText(error));
    pui.info.textContent = "無法顯示";
  }
}

async function rebuildPano() {
  if (!pano.open || !pano.spotId || pano.busy) return;
  pano.busy = true;
  const token = pano.token;
  try {
    const all = await idbAll();
    const shots = panoShots(all, pano.spotId);
    if (!shots.length) {
      setPanoStatus("這台裝置沒有可組合的照片", 2600);
      return;
    }
    const built = await buildPano(pano.spotId, shots);
    if (token !== pano.token) return;
    pano.blob = built.record.blob;
    pano.filename = built.record.filename;
    pano.shotCount = built.count;
    await uploadEquirect(pano.blob);
    const note = coverageText(built.coverage);
    setPanoStatus(note || (built.skipped ? `有 ${built.skipped} 張沒有方向資料，沒放進全景` : "組合完成"), 3600);
    requestPanoDraw();
  } catch (error) {
    setPanoStatus(panoErrorText(error), 3600);
  } finally {
    pano.busy = false;
  }
}

function closePano() {
  pano.open = false;
  pano.token += 1;
  pui.screen.hidden = true;
  if (pano.frame) cancelAnimationFrame(pano.frame);
  pano.frame = 0;
  pano.pointers.clear();
  stopPanoGyro();
  setPanoStatus("");
  if (pano.map) {
    pano.map.remove();
    pano.map = null;
    pano.cone = null;
  }
  pui.map.hidden = true;
  if (/^#pano=/.test(location.hash)) {
    history.replaceState(null, "", `${location.pathname}${location.search}`);
  }
}

function savePanoImage() {
  if (!pano.blob) return;
  const url = URL.createObjectURL(pano.blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = pano.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function pointerDistance() {
  const [a, b] = [...pano.pointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
}

pui.canvas.addEventListener("pointerdown", (event) => {
  pui.canvas.setPointerCapture(event.pointerId);
  pano.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (pano.pointers.size === 2) pano.pinch = pointerDistance();
  if (pano.gyro) stopPanoGyro();
});

pui.canvas.addEventListener("pointermove", (event) => {
  const last = pano.pointers.get(event.pointerId);
  if (!last) return;
  const dx = event.clientX - last.x;
  const dy = event.clientY - last.y;
  pano.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (pano.pointers.size >= 2) {
    const distance = pointerDistance();
    if (pano.pinch > 0 && distance > 0) {
      pano.fov = panoClamp((pano.fov * pano.pinch) / distance, 30, 110);
    }
    pano.pinch = distance;
  } else {
    const degPerPx = pano.fov / Math.max(1, pui.canvas.clientHeight);
    pano.yaw -= dx * degPerPx;
    pano.pitch += dy * degPerPx;
  }
  requestPanoDraw();
});

function endPointer(event) {
  pano.pointers.delete(event.pointerId);
  pano.pinch = pano.pointers.size >= 2 ? pointerDistance() : 0;
}

pui.canvas.addEventListener("pointerup", endPointer);
pui.canvas.addEventListener("pointercancel", endPointer);

pui.canvas.addEventListener("wheel", (event) => {
  event.preventDefault();
  pano.fov = panoClamp(pano.fov * Math.exp(event.deltaY * 0.0012), 30, 110);
  requestPanoDraw();
}, { passive: false });

window.addEventListener("resize", () => requestPanoDraw());

pui.close.addEventListener("click", closePano);
pui.save.addEventListener("click", savePanoImage);
pui.rebuild.addEventListener("click", rebuildPano);
pui.mapOpen.addEventListener("click", () => {
  const spotId = pano.spotId;
  closePano();
  openMap({ spotId });
});
pui.gyro.addEventListener("click", async () => {
  if (pano.gyro) {
    stopPanoGyro();
    return;
  }
  await enableLevel();
  pano.gyro = true;
  pano.gyroSince = performance.now();
  pui.gyro.classList.add("is-on");
  pui.gyro.setAttribute("aria-pressed", "true");
  requestPanoDraw();
});

if (location.hash.startsWith("#pano=")) {
  openPano(decodeURIComponent(location.hash.slice(6)), true);
}
