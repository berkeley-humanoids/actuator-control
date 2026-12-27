// Shared catalog code: data loading, derived metrics, formatting, illustration, compare list.

export const CATEGORIES = {
  QDD: {
    name: "Quasi-direct drive",
    short: "QDD",
    reduction: "6–10:1",
    tagline: "Light, fast, and backdrivable.",
    summary: "A large motor behind a small planetary stage. Backdrivable, fast, and transparent to contact forces.",
  },
  MidGear: {
    name: "Mid-ratio gear",
    short: "MidGear",
    reduction: "7–64:1",
    tagline: "More torque for every kilogram.",
    summary:
      "A smaller motor behind a multi-stage planetary. More torque per kilogram, less speed, more reflected inertia.",
  },
  Harmonic: {
    name: "High-ratio gear",
    short: "Harmonic",
    reduction: "50–161:1",
    tagline: "High torque and high stiffness.",
    summary: "Mostly strain-wave gearing. Very high torque and stiffness, low speed, and not easily backdriven.",
  },
};

export const CATEGORY_ORDER = ["QDD", "MidGear", "Harmonic"];

// Every numeric property the site can filter, sort, plot, or compare. `value` returns null when unknown.
export const METRICS = [
  { id: "peak_torque", label: "Peak torque", unit: "N·m", value: (a) => a.peak_torque_nm, better: "high" },
  { id: "no_load_speed", label: "No-load speed", unit: "rpm", value: (a) => a.no_load_speed_rpm, better: "high" },
  { id: "mass", label: "Mass", unit: "kg", value: (a) => a.mass_kg, better: "low" },
  { id: "peak_power", label: "Peak power", unit: "W", value: (a) => a.peak_power_w, better: "high" },
  { id: "gear_ratio", label: "Gear ratio", unit: ":1", value: (a) => a.gear_ratio, better: null },
  { id: "torque_density", label: "Torque density", unit: "N·m/kg", value: (a) => a.torque_density, better: "high" },
  { id: "power_density", label: "Power density", unit: "W/kg", value: (a) => a.power_density, better: "high" },
  { id: "outer_diameter", label: "Outer diameter", unit: "mm", value: (a) => a.outer_diameter_mm, better: null },
  { id: "length", label: "Length", unit: "mm", value: (a) => a.length_mm, better: null },
  { id: "volume", label: "Volume", unit: "cm³", value: (a) => a.volume_cm3, better: "low" },
  { id: "rotor_inertia", label: "Rotor inertia", unit: "kg·cm²", value: (a) => a.rotor_inertia_kgcm2, better: null },
  {
    id: "reflected_inertia", label: "Reflected inertia", unit: "kg·cm²", value: (a) => a.reflected_inertia_kgcm2,
    better: "low",
  },
];

// Measured on our bench, so most actuators have no value yet. The compare page shows these.
export const TEST_METRICS = [
  {
    id: "test_current_rise", label: "Current rise time, tuned gains", unit: "ms",
    value: (a) => a.test?.tuned.rise_ms ?? null, better: "low",
    // The oscilloscope samples too slowly to show the exact value.
    bound: () => "≤",
  },
  {
    id: "test_current_rise_factory", label: "Current rise time, factory default gains", unit: "ms",
    value: (a) => a.test?.factory.rise_ms ?? null, better: "low",
  },
  {
    id: "test_natural_frequency", label: "Highest quiet natural frequency", unit: "Hz",
    value: (a) => a.test?.quiet_natural_frequency_hz ?? null, better: "high",
    // A motor that never rang may stay quiet at higher values.
    bound: (a) => (a.test?.ringing_natural_frequency_hz === null ? "≥" : ""),
  },
  {
    id: "test_armature", label: "Armature", unit: "kg·cm²",
    value: (a) => (a.test ? a.test.model.detailed.armature_kgm2 * 1e4 : null), better: "low",
  },
  {
    id: "test_friction", label: "Friction loss", unit: "N·m",
    value: (a) => a.test?.model.detailed.friction_nm ?? null, better: "low",
  },
  {
    id: "test_prediction_error", label: "Model error on an unseen load", unit: "mrad",
    value: (a) => a.test?.held_out_error_mrad.detailed ?? null, better: "low",
  },
];

// Only for the figure of the volume trend, which depends on both torque and gear ratio.
const FITTED_VOLUME = {
  id: "fitted_volume", label: "Volume from the trend", unit: "cm³", value: (a) => a.fitted_volume_cm3, better: null,
};

export const METRIC = Object.fromEntries([...METRICS, ...TEST_METRICS, FITTED_VOLUME].map((metric) => [metric.id, metric]));

const RPM_TO_RAD_S = (2 * Math.PI) / 60;

async function fetch_json(path) {
  const response = await fetch(new URL(path, import.meta.url));
  if (!response.ok) throw new Error(`Could not load ${path} (HTTP ${response.status})`);
  return response.json();
}

/** Catalog rows with derived metrics, joined with their photo and CAD links and with their in-house test results. */
export async function load_catalog() {
  const [catalog, media, tests] = await Promise.all(
    ["actuators", "media", "tests"].map((name) => fetch_json(`../data/${name}.json`)),
  );
  for (const actuator of catalog.actuators) {
    add_derived(actuator);
    actuator.media = media.actuators[actuator.id] ?? {};
    actuator.test = tests[actuator.id] ?? null;
    actuator.fitted_volume_cm3 = actuator.gear_ratio
      ? trend_volume_cm3(catalog.trends, actuator.peak_torque_nm, actuator.gear_ratio)
      : null;
  }
  catalog.by_id = new Map(catalog.actuators.map((actuator) => [actuator.id, actuator]));
  return catalog;
}

function add_derived(a) {
  a.no_load_speed_rad_s = a.no_load_speed_rpm * RPM_TO_RAD_S;
  a.torque_density = a.peak_torque_nm / a.mass_kg;
  a.power_density = a.peak_power_w / a.mass_kg;
  a.volume_cm3 = (Math.PI * (a.outer_diameter_mm / 2) ** 2 * a.length_mm) / 1000;
  a.aspect_ratio = a.length_mm / a.outer_diameter_mm;
  a.effective_density = a.mass_kg / (a.volume_cm3 * 1e-6);
  a.rotor_inertia_kgcm2 = a.rotor_inertia_kgm2 == null ? null : a.rotor_inertia_kgm2 * 1e4;
  a.reflected_inertia_kgcm2 =
    a.rotor_inertia_kgcm2 != null && a.gear_ratio ? a.gear_ratio ** 2 * a.rotor_inertia_kgcm2 : null;
}

// ── Fitted trends (Draft, Table I) ────────────────────────────────────────────

export function trend_mass_kg(trends, torque_nm) {
  return trends.mass.coef * torque_nm ** trends.mass.torque_exp;
}

export function trend_speed_rad_s(trends, gear_ratio) {
  return trends.speed.coef * gear_ratio ** trends.speed.gear_exp;
}

export function trend_gear_ratio(trends, speed_rad_s) {
  return (speed_rad_s / trends.speed.coef) ** (1 / trends.speed.gear_exp);
}

export function trend_volume_cm3(trends, torque_nm, gear_ratio) {
  const { coef_m3, torque_exp, gear_exp } = trends.volume;
  return coef_m3 * torque_nm ** torque_exp * gear_ratio ** gear_exp * 1e6;
}

export function trend_rotor_inertia_kgcm2(trends, outer_diameter_mm) {
  return trends.rotor_inertia.k_areal_kgm2 * (outer_diameter_mm / 2000) ** 4 * 1e4;
}

/** Envelope and rotor inertia the trends predict for a (torque, gear ratio) pair; lengths in mm. */
export function trend_envelope(trends, torque_nm, gear_ratio) {
  const volume_cm3 = trend_volume_cm3(trends, torque_nm, gear_ratio);
  const aspect = trends.aspect.coef * torque_nm ** trends.aspect.torque_exp * gear_ratio ** trends.aspect.gear_exp;
  // V = pi r^2 L and L = 2 r q, so r = (V / (2 pi q))^(1/3).
  const radius_mm = 10 * (volume_cm3 / (2 * Math.PI * aspect)) ** (1 / 3);
  const rotor_inertia_kgcm2 = trend_rotor_inertia_kgcm2(trends, 2 * radius_mm);
  return {
    volume_cm3,
    outer_diameter_mm: 2 * radius_mm,
    length_mm: 2 * radius_mm * aspect,
    rotor_inertia_kgcm2,
    reflected_inertia_kgcm2: gear_ratio ** 2 * rotor_inertia_kgcm2,
  };
}

// ── Formatting ────────────────────────────────────────────────────────────────

export function format_number(value) {
  if (value == null || Number.isNaN(value)) return "—";
  const magnitude = Math.abs(value);
  let digits = 0;
  if (magnitude < 1) digits = 3;
  else if (magnitude < 10) digits = 2;
  else if (magnitude < 100) digits = 1;
  if (magnitude > 0 && magnitude < 0.001) return value.toExponential(1);
  return value.toLocaleString("en-US", { maximumFractionDigits: digits });
}

/** Value with its unit, e.g. "12 N·m", or "6:1" for gear ratios. */
export function format_metric(metric, actuator) {
  const value = metric.value(actuator);
  if (value == null) return "—";
  if (metric.unit === ":1") return `${format_number(value)}:1`;
  return `${format_number(value)} ${metric.unit}`;
}

export function format_size(a) {
  return `Ø${format_number(a.outer_diameter_mm)} × ${format_number(a.length_mm)} mm`;
}

export function describe(a) {
  const gear = a.gear_ratio ? `, ${format_number(a.gear_ratio)}:1` : "";
  return `${CATEGORIES[a.category].name}${gear}`;
}

export function escape_html(text) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(text).replace(/[&<>"']/g, (c) => entities[c]);
}

export function actuator_url(a) {
  return `actuator.html?id=${encodeURIComponent(a.id)}`;
}

/** Fraction of `values` below `value`, in [0, 1]. */
export function percentile(values, value) {
  return values.filter((v) => v < value).length / values.length;
}

export function median(values) {
  const sorted = [...values].sort((x, y) => x - y);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The member nearest the median peak torque, from those with a rendered thumbnail when any has one. */
export function typical_actuator(members) {
  const middle = median(members.map((a) => a.peak_torque_nm));
  const rendered = members.filter((a) => a.media.thumbnail);
  const distance = (a) => Math.abs(Math.log(a.peak_torque_nm / middle));
  return (rendered.length ? rendered : members).reduce((best, a) => (distance(a) < distance(best) ? a : best));
}

// ── Actuator types ────────────────────────────────────────────────────────────

// Tiles of the type selection. `query` opens the catalog with the same selection.
export const TILES = [
  { id: "all", label: "All actuators", filter: () => true, query: "" },
  ...CATEGORY_ORDER.map((category) => ({
    id: category, label: CATEGORIES[category].name, filter: (a) => a.category === category,
    query: `?category=${category}`,
  })),
  { id: "driver", label: "actuator-control", filter: (a) => a.driver, query: "?driver=1" },
  { id: "new", label: "New in the catalog", filter: (a) => !a.fitted, query: "?status=new" },
];

export function tiles_html(actuators) {
  return TILES.map((tile) => {
    const members = actuators.filter(tile.filter);
    return `<li><button class="category-tile" type="button" data-tile="${tile.id}">
      <span class="tile-media">${thumbnail_html(typical_actuator(members), { scale_cue: false })}</span>
      ${escape_html(tile.label)}<span class="tile-count">${members.length} items</span>
    </button></li>`;
  }).join("");
}

// ── Illustration ──────────────────────────────────────────────────────────────

let svg_count = 0;

// Largest drawn extent in the catalog (mm), used to keep a mild size cue between cards.
const REFERENCE_EXTENT_MM = 200;
const TILT = 0.34;
// A rendered thumbnail fills 94% of its frame; this brings it to the 75% a drawing fills.
const RENDER_FIT = 0.8;

/** Factor in [0.55, 1] that shrinks small actuators a little, so size reads across a grid. */
function size_cue(a) {
  const extent = Math.max(a.outer_diameter_mm, a.length_mm + a.outer_diameter_mm * TILT);
  return Math.min(1, Math.max(0.55, (extent / REFERENCE_EXTENT_MM) ** 0.35));
}

/**
 * Line drawing of an actuator, to its published diameter-to-length ratio, in the style of the STEP renders.
 *
 * Args:
 *   a: actuator record.
 *   options.scale_cue: shrink small actuators a little so size reads across a grid.
 *   options.dimensions: draw diameter and length callouts.
 */
export function actuator_svg(a, { scale_cue = true, dimensions = false } = {}) {
  const id = `act${++svg_count}`;
  const diameter = a.outer_diameter_mm;
  const length = a.length_mm;
  const room = dimensions ? 128 : 150;
  let scale = Math.min(room / diameter, room / (length + diameter * TILT));
  if (scale_cue) scale *= size_cue(a);

  const rx = (diameter * scale) / 2;
  const ry = rx * TILT;
  const body = length * scale;
  const cx = dimensions ? 92 : 100;
  const top = 100 - (body + 2 * ry) / 2 + ry;
  const bottom = top + body;
  const flange = rx * 0.62;
  const lip = Math.max(1.2, rx * 0.07);
  const face = top - lip;

  const f = (value) => value.toFixed(2);
  const ellipse = (r, y, shade) =>
    `<ellipse class="${shade}" cx="${f(cx)}" cy="${f(y)}" rx="${f(r)}" ry="${f(r * TILT)}"/>`;
  const front_arc = (y, r = rx) => `M${f(cx - r)},${f(y)} A${f(r)},${f(r * TILT)} 0 0 0 ${f(cx + r)},${f(y)}`;
  const side = (r, y0, y1) => `M${f(cx - r)},${f(y0)} L${f(cx - r)},${f(y1)} A${f(r)},${f(r * TILT)} 0 0 0 ` +
    `${f(cx + r)},${f(y1)} L${f(cx + r)},${f(y0)} Z`;

  const holes = [];
  for (let i = 0; i < 8; i++) {
    const angle = (i / 8) * 2 * Math.PI + Math.PI / 8;
    const r = Math.max(0.8, flange * 0.07);
    holes.push(`<ellipse class="dark" cx="${f(cx + 0.74 * flange * Math.cos(angle))}"` +
      ` cy="${f(face + 0.74 * flange * TILT * Math.sin(angle))}" rx="${f(r)}" ry="${f(r * TILT * 1.3)}"/>`);
  }
  const seam = a.category === "QDD" ? null : top + body * (a.category === "Harmonic" ? 0.42 : 0.5);
  const joint = top + Math.min(body * 0.16, 7);

  let callouts = "";
  if (dimensions) {
    const y = top - ry - 12;
    const x = cx + rx + 14;
    callouts = `
      <g class="dims" stroke="currentColor" stroke-width="0.6" opacity="0.55">
        <path d="M${cx - rx},${y - 4}v8M${cx + rx},${y - 4}v8M${cx - rx},${y}H${cx + rx}"/>
        <path d="M${x - 4},${top}h8M${x - 4},${bottom}h8M${x},${top}V${bottom}"/>
      </g>
      <g fill="currentColor" font-size="7.5" font-weight="600" letter-spacing="0">
        <text x="${cx}" y="${y - 6}" text-anchor="middle">Ø${format_number(diameter)} mm</text>
        <text x="${x + 6}" y="${(top + bottom) / 2 + 2.5}">${format_number(length)} mm</text>
      </g>`;
  }

  // Flat tones and ink lines come from --art-* in style.css, so dark mode matches the inverted renders.
  const label = `${escape_html(a.name)}, ${escape_html(format_size(a))}`;
  return `<svg class="art" viewBox="0 0 200 200" role="img" aria-label="${label}" style="color: var(--text-2)">
    <defs>
      <linearGradient id="${id}-side" x1="0" x2="1">
        <stop offset="0.56" style="stop-color: var(--art-light)"/>
        <stop offset="0.56" style="stop-color: var(--art-mid)"/>
      </linearGradient>
    </defs>
    <path d="${side(rx, top, bottom)}" fill="url(#${id}-side)" class="fill"/>
    <path class="line" d="${front_arc(joint)}${seam == null ? "" : front_arc(seam)}"/>
    ${ellipse(rx, top, "face")}
    ${ellipse(rx * 0.93, top, "line")}
    <path d="${side(flange, face, top)}" fill="url(#${id}-side)" class="fill"/>
    ${ellipse(flange, face, "face")}
    ${holes.join("")}
    ${ellipse(flange * 0.3, face, "dark")}
    <path class="edge" d="${side(rx, top, bottom).slice(0, -1)}A${f(rx)},${f(ry)} 0 0 0 ${f(cx - rx)},${f(top)} Z"/>
    ${callouts}
  </svg>`;
}

/**
 * Thumbnail of an actuator: the line-art render of its STEP model when there is one, else the drawing.
 *
 * Args:
 *   a: actuator record.
 *   options.scale_cue: shrink small actuators a little so size reads across a grid.
 */
export function thumbnail_html(a, { scale_cue = true } = {}) {
  if (!a.media.thumbnail) return actuator_svg(a, { scale_cue });
  const fit = RENDER_FIT * (scale_cue ? size_cue(a) : 1);
  return `<img class="art" src="${escape_html(a.media.thumbnail)}" alt="${escape_html(a.name)}" loading="lazy"
    decoding="async" style="--fit: ${fit.toFixed(3)}">`;
}

const CAD_ACCESS = {
  direct: "Direct download from the vendor",
  login: "The vendor asks you to sign in",
  form: "The vendor asks you to fill in a form",
  configurator: "Through the vendor's product configurator",
  request: "On request from the vendor",
  third_party: "From a third-party collection, not from the vendor",
};

export function has_cad(a) {
  return Boolean(a.media.step_url || a.media.step_page_url);
}

/** Link to the STEP model, as { href, label, detail }, or null when none is known. */
export function cad_link(a) {
  const { step_url, step_page_url, step_access, step_match } = a.media;
  if (!step_url && !step_page_url) return null;
  const access = CAD_ACCESS[step_access];
  const detail = [access, step_match === "family" ? "Model of a sibling part" : null].filter(Boolean).join(". ");
  return { href: step_url ?? step_page_url, label: step_url ? "Download STEP" : "Get STEP model", detail };
}

// ── Compare list (persisted in localStorage) ──────────────────────────────────

export const COMPARE_LIMIT = 4;
const COMPARE_KEY = "actuator-compare";

export function compare_ids() {
  try {
    return JSON.parse(localStorage.getItem(COMPARE_KEY)) || [];
  } catch {
    return [];
  }
}

export function set_compare_ids(ids) {
  localStorage.setItem(COMPARE_KEY, JSON.stringify(ids.slice(-COMPARE_LIMIT)));
  window.dispatchEvent(new Event("compare-change"));
}

/** Add or remove an actuator; the oldest entry drops out past the limit. */
export function toggle_compare(id) {
  const ids = compare_ids();
  set_compare_ids(ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id]);
}

/** Keep the count next to the Compare link in the global nav in step with the compare list. */
export function mount_compare_badge() {
  const badge = document.querySelector("[data-compare-count]");
  const render = () => {
    const count = compare_ids().length;
    badge.textContent = count;
    badge.hidden = count === 0;
  };
  window.addEventListener("compare-change", render);
  window.addEventListener("storage", render);
  render();
}

/** Floating tray listing the actuators picked for comparison, with a link to the compare page. */
export function mount_compare_tray(catalog) {
  const tray = document.createElement("div");
  tray.className = "compare-tray";
  tray.setAttribute("role", "region");
  tray.setAttribute("aria-label", "Compare list");
  document.body.append(tray);

  const render = () => {
    const ids = compare_ids().filter((id) => catalog.by_id.has(id));
    tray.hidden = ids.length === 0;
    tray.innerHTML = `
      <ul class="tray-items">${ids.map((id) => catalog.by_id.get(id)).map((a) =>
        `<li title="${escape_html(a.name)}">${thumbnail_html(a, { scale_cue: false })}</li>`).join("")}</ul>
      <span class="tray-label">${ids.length} of ${COMPARE_LIMIT} selected</span>
      <button class="button button-quiet" type="button" data-clear>Clear</button>
      <a class="button" href="compare.html?ids=${ids.map(encodeURIComponent).join(",")}">Compare</a>`;
    tray.querySelector("[data-clear]").addEventListener("click", () => set_compare_ids([]));
  };
  window.addEventListener("compare-change", render);
  window.addEventListener("storage", render);
  render();
}

// ── Product card ──────────────────────────────────────────────────────────────

export function card_html(a) {
  const badges = [
    a.test ? `<span class="badge badge-tested">Tested in-house</span>` : "",
    a.driver ? `<span class="badge badge-driver">actuator-control</span>` : "",
    a.fitted ? "" : `<span class="badge badge-new">New</span>`,
  ].join("");
  const checked = compare_ids().includes(a.id) ? "checked" : "";
  return `<li class="card cat-${a.category}">
    <a class="card-link" href="${actuator_url(a)}">
      <div class="card-media">
        ${thumbnail_html(a)}
        <div class="card-badges">${badges}</div>
        <span class="card-cat"><span class="cat-dot"></span>${CATEGORIES[a.category].short}</span>
      </div>
      <div class="card-body">
        <span class="card-vendor">${escape_html(a.vendor)}</span>
        <h3 class="card-title">${escape_html(a.name)}</h3>
        <p class="card-desc">${escape_html(describe(a))} · ${escape_html(format_size(a))}</p>
        <p class="card-figure"><span class="value">${format_number(a.peak_torque_nm)}</span>
          <span class="unit">N·m</span><span class="label">peak</span></p>
        <ul class="card-specs">
          <li><strong>${format_number(a.no_load_speed_rpm)}</strong> rpm</li>
          <li><strong>${format_number(a.mass_kg)}</strong> kg</li>
          <li><strong>${format_number(a.torque_density)}</strong> N·m/kg</li>
        </ul>
      </div>
    </a>
    <label class="compare-toggle"><input type="checkbox" data-compare="${escape_html(a.id)}" ${checked}> Compare</label>
  </li>`;
}

/** Wire every compare checkbox under `root` to the compare list. */
export function bind_compare_checkboxes(root) {
  root.addEventListener("change", (event) => {
    const id = event.target.dataset?.compare;
    if (id) toggle_compare(id);
  });
  window.addEventListener("compare-change", () => {
    const ids = compare_ids();
    for (const box of root.querySelectorAll("[data-compare]")) box.checked = ids.includes(box.dataset.compare);
  });
}

export function show_load_error(error) {
  const main = document.querySelector("main");
  main.innerHTML = `<div class="container empty-state"><h2>The catalog did not load.</h2>
    <p>${escape_html(error.message)}. Serve the <code>docs/</code> folder over HTTP, for example with
    <code>python3 -m http.server -d docs</code>.</p></div>`;
}
