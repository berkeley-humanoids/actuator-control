// Browse page: category strip, filter bar, and grid / table / chart views of the catalog.

import {
  CATEGORIES, CATEGORY_ORDER, METRIC, METRICS, actuator_url, bind_compare_checkboxes, card_html, compare_ids,
  escape_html, format_number, has_cad, load_catalog, mount_compare_badge, mount_compare_tray, show_load_error,
  thumbnail_html, typical_actuator,
} from "./catalog.js";
import { bind_help_placement, help_html } from "./panel.js";
import { legend_html, render_scatter, trend_for } from "./scatter.js";

const PAGE_SIZE = 24;
const PILL_RANGES = ["peak_torque", "no_load_speed", "mass", "gear_ratio"];
const DRAWER_RANGES = [
  "peak_torque", "no_load_speed", "mass", "gear_ratio", "peak_power", "torque_density", "power_density",
  "outer_diameter", "length", "reflected_inertia",
];
const TABLE_COLUMNS = [
  "peak_torque", "no_load_speed", "mass", "peak_power", "gear_ratio", "torque_density", "outer_diameter", "length",
  "reflected_inertia",
];
const SORTS = [
  { id: "peak_torque-asc", label: "Peak torque: low to high" },
  { id: "peak_torque-desc", label: "Peak torque: high to low" },
  { id: "torque_density-desc", label: "Torque density: high to low" },
  { id: "power_density-desc", label: "Power density: high to low" },
  { id: "no_load_speed-desc", label: "No-load speed: high to low" },
  { id: "mass-asc", label: "Mass: low to high" },
  { id: "name-asc", label: "Name: A to Z" },
];
const DEFAULT_SORT = SORTS[0].id;
const REPO_URL = "https://github.com/berkeley-humanoids/actuator-control";

const state = {
  q: "",
  category: null,
  vendors: new Set(),
  ranges: {},
  driver: false,
  cad: false,
  status: null,
  sort: DEFAULT_SORT,
  view: "grid",
  shown: PAGE_SIZE,
  x: "peak_torque",
  y: "mass",
};

let catalog;
let rendered_view = null;
const $ = (selector) => document.querySelector(selector);

// ── URL state ─────────────────────────────────────────────────────────────────

function valid_sort(sort) {
  const match = /^(.+)-(asc|desc)$/.exec(sort ?? "");
  return Boolean(match && (match[1] === "name" || METRIC[match[1]]));
}

function read_url() {
  const params = new URLSearchParams(location.search);
  state.q = params.get("q") ?? "";
  state.category = CATEGORIES[params.get("category")] ? params.get("category") : null;
  state.vendors = new Set((params.get("vendor") ?? "").split(",").filter(Boolean));
  state.driver = params.get("driver") === "1";
  state.cad = params.get("cad") === "1";
  state.status = ["fitted", "new"].includes(params.get("status")) ? params.get("status") : null;
  state.sort = valid_sort(params.get("sort")) ? params.get("sort") : DEFAULT_SORT;
  state.view = ["grid", "table", "chart"].includes(params.get("view")) ? params.get("view") : "grid";
  state.x = METRIC[params.get("x")] ? params.get("x") : "peak_torque";
  state.y = METRIC[params.get("y")] ? params.get("y") : "mass";
  state.ranges = {};
  for (const metric of METRICS) {
    const min = parseFloat(params.get(`${metric.id}_min`));
    const max = parseFloat(params.get(`${metric.id}_max`));
    if (Number.isFinite(min) || Number.isFinite(max)) {
      state.ranges[metric.id] = { min: Number.isFinite(min) ? min : null, max: Number.isFinite(max) ? max : null };
    }
  }
}

function write_url() {
  const params = new URLSearchParams();
  if (state.q) params.set("q", state.q);
  if (state.category) params.set("category", state.category);
  if (state.vendors.size) params.set("vendor", [...state.vendors].join(","));
  if (state.driver) params.set("driver", "1");
  if (state.cad) params.set("cad", "1");
  if (state.status) params.set("status", state.status);
  for (const [id, range] of Object.entries(state.ranges)) {
    if (range.min != null) params.set(`${id}_min`, range.min);
    if (range.max != null) params.set(`${id}_max`, range.max);
  }
  if (state.sort !== DEFAULT_SORT) params.set("sort", state.sort);
  if (state.view !== "grid") params.set("view", state.view);
  if (state.view === "chart") {
    params.set("x", state.x);
    params.set("y", state.y);
  }
  const query = params.toString();
  history.replaceState(null, "", query ? `?${query}` : location.pathname);
}

// ── Filtering and sorting ─────────────────────────────────────────────────────

function matches(a) {
  if (state.q) {
    const haystack = [a.name, a.vendor, a.category, CATEGORIES[a.category].name, a.driver ?? ""]
      .join(" ")
      .toLowerCase();
    const terms = state.q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.every((term) => haystack.includes(term))) return false;
  }
  if (state.category && a.category !== state.category) return false;
  if (state.vendors.size && !state.vendors.has(a.vendor)) return false;
  if (state.driver && !a.driver) return false;
  if (state.cad && !has_cad(a)) return false;
  if (state.status === "fitted" && !a.fitted) return false;
  if (state.status === "new" && a.fitted) return false;
  for (const [id, { min, max }] of Object.entries(state.ranges)) {
    const value = METRIC[id].value(a);
    if (value == null) return false;
    if (min != null && value < min) return false;
    if (max != null && value > max) return false;
  }
  return true;
}

function sorted(list) {
  const [, key, direction] = /^(.+)-(asc|desc)$/.exec(state.sort);
  const sign = direction === "desc" ? -1 : 1;
  if (key === "name") return [...list].sort((a, b) => sign * a.name.localeCompare(b.name, "en", { numeric: true }));
  const value = METRIC[key].value;
  return [...list].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    if (va == null || vb == null) return (va == null) - (vb == null);
    return sign * (va - vb);
  });
}

function format_bound(id, value) {
  return METRIC[id].unit === ":1" ? `${format_number(value)}:1` : `${format_number(value)} ${METRIC[id].unit}`;
}

function range_label(id, { min, max }) {
  const label = METRIC[id].label;
  if (min != null && max != null) return `${label} ${format_number(min)}–${format_bound(id, max)}`;
  return min != null ? `${label} ≥ ${format_bound(id, min)}` : `${label} ≤ ${format_bound(id, max)}`;
}

// ── Category strip ────────────────────────────────────────────────────────────

function tiles() {
  return [
    {
      id: "all", label: "All actuators", filter: () => true,
      active: () => !state.category && !state.driver && !state.status,
      apply: () => Object.assign(state, { category: null, driver: false, status: null }),
    },
    ...CATEGORY_ORDER.map((category) => ({
      id: category, label: CATEGORIES[category].name, filter: (a) => a.category === category,
      active: () => state.category === category,
      apply: () => { state.category = state.category === category ? null : category; },
    })),
    {
      id: "driver", label: "actuator-control", filter: (a) => a.driver,
      active: () => state.driver, apply: () => { state.driver = !state.driver; },
    },
    {
      id: "new", label: "New in the catalog", filter: (a) => !a.fitted,
      active: () => state.status === "new", apply: () => { state.status = state.status === "new" ? null : "new"; },
    },
  ];
}

function build_strip() {
  const strip = $("#category-strip");
  const list = tiles();
  strip.innerHTML = list
    .map((tile) => {
      const members = catalog.actuators.filter(tile.filter);
      return `<li><button class="category-tile" type="button" data-tile="${tile.id}">
        <span class="tile-media">${thumbnail_html(typical_actuator(members), { scale_cue: false })}</span>
        ${escape_html(tile.label)}<span class="tile-count">${members.length} items</span>
      </button></li>`;
    })
    .join("");
  strip.addEventListener("click", (event) => {
    const button = event.target.closest("[data-tile]");
    if (!button) return;
    list.find((tile) => tile.id === button.dataset.tile).apply();
    state.shown = PAGE_SIZE;
    render();
  });
}

// ── Filter sections (shared by the pill popovers and the drawer) ──────────────

function option(type, filter, value, label, checked, count = null) {
  const count_html = count == null ? "" : `<span class="option-count">${count}</span>`;
  return `<li><label class="option">
    <input type="${type}" name="${filter}" data-filter="${filter}" value="${escape_html(value)}"
      ${checked ? "checked" : ""}>
    ${escape_html(label)}${count_html}</label></li>`;
}

function section_html(section) {
  if (section === "sort") {
    return `<div class="filter-section"><h3>Sort</h3><ul class="option-list">
      ${SORTS.map((sort) => option("radio", "sort", sort.id, sort.label, state.sort === sort.id)).join("")}</ul></div>`;
  }
  if (section === "category") {
    const counts = (category) => catalog.actuators.filter((a) => a.category === category).length;
    const label = (category) => `${CATEGORIES[category].name} (${CATEGORIES[category].reduction})`;
    return `<div class="filter-section"><h3>Category</h3><ul class="option-list">
      ${option("radio", "category", "", "All categories", !state.category, catalog.actuators.length)}
      ${CATEGORY_ORDER.map((c) => option("radio", "category", c, label(c), state.category === c, counts(c))).join("")}
      </ul></div>`;
  }
  if (section === "vendor") {
    const vendors = [...new Set(catalog.actuators.map((a) => a.vendor))].sort((a, b) => a.localeCompare(b));
    const count = (vendor) => catalog.actuators.filter((a) => a.vendor === vendor).length;
    return `<div class="filter-section"><h3>Vendor</h3><ul class="option-list">
      ${vendors.map((v) => option("checkbox", "vendor", v, v, state.vendors.has(v), count(v))).join("")}</ul></div>`;
  }
  if (section === "status") {
    const count = (filter) => catalog.actuators.filter(filter).length;
    return `<div class="filter-section"><h3>Software and data</h3><ul class="option-list">
      ${option("checkbox", "driver", "1", "Works with actuator-control", state.driver, count((a) => a.driver))}
      ${option("checkbox", "cad", "1", "Has a 3D model (STEP)", state.cad, count(has_cad))}
      </ul><ul class="option-list" style="margin-top: 8px">
      ${option("radio", "status", "", "Any catalog status", !state.status)}
      ${option("radio", "status", "fitted", "In the paper's fitted trends", state.status === "fitted",
        count((a) => a.fitted))}
      ${option("radio", "status", "new", "New, added after the paper", state.status === "new", count((a) => !a.fitted))}
      </ul></div>`;
  }
  const metric = METRIC[section];
  const values = catalog.actuators.map(metric.value).filter((v) => v != null);
  const range = state.ranges[section] ?? {};
  const unit = metric.unit === ":1" ? "ratio, N:1" : metric.unit;
  return `<div class="filter-section"><h3>${escape_html(metric.label)}</h3>
    <div class="range-inputs">
      <label>Minimum (${escape_html(unit)})
        <input type="number" inputmode="decimal" step="any" min="0" data-range="${section}" data-bound="min"
        value="${range.min ?? ""}" placeholder="${format_number(Math.min(...values))}"></label>
      <span class="dash">–</span>
      <label>Maximum (${escape_html(unit)})
        <input type="number" inputmode="decimal" step="any" min="0" data-range="${section}" data-bound="max"
        value="${range.max ?? ""}" placeholder="${format_number(Math.max(...values))}"></label>
    </div>
    <p class="range-hint">${values.length} of ${catalog.actuators.length} actuators publish this value.</p></div>`;
}

function on_filter_input(event) {
  const input = event.target;
  const { filter, range: range_id, bound } = input.dataset;
  if (filter === "sort") state.sort = input.value;
  else if (filter === "category") state.category = input.value || null;
  else if (filter === "vendor") input.checked ? state.vendors.add(input.value) : state.vendors.delete(input.value);
  else if (filter === "driver") state.driver = input.checked;
  else if (filter === "cad") state.cad = input.checked;
  else if (filter === "status") state.status = input.value || null;
  else if (range_id) {
    const range = { min: null, max: null, ...state.ranges[range_id] };
    const value = parseFloat(input.value);
    range[bound] = Number.isFinite(value) ? value : null;
    if (range.min == null && range.max == null) delete state.ranges[range_id];
    else state.ranges[range_id] = range;
  } else return;
  if (input.type === "radio" && $("#popover").contains(input)) close_popover();
  state.shown = PAGE_SIZE;
  render();
}

// ── Pills and popover ─────────────────────────────────────────────────────────

const PILLS = [
  { id: "sort", label: "Sort", sections: ["sort"], count: () => 0 },
  { id: "category", label: "Category", sections: ["category"], count: () => (state.category ? 1 : 0) },
  { id: "vendor", label: "Vendor", sections: ["vendor"], count: () => state.vendors.size },
  ...PILL_RANGES.map((id) => ({
    id, label: METRIC[id].label, sections: [id], count: () => (state.ranges[id] ? 1 : 0),
  })),
  {
    id: "size", label: "Size", sections: ["outer_diameter", "length"],
    count: () => ["outer_diameter", "length"].filter((id) => state.ranges[id]).length,
  },
];

const CHEVRON = `<svg class="chevron" viewBox="0 0 10 6" aria-hidden="true">
  <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`;
const SLIDERS = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"
  stroke="currentColor" stroke-width="1.5"><path d="M1 4h14M1 12h14"/>
  <circle cx="5" cy="4" r="2" fill="var(--surface)"/><circle cx="11" cy="12" r="2" fill="var(--surface)"/></svg>`;
const CROSS = `<svg viewBox="0 0 10 10" aria-hidden="true">
  <path d="M1 1l8 8M9 1L1 9" stroke="currentColor" stroke-width="1.5"/></svg>`;
let open_pill = null;

function build_filter_bar() {
  const row = $("#filter-row");
  row.innerHTML = `
    ${PILLS.map((pill) => `<button class="pill" type="button" data-pill="${pill.id}" aria-expanded="false"
      aria-haspopup="dialog">
      ${escape_html(pill.label)}<span class="pill-count" hidden></span>${CHEVRON}</button>`).join("")}
    <button class="pill" type="button" data-toggle-driver aria-pressed="false">Works with actuator-control</button>
    <span class="spacer"></span>
    <button class="pill" type="button" id="all-filters">
      ${SLIDERS}
      All filters<span class="pill-count" hidden></span></button>`;

  row.addEventListener("click", (event) => {
    const pill_button = event.target.closest("[data-pill]");
    if (pill_button) toggle_popover(pill_button);
    if (event.target.closest("[data-toggle-driver]")) {
      state.driver = !state.driver;
      state.shown = PAGE_SIZE;
      render();
    }
    if (event.target.closest("#all-filters")) open_drawer();
  });
  row.addEventListener("scroll", close_popover, { passive: true });
}

function update_pills() {
  for (const pill of PILLS) {
    const button = document.querySelector(`[data-pill="${pill.id}"]`);
    const count = pill.count();
    button.classList.toggle("is-active", count > 0);
    const badge = button.querySelector(".pill-count");
    badge.hidden = count === 0;
    badge.textContent = count;
  }
  document.querySelector("[data-toggle-driver]").setAttribute("aria-pressed", String(state.driver));
  const total = active_chips().length;
  const all_badge = document.querySelector("#all-filters .pill-count");
  all_badge.hidden = total === 0;
  all_badge.textContent = total;
}

function toggle_popover(button) {
  const id = button.dataset.pill;
  const was_open = open_pill === id;
  close_popover();
  if (was_open) return;
  const popover = $("#popover");
  const pill = PILLS.find((p) => p.id === id);
  popover.innerHTML = pill.sections.map(section_html).join("");
  popover.setAttribute("aria-label", pill.label);
  popover.hidden = false;
  open_pill = id;
  button.setAttribute("aria-expanded", "true");
  position_popover();
  (popover.querySelector("input:checked") ?? popover.querySelector("input"))?.focus({ preventScroll: true });
}

function position_popover() {
  if (!open_pill) return;
  const popover = $("#popover");
  const rect = document.querySelector(`[data-pill="${open_pill}"]`).getBoundingClientRect();
  popover.style.top = `${rect.bottom + 8}px`;
  // Keep the popover inside the page gutter (22 px, as in .container).
  const right_limit = window.innerWidth - popover.offsetWidth - 22;
  popover.style.left = `${Math.max(22, Math.min(rect.left, right_limit))}px`;
}

function close_popover() {
  if (!open_pill) return;
  document.querySelector(`[data-pill="${open_pill}"]`)?.setAttribute("aria-expanded", "false");
  $("#popover").hidden = true;
  open_pill = null;
}

// ── Drawer ────────────────────────────────────────────────────────────────────

function open_drawer() {
  close_popover();
  $("#drawer-body").innerHTML = ["sort", "category", "vendor", "status", ...DRAWER_RANGES].map(section_html).join("");
  $("#drawer").hidden = false;
  $("#drawer-scrim").hidden = false;
  document.body.style.overflow = "hidden";
  requestAnimationFrame(() => document.body.classList.add("drawer-open"));
  $("#drawer-close").focus();
}

function close_drawer() {
  if ($("#drawer").hidden) return;
  document.body.classList.remove("drawer-open");
  document.body.style.overflow = "";
  setTimeout(() => {
    $("#drawer").hidden = true;
    $("#drawer-scrim").hidden = true;
  }, 350);
  $("#all-filters").focus();
}

function clear_filters() {
  Object.assign(state, {
    q: "", category: null, vendors: new Set(), ranges: {}, driver: false, cad: false, status: null,
  });
  $(".nav-search input").value = "";
  state.shown = PAGE_SIZE;
}

// ── Chips ─────────────────────────────────────────────────────────────────────

function active_chips() {
  const chips = [];
  if (state.q) {
    chips.push({ label: `“${state.q}”`, clear: () => { state.q = ""; $(".nav-search input").value = ""; } });
  }
  if (state.category) chips.push({ label: CATEGORIES[state.category].name, clear: () => { state.category = null; } });
  for (const vendor of state.vendors) chips.push({ label: vendor, clear: () => state.vendors.delete(vendor) });
  if (state.driver) chips.push({ label: "Works with actuator-control", clear: () => { state.driver = false; } });
  if (state.cad) chips.push({ label: "Has a 3D model", clear: () => { state.cad = false; } });
  if (state.status) {
    const label = state.status === "new" ? "New in the catalog" : "In the paper's fitted trends";
    chips.push({ label, clear: () => { state.status = null; } });
  }
  for (const [id, range] of Object.entries(state.ranges)) {
    chips.push({ label: range_label(id, range), clear: () => delete state.ranges[id] });
  }
  return chips;
}

function render_chips() {
  const chips = active_chips();
  $("#active-chips").innerHTML =
    chips.map((chip, i) => `<button class="chip" type="button" data-chip="${i}"
      aria-label="Remove filter ${escape_html(chip.label)}">${escape_html(chip.label)}${CROSS}</button>`).join("") +
    (chips.length > 1
      ? `<button class="text-button" type="button" data-chip-clear style="font-size: 13px">Clear all</button>`
      : "");
}

// ── Views ─────────────────────────────────────────────────────────────────────

function render_grid(items) {
  $("#results-body").innerHTML = `<ul class="product-grid">${items.slice(0, state.shown).map(card_html).join("")}</ul>`;
  const shown = Math.min(state.shown, items.length);
  $("#pager").hidden = items.length <= PAGE_SIZE;
  $("#pager-text").textContent = `Showing ${shown} of ${items.length} results`;
  $("#pager-progress").style.width = `${(100 * shown) / items.length}%`;
  $("#show-more").hidden = shown >= items.length;
}

function render_table(items) {
  const [, key, direction] = /^(.+)-(asc|desc)$/.exec(state.sort);
  const sort_attr = (id) => (id === key ? `aria-sort="${direction === "asc" ? "ascending" : "descending"}"` : "");
  const arrow = (id) => (id === key ? (direction === "asc" ? " ↑" : " ↓") : "");
  const compared = compare_ids();
  const head = `<tr>
    <th ${sort_attr("name")}><button type="button" data-sort="name">Actuator${arrow("name")}</button></th>
    <th class="left">Category</th>
    ${TABLE_COLUMNS.map((id) => `<th ${sort_attr(id)}>
      <button type="button" data-sort="${id}">${escape_html(METRIC[id].label)}${arrow(id)}</button></th>`).join("")}
    <th>Compare</th></tr>`;
  const rows = items.map((a) => `<tr class="cat-${a.category}">
    <td class="name-cell"><a href="${actuator_url(a)}">${escape_html(a.name)}</a>
      <small>${escape_html(a.vendor)}</small></td>
    <td class="left"><span class="cat-dot"></span> ${CATEGORIES[a.category].short}</td>
    ${TABLE_COLUMNS.map((id) => {
      const value = METRIC[id].value(a);
      if (value == null) return `<td class="empty">—</td>`;
      const unit = METRIC[id].unit === ":1" ? ":1" : ` <span class="unit">${METRIC[id].unit}</span>`;
      return `<td>${format_number(value)}${unit}</td>`;
    }).join("")}
    <td><input type="checkbox" data-compare="${escape_html(a.id)}" aria-label="Compare ${escape_html(a.name)}"
      ${compared.includes(a.id) ? "checked" : ""}></td>
  </tr>`).join("");
  $("#results-body").innerHTML =
    `<div class="table-wrap"><table class="spec-table"><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
  $("#pager").hidden = true;
}

function render_chart(items) {
  const body = $("#results-body");
  if (rendered_view !== "chart") {
    const options = (selected) => METRICS
      .map((m) => `<option value="${m.id}" ${m.id === selected ? "selected" : ""}>${escape_html(m.label)}</option>`)
      .join("");
    body.innerHTML = `<div class="chart-panel">
      <div class="panel-title">
        <div class="chart-controls">
          <label>Horizontal <select class="field-select" data-axis="x">${options(state.x)}</select></label>
          <label>Vertical <select class="field-select" data-axis="y">${options(state.y)}</select></label>
          <button class="text-button" type="button" data-swap style="font-size: 13px">Swap axes</button>
        </div>
        ${help_html("help-chart", "About this chart", "")}
      </div>
      <div id="chart-legend"></div>
      <div class="chart" id="chart"></div>
    </div>`;
    bind_help_placement();
  }
  const has_trend = Boolean(trend_for(state.x, state.y, catalog.trends));
  const plotted = items.filter((a) => METRIC[state.x].value(a) > 0 && METRIC[state.y].value(a) > 0);
  $("#chart-legend").innerHTML = legend_html(plotted, has_trend);
  render_scatter($("#chart"), { actuators: items, x: state.x, y: state.y, trends: catalog.trends });
  const missing = items.length - plotted.length;
  $("#help-chart").innerHTML = `<strong>How it works</strong>Each point is one actuator at its published values, on
    log scales.${missing ? ` ${missing} of ${items.length} actuators do not publish both values and are not shown.` : ""}
    <strong>How to read it</strong>Hover a point for details. Click it to open the actuator.
    ${has_trend ? "The line is the trend Draft fitted to the 103 geared actuators of the paper." : ""}`;
  if (missing) $("#result-count").innerHTML = `<strong>${plotted.length}</strong> of ${items.length} items plotted`;
  $("#pager").hidden = true;
}

// ── Page ──────────────────────────────────────────────────────────────────────

function render_head(count) {
  const vendors = new Set(catalog.actuators.map((a) => a.vendor)).size;
  let title = "Actuators.";
  let subtitle = `Compare ${catalog.actuators.length} joint modules from ${vendors} vendors.`;
  if (state.category) {
    title = `${CATEGORIES[state.category].name}.`;
    subtitle = `${CATEGORIES[state.category].reduction} reduction. ${CATEGORIES[state.category].tagline}`;
  } else if (state.driver) {
    title = "Works with actuator-control.";
    subtitle = "eRob and RobStride modules this library drives over CAN.";
  } else if (state.status === "new") {
    title = "New in the catalog.";
    subtitle = "Added after the Draft paper, so not part of its fitted trends.";
  }
  $("#page-title").innerHTML = `${escape_html(title)} <span class="muted">${escape_html(subtitle)}</span>`;
  document.title = `${title.replace(/\.$/, "")} · Actuator Control`;

  const crumbs = [`<li><a href="${REPO_URL}">actuator-control</a></li>`];
  if (state.category) {
    crumbs.push(`<li><a href="./">Actuators</a></li>`,
      `<li aria-current="page">${CATEGORIES[state.category].name}</li>`);
  } else {
    crumbs.push(`<li aria-current="page">Actuators</li>`);
  }
  $("#breadcrumb").innerHTML = crumbs.join("");

  $("#result-count").innerHTML = `<strong>${count}</strong> ${count === 1 ? "item" : "items"}`;
  $("#drawer-apply").textContent = `View ${count} ${count === 1 ? "result" : "results"}`;
  for (const tile of tiles()) {
    document.querySelector(`[data-tile="${tile.id}"]`).setAttribute("aria-pressed", String(tile.active()));
  }
  for (const button of document.querySelectorAll("[data-view]")) {
    button.setAttribute("aria-pressed", String(button.dataset.view === state.view));
  }
}

function render() {
  const items = sorted(catalog.actuators.filter(matches));
  render_head(items.length);
  update_pills();
  render_chips();

  if (items.length === 0) {
    $("#results-body").innerHTML = `<div class="empty-state"><h2>No actuators match.</h2>
      <p>Widen a range or remove a filter.</p>
      <button class="button" type="button" data-chip-clear>Clear all filters</button></div>`;
    $("#pager").hidden = true;
    rendered_view = null;
  } else if (state.view === "grid") render_grid(items);
  else if (state.view === "table") render_table(items);
  else render_chart(items);
  if (items.length) rendered_view = state.view;
  write_url();
}

function bind_events() {
  document.addEventListener("input", on_filter_input);

  document.addEventListener("click", (event) => {
    const popover = $("#popover");
    if (open_pill && !popover.contains(event.target) && !event.target.closest("[data-pill]")) close_popover();

    const chip = event.target.closest("[data-chip]");
    if (chip) {
      active_chips()[Number(chip.dataset.chip)].clear();
      state.shown = PAGE_SIZE;
      render();
    }
    if (event.target.closest("[data-chip-clear]")) {
      clear_filters();
      render();
    }
    const sort_button = event.target.closest("[data-sort]");
    if (sort_button) {
      const key = sort_button.dataset.sort;
      const [, current, direction] = /^(.+)-(asc|desc)$/.exec(state.sort);
      const first = key === "name" ? "asc" : "desc";
      state.sort = `${key}-${current === key ? (direction === "asc" ? "desc" : "asc") : first}`;
      render();
      document.querySelector(`[data-sort="${key}"]`)?.focus();
    }
    const view_button = event.target.closest("[data-view]");
    if (view_button) {
      state.view = view_button.dataset.view;
      render();
    }
    if (event.target.closest("[data-swap]")) {
      [state.x, state.y] = [state.y, state.x];
      rendered_view = null;
      render();
    }
  });

  document.addEventListener("change", (event) => {
    const axis = event.target.dataset?.axis;
    if (axis) {
      state[axis] = event.target.value;
      render();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (open_pill) {
      const button = document.querySelector(`[data-pill="${open_pill}"]`);
      close_popover();
      button.focus();
    }
    close_drawer();
  });

  window.addEventListener("scroll", () => {
    position_popover();
    $("#filter-bar").classList.toggle("is-stuck", $("#filter-bar").getBoundingClientRect().top <= 44);
  }, { passive: true });
  window.addEventListener("resize", close_popover);

  $("#show-more").addEventListener("click", () => {
    state.shown += PAGE_SIZE;
    render();
  });
  $("#drawer-close").addEventListener("click", close_drawer);
  $("#drawer-scrim").addEventListener("click", close_drawer);
  $("#drawer-apply").addEventListener("click", close_drawer);
  $("#drawer-clear").addEventListener("click", () => {
    clear_filters();
    $("#drawer-body").innerHTML = ["sort", "category", "vendor", "status", ...DRAWER_RANGES].map(section_html).join("");
    render();
  });

  const search = $(".nav-search");
  search.querySelector("input").value = state.q;
  search.addEventListener("submit", (event) => event.preventDefault());
  search.querySelector("input").addEventListener("input", (event) => {
    state.q = event.target.value.trim();
    state.shown = PAGE_SIZE;
    render();
  });

  $("#intro-toggle").addEventListener("click", (event) => {
    const more = $("#intro-more");
    more.hidden = !more.hidden;
    event.target.setAttribute("aria-expanded", String(!more.hidden));
    event.target.textContent = more.hidden ? "Read more" : "Read less";
  });
}

try {
  catalog = await load_catalog();
  read_url();
  build_strip();
  build_filter_bar();
  bind_events();
  bind_compare_checkboxes($("#results-body"));
  mount_compare_badge();
  mount_compare_tray(catalog);
  render();
} catch (error) {
  show_load_error(error);
  throw error;
}
