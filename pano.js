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

const PANO_OPTIONS = { align: true };
const PANO_ALGO = 2;
const PANO_WIDTH = 2048;
const COMPOSE_SRC_W = 1024;
const ALIGN_W = 320;
const ALIGN_GX = 28;
const ALIGN_GY = 21;
const ALIGN_MIN_OVERLAP = 30;
const ALIGN_LOSS_PENALTY = 0.3;
// 只調整指南針最不準的「左右轉向」(0)；手機的上下與傾斜來自重力感應，通常很準。
const ALIGN_AXES = [0];
const ALIGN_GRID_YAW = [-24, -20, -16, -12, -8, -4, 0, 4, 8, 12, 16, 20, 24];
const ALIGN_GRID_TILT = [-6, -3, 0, 3, 6];
const ALIGN_STEPS = [1.2, 0.6, 0.3, 0.15];
const ALIGN_LIMIT = 30;
const ALIGN_ROUNDS = 8;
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
  for (const k of item.neighbors) {
    const other = items[k];
    const score = pairScore(item.grid, pose, other.gray, other.pose);
    cost += score ? 1 - score.ncc : ALIGN_LOSS_PENALTY;
  }
  return cost;
}

// 第一輪先做粗略格點搜尋（避開局部最低點），之後每輪只做逐步縮小步長的微調。
function refineItem(items, j, coarse) {
  const item = items[j];
  const center = item.p.slice();
  let p = center.slice();
  let best = itemCost(items, j, p);
  if (coarse) {
    const gridYaw = ALIGN_AXES.includes(0) ? ALIGN_GRID_YAW : [0];
    const gridPitch = ALIGN_AXES.includes(1) ? ALIGN_GRID_TILT : [0];
    const gridRoll = ALIGN_AXES.includes(2) ? ALIGN_GRID_TILT : [0];
    for (const dy of gridYaw) {
      for (const dp of gridPitch) {
        for (const dr of gridRoll) {
          const q = [center[0] + dy, center[1] + dp, center[2] + dr];
          if (q.some((value) => Math.abs(value) > ALIGN_LIMIT)) continue;
          const cost = itemCost(items, j, q);
          if (cost < best - 1e-6) {
            best = cost;
            p = q;
          }
        }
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
          if (Math.abs(q[axis]) > ALIGN_LIMIT) continue;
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
}

function alignItems(items, onProgress) {
  for (const item of items) item.neighbors = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let k = i + 1; k < items.length; k += 1) {
      if (angleBetween(items[i].base.f, items[k].base.f) < 85) {
        items[i].neighbors.push(k);
        items[k].neighbors.push(i);
      }
    }
  }
  // 每張照片的比對對象在開始時就固定下來；否則搜尋會為了「多一組有重疊的配對」而把照片推離正確位置。
  for (const item of items) {
    item.neighbors = item.neighbors.filter((k) => {
      const other = items[k];
      return pairScore(item.grid, item.pose, other.gray, other.pose) !== null;
    });
  }
  let anchor = 0;
  items.forEach((item, index) => {
    if (item.neighbors.length > items[anchor].neighbors.length) anchor = index;
  });
  for (let round = 0; round < ALIGN_ROUNDS; round += 1) {
    for (let j = 0; j < items.length; j += 1) {
      if (j === anchor) continue;
      onProgress?.(`對齊 ${j + 1}/${items.length}（第 ${round + 1} 輪）`);
      refineItem(items, j, round === 0);
    }
  }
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
    let sum = 0;
    for (let i = 0, j = 0; i < g.length; i += 1, j += 4) {
      const v = (0.2126 * data[j] + 0.7152 * data[j + 1] + 0.0722 * data[j + 2]) / 255;
      g[i] = v;
      sum += v;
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
      pose: poseWith({ base }, [0, 0, 0]),
      p: [0, 0, 0],
      gray,
      grid,
      luma: sum / g.length,
      neighbors: [],
      gain: 1,
    });
  }
  return { items, skipped };
}

// 把所有照片依各自的姿態加權平均（越靠近照片中心權重越高），合成等距圓柱全景。
async function composeEquirect(items, width, onProgress) {
  const height = width / 2;
  const total = width * height;
  const dirs = new Float32Array(total * 3);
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
  const sums = [new Float32Array(total), new Float32Array(total), new Float32Array(total)];
  const sumW = new Float32Array(total);
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    onProgress?.(`${index + 1}/${items.length}`);
    const pix = await readPixels(item.shot.blob, COMPOSE_SRC_W);
    const data = pix.canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, pix.w, pix.h).data;
    const { f, r, u, tanH, tanV } = item.pose;
    const iH = 1 / tanH;
    const iV = 1 / tanV;
    const gain = item.gain;
    const w = pix.w;
    const h = pix.h;
    for (let p = 0; p < total; p += 1) {
      const k = p * 3;
      const dx = dirs[k];
      const dy = dirs[k + 1];
      const dz = dirs[k + 2];
      const cz = dx * f[0] + dy * f[1] + dz * f[2];
      if (cz < 0.05) continue;
      const px = ((dx * r[0] + dy * r[1] + dz * r[2]) / cz) * iH;
      if (px <= -1 || px >= 1) continue;
      const py = ((dx * u[0] + dy * u[1] + dz * u[2]) / cz) * iV;
      if (py <= -1 || py >= 1) continue;
      const edge = 1 - Math.max(Math.abs(px), Math.abs(py));
      const wt = edge * edge * edge;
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
        sums[c][p] += wt * gain * (top * (1 - ty) + bottom * ty);
      }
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
      o[k] = sums[0][p] / wsum;
      o[k + 1] = sums[1][p] / wsum;
      o[k + 2] = sums[2][p] / wsum;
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
    alignItems(items, (text) => setPanoStatus(`對齊照片… ${text}`));
  }
  const meanLuma = items.reduce((sum, item) => sum + item.luma, 0) / items.length;
  for (const item of items) item.gain = panoClamp(meanLuma / Math.max(0.02, item.luma), 0.85, 1.18);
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
  if (!(coverage < 0.98)) return "";
  const missing = Math.round((1 - coverage) * 100);
  if (missing >= 40) return `已組合已拍的部分。大約還有 ${missing}% 沒拍到，空白處之後可以補拍。`;
  return `有 ${missing}% 沒有照片覆蓋，可再補拍該方向`;
}

// 沒拍完時，一打開就看向已拍照片的平均方向，而不是正北的空白處。
function initialView(shots) {
  const yaw = sessionYawOf(shots);
  let x = 0;
  let y = 0;
  let z = 0;
  let count = 0;
  for (const shot of shots) {
    let forward = null;
    if (Array.isArray(shot.rot) && shot.rot.length >= 3 && shot.rot.slice(0, 3).every(Number.isFinite)) {
      const fix = Number.isFinite(yaw) ? yaw : (Number.isFinite(shot.yawFix) ? shot.yawFix : 0);
      forward = rotateAz(shot.rot.slice(0, 3), fix);
    } else if (Number.isFinite(shot.nomAz) && Number.isFinite(shot.nomPitch)) {
      forward = dirVector(shot.nomAz, shot.nomPitch);
    } else if (Number.isFinite(shot.heading)) {
      forward = dirVector(shot.heading, Number.isFinite(shot.pitch) ? shot.pitch : 0);
    }
    if (!forward) continue;
    x += forward[0];
    y += forward[1];
    z += forward[2];
    count += 1;
  }
  const length = Math.hypot(x, y, z);
  if (!count || length < 0.15) return { yaw: 0, pitch: 0 };
  return {
    yaw: Math.atan2(x, y) / DEG,
    pitch: Math.asin(panoClamp(z / length, -1, 1)) / DEG,
  };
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
    const view = initialView(shots);
    pano.yaw = view.yaw;
    pano.pitch = panoClamp(view.pitch, -89, 89);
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
    const view = initialView(shots);
    pano.yaw = view.yaw;
    pano.pitch = panoClamp(view.pitch, -89, 89);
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
