import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

// Stacked bottom to top. `unsplit` is an older day's estimated total, which has
// no per-type breakdown; `toolCalls` is only drawn in the Activity metric.
const TYPES = [
  { key: 'toolCalls', label: 'Tool calls', color: '#7f858a', activity: true },
  { key: 'unsplit', label: 'Estimated total', color: '#5d6266' },
  { key: 'cacheRead', label: 'Cache read', color: '#454a4e' },
  { key: 'cacheWrite', label: 'Cache write', color: '#757b80' },
  { key: 'input', label: 'Input', color: '#c9cdd0' },
  { key: 'output', label: 'Output', color: '#ff6d10' },
];
const SEGS = TYPES.length;

const FAMILIES = [
  { key: 'opus', label: 'Opus', color: '#c9cdd0' },
  { key: 'sonnet', label: 'Sonnet', color: '#8d9398' },
  { key: 'haiku', label: 'Haiku', color: '#5d6266' },
  { key: 'fable', label: 'Fable', color: '#ff6d10' },
  { key: 'other', label: 'Other', color: '#3d4144' },
];

const PITCH = 1.5; // distance between day cells
const TILE = 1.25; // footprint of the empty-day tile
const MIN_SEGMENT = 0.07; // thinnest visible slice of a tower
const EDGE = '0.035'; // outline width in world units, as a GLSL float
const DAY_MS = 86400000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const state = { metric: 'total', color: 'mix', scale: 'sqrt' };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (n) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(2)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)}k`
        : String(n);
const family = (model) => FAMILIES.find((f) => model?.includes(f.key)) ?? FAMILIES.at(-1);
const sumTokens = (t) => t.input + t.output + t.cacheWrite + t.cacheRead + t.unsplit;
const amount = (day, type) => (type.activity ? day.toolCalls : day.tokens[type.key]);
const TOKEN_TYPES = TYPES.filter((t) => !t.activity);
const STUB = TYPES.findIndex((t) => t.activity);

// Dates are calendar days (YYYY-MM-DD); do the arithmetic in UTC so DST can't shift a cell.
const toUTC = (date) => Date.parse(`${date}T00:00:00Z`);
const formatDay = (date, opts) =>
  new Date(toUTC(date)).toLocaleDateString(undefined, { timeZone: 'UTC', ...opts });

// Contribution-calendar grid: one column per week, Sunday at the back, Saturday at the front.
function layout(days) {
  const firstDay = toUTC(days[0].date);
  const start = firstDay - new Date(firstDay).getUTCDay() * DAY_MS;
  const count = Math.round((toUTC(days.at(-1).date) - start) / DAY_MS) + 1;
  const weeks = Math.ceil(count / 7);
  const width = weeks * PITCH;
  const depth = 7 * PITCH;
  const cellX = (i) => (Math.floor(i / 7) + 0.5) * PITCH - width / 2;
  const cellZ = (i) => ((i % 7) + 0.5) * PITCH - depth / 2;

  const cells = Array.from({ length: count }, (_, i) => ({ x: cellX(i), z: cellZ(i) }));
  const buildings = days.map((day) => {
    const i = Math.round((toUTC(day.date) - start) / DAY_MS);
    return { day, x: cellX(i), z: cellZ(i) };
  });

  const labels = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(start + i * DAY_MS);
    if (d.getUTCDate() !== 1 && i !== 0) continue;
    // Skip a partial first month if the next month's label would land on top of it.
    if (i === 0 && d.getUTCDate() > 21) continue;
    const jan = d.getUTCMonth() === 0 || i === 0;
    labels.push({
      text: d.toLocaleDateString(undefined, {
        timeZone: 'UTC',
        month: 'short',
        ...(jan && { year: 'numeric' }),
      }),
      pos: new THREE.Vector3(cellX(i), 0, depth / 2 + 0.5),
      bold: true,
    });
  }
  for (const row of [1, 3, 5]) {
    labels.push({
      text: WEEKDAYS[row],
      pos: new THREE.Vector3(-width / 2 - 1.4, 0, cellZ(row)),
    });
  }

  return { cells, buildings, labels, width, depth, radius: Math.hypot(width, depth) / 2 };
}

// Brightens a thin line along every box edge, so stacked segments read as
// outlined blocks. Side faces are stretched by the instance's height, so the
// line width is corrected by that scale to stay constant.
function outlined(material) {
  const varyings = 'varying vec2 vEdgeUv;\nvarying vec2 vEdgeScale;\n';
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${varyings}`)
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vEdgeUv = uv;
        #ifdef USE_INSTANCING
          float edgeHeight = length( instanceMatrix[ 1 ].xyz );
        #else
          float edgeHeight = 1.0;
        #endif
        vEdgeScale = vec2( 1.0, abs( normal.y ) > 0.5 ? 1.0 : edgeHeight );`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${varyings}`)
      .replace(
        '#include <dithering_fragment>',
        `#include <dithering_fragment>
        vec2 edgeDist = min( vEdgeUv, 1.0 - vEdgeUv ) * vEdgeScale;
        float edgeMin = min( edgeDist.x, edgeDist.y );
        float edgeAA = fwidth( edgeMin );
        float edge = 1.0 - smoothstep( ${EDGE} - edgeAA, ${EDGE} + edgeAA, edgeMin );
        gl_FragColor.rgb = mix( gl_FragColor.rgb, gl_FragColor.rgb * 1.5 + 0.1, edge * 0.8 );`,
      );
  };
  return material;
}

async function main() {
  let data;
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}usage.json`);
    if (!res.ok) throw new Error(res.statusText);
    data = await res.json();
  } catch {
    data = {};
  }
  const days = data.days ?? [];
  if (!days.length) {
    $('empty').hidden = false;
    $('controls').hidden = $('legend').hidden = true;
    return;
  }

  const { cells, buildings, labels, radius } = layout(days);
  const maxHeight = Math.max(8, radius * 0.5);

  // --- scene ---
  const canvas = $('city');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new THREE.Scene();
  const bg = new THREE.Color('#16181a');
  scene.background = bg;
  scene.fog = new THREE.Fog(bg, radius * 2.5, radius * 7);

  const camera = new THREE.PerspectiveCamera(45, 1, 1, radius * 30);
  camera.position.set(radius * 0.45, radius * 0.8, radius * 1.35);

  const controls = new OrbitControls(camera, canvas);
  controls.target.set(0, maxHeight * 0.2, 0);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI / 2 - 0.03;
  controls.minDistance = 4;
  controls.maxDistance = radius * 5;
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.3;
  let dragging = false;
  controls.addEventListener('start', () => {
    dragging = true;
    controls.autoRotate = false;
  });
  controls.addEventListener('end', () => (dragging = false));

  scene.add(new THREE.HemisphereLight('#ffffff', '#1c1e20', 1.5));
  const sun = new THREE.DirectionalLight('#ffffff', 2.0);
  sun.position.set(-0.6, 1, 0.4);
  scene.add(sun);

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(radius * 30, radius * 30),
    new THREE.MeshLambertMaterial({ color: '#1b1d1f' }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.08;
  scene.add(ground);

  const grid = new THREE.GridHelper(
    Math.ceil((radius * 8) / PITCH) * PITCH,
    Math.ceil((radius * 8) / PITCH),
    '#2c2f32',
    '#232628',
  );
  grid.position.y = -0.07;
  scene.add(grid);

  const dummy = new THREE.Object3D();

  // A flat tile for every calendar day, so idle days read as empty lots.
  const tiles = new THREE.InstancedMesh(
    new THREE.BoxGeometry(TILE, 0.06, TILE).translate(0, -0.03, 0),
    new THREE.MeshLambertMaterial({ color: '#2a2d30' }),
    cells.length,
  );
  cells.forEach((c, i) => {
    dummy.position.set(c.x, 0, c.z);
    dummy.updateMatrix();
    tiles.setMatrixAt(i, dummy.matrix);
  });
  scene.add(tiles);

  // One instance per (day, token type); a day's tower is a stack of segments.
  const mesh = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0),
    outlined(new THREE.MeshLambertMaterial()),
    buildings.length * SEGS,
  );
  mesh.frustumCulled = false;
  scene.add(mesh);

  const current = new Float32Array(buildings.length * SEGS);
  const target = new Float32Array(buildings.length * SEGS);
  const baseColors = new Array(buildings.length * SEGS);
  const white = new THREE.Color('#ffffff');
  const tmpColor = new THREE.Color();
  let animating = true;
  let hovered = -1;

  function updateTargets() {
    const included = TYPES.map((t) =>
      state.metric === 'activity'
        ? !!t.activity
        : !t.activity && (state.metric === 'total' || state.metric === t.key),
    );
    const f = state.scale === 'sqrt' ? Math.sqrt : (v) => v;
    const value = (d) => TYPES.reduce((n, t, k) => n + (included[k] ? amount(d, t) : 0), 0);
    const max = buildings.reduce((m, b) => Math.max(m, value(b.day)), 0) || 1;
    buildings.forEach((b, i) => {
      const total = value(b.day);
      const height = total ? Math.max(0.08, (f(total) / f(max)) * maxHeight) : 0;
      TYPES.forEach((t, k) => {
        const share = included[k] && total ? (height * amount(b.day, t)) / total : 0;
        // Slices thinner than this z-fight with the segment underneath.
        target[i * SEGS + k] = share ? Math.max(share, MIN_SEGMENT) : 0;
      });
      // An active day with no data for this metric still gets a marker.
      if (!total) target[i * SEGS + STUB] = 0.12;
    });
    animating = true;
  }

  function paint(i) {
    for (let k = 0; k < SEGS; k++) {
      const id = i * SEGS + k;
      tmpColor.copy(baseColors[id]);
      if (i === hovered) tmpColor.lerp(white, 0.4);
      mesh.setColorAt(id, tmpColor);
    }
    mesh.instanceColor.needsUpdate = true;
  }

  function updateColors() {
    buildings.forEach((b, i) => {
      const modelColor = family(b.day.model).color;
      TYPES.forEach((t, k) => {
        baseColors[i * SEGS + k] = new THREE.Color(state.color === 'mix' ? t.color : modelColor);
      });
      paint(i);
    });

    updateLegend();
  }

  function updateLegend() {
    let items;
    if (state.color === 'model') {
      items = FAMILIES.filter((f) => buildings.some((b) => family(b.day.model) === f));
    } else if (state.metric === 'activity') {
      items = [TYPES[STUB]];
    } else {
      items = [...TOKEN_TYPES].reverse();
      items.push({ label: 'Active, no token data', color: TYPES[STUB].color });
    }
    $('legend').innerHTML = items
      .map((it) => `<div><i class="swatch" style="background:${it.color}"></i>${it.label}</div>`)
      .join('');
  }

  function stepHeights() {
    let moving = false;
    buildings.forEach((b, i) => {
      let y = 0;
      for (let k = 0; k < SEGS; k++) {
        const id = i * SEGS + k;
        const diff = target[id] - current[id];
        if (Math.abs(diff) > 1e-3) {
          current[id] += diff * 0.12;
          moving = true;
        } else {
          current[id] = target[id];
        }
        dummy.position.set(b.x, y, b.z);
        // Collapse empty segments entirely so their faces can't flicker on the roof below.
        if (current[id] > 1e-3) dummy.scale.set(1, current[id], 1);
        else dummy.scale.setScalar(0);
        dummy.updateMatrix();
        mesh.setMatrixAt(id, dummy.matrix);
        y += current[id];
      }
    });
    mesh.instanceMatrix.needsUpdate = true;
    // Raycasting uses the cached bounds, which go stale as towers grow.
    mesh.computeBoundingSphere();
    animating = moving;
  }

  // --- month and weekday labels ---
  for (const label of labels) {
    label.el = document.createElement('div');
    label.el.className = 'label';
    label.el.innerHTML = label.bold ? `<b>${esc(label.text)}</b>` : esc(label.text);
    $('labels').append(label.el);
  }
  const projected = new THREE.Vector3();

  function updateLabels() {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    for (const { el, pos } of labels) {
      projected.copy(pos).project(camera);
      if (projected.z > 1 || Math.abs(projected.x) > 1.1 || Math.abs(projected.y) > 1.1) {
        el.style.display = 'none';
        continue;
      }
      el.style.display = '';
      const x = (projected.x * 0.5 + 0.5) * w;
      const y = (-projected.y * 0.5 + 0.5) * h;
      el.style.transform = `translate(${x}px, ${y}px) translate(-50%, 0)`;
    }
  }

  // --- hover ---
  const raycaster = new THREE.Raycaster();
  const pointer = { ndc: new THREE.Vector2(), x: 0, y: 0, dirty: false, inside: false };
  const tooltip = $('tooltip');

  canvas.addEventListener('pointermove', (e) => {
    pointer.ndc.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    pointer.dirty = pointer.inside = true;
  });
  canvas.addEventListener('pointerleave', () => {
    pointer.inside = false;
    pointer.dirty = true;
  });

  function setHovered(next) {
    if (next === hovered) return;
    const prev = hovered;
    hovered = next;
    if (prev >= 0) paint(prev);
    if (next < 0) {
      tooltip.hidden = true;
      return;
    }
    paint(next);
    const d = buildings[next].day;
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const row = (label, value, color, cls = '') =>
      `<div class="row ${cls}"><span>` +
      (color ? `<i class="swatch" style="background:${color}"></i>` : '') +
      `${esc(label)}</span><span>${value}</span></div>`;
    const total = sumTokens(d.tokens);
    let body;
    if (!total) {
      body = `<div class="sub">Token counts weren't recorded for this day.</div>`;
    } else if (d.estimated) {
      body =
        row('Total (estimated)', `≈ ${fmt(total)}`, TYPES.find((t) => t.key === 'unsplit').color) +
        `<div class="sub projects">From the /stats cache; no per-type breakdown.</div>`;
    } else {
      body =
        [...TOKEN_TYPES]
          .reverse()
          .filter((t) => t.key !== 'unsplit')
          .map((t) => row(t.label, fmt(d.tokens[t.key]), t.color))
          .join('') +
        row('Total', fmt(total), null, 'total') +
        `<div class="sub projects">` +
        d.projects.map((p) => row(p.name.split('/').filter(Boolean).pop(), fmt(p.total))).join('') +
        `</div>`;
    }
    tooltip.innerHTML =
      `<h2>${esc(formatDay(d.date, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }))}</h2>` +
      `<div class="sub">${plural(d.sessions, 'session')} · ${plural(d.toolCalls, 'tool call')}` +
      (d.model ? `<br>${esc(d.model)}` : '') +
      `</div>` +
      body;
    tooltip.hidden = false;
  }

  function pick() {
    pointer.dirty = false;
    if (!pointer.inside || dragging) return setHovered(-1);
    raycaster.setFromCamera(pointer.ndc, camera);
    const hit = raycaster.intersectObject(mesh)[0];
    setHovered(hit ? Math.floor(hit.instanceId / SEGS) : -1);
    if (hovered >= 0) {
      const flip = pointer.x + 260 > innerWidth;
      const x = flip ? pointer.x - tooltip.offsetWidth - 14 : pointer.x + 14;
      const y = Math.min(pointer.y + 14, innerHeight - tooltip.offsetHeight - 8);
      tooltip.style.transform = `translate(${x}px, ${y}px)`;
    }
  }

  // --- controls ---
  $('controls').addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    const group = button.parentElement;
    for (const b of group.querySelectorAll('button')) b.classList.toggle('on', b === button);
    state[group.dataset.group] = button.dataset.value;
    if (group.dataset.group === 'color') updateColors();
    else updateTargets();
    updateLegend();
  });

  function resize() {
    renderer.setSize(innerWidth, innerHeight, false);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
  }
  addEventListener('resize', resize);

  const total = days.reduce((n, d) => n + sumTokens(d.tokens), 0);
  const busiest = days.reduce((m, d) => (sumTokens(d.tokens) > sumTokens(m.tokens) ? d : m));
  const medium = { dateStyle: 'medium' };
  $('stats').textContent =
    `${days.some((d) => d.estimated && sumTokens(d.tokens)) ? '≈ ' : ''}${fmt(total)} tokens · ${days.length} active days · ` +
    `${formatDay(days[0].date, medium)} – ${formatDay(days.at(-1).date, medium)} · ` +
    `busiest ${formatDay(busiest.date, { month: 'short', day: 'numeric' })} (${fmt(sumTokens(busiest.tokens))})`;

  resize();
  updateColors();
  updateTargets();

  renderer.setAnimationLoop(() => {
    controls.update();
    if (animating) stepHeights();
    if (pointer.dirty || (animating && pointer.inside)) pick();
    updateLabels();
    renderer.render(scene, camera);
  });
}

main();
