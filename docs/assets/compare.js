// Compare page: up to four actuators side by side, one column each.

import {
  CATEGORIES, CATEGORY_ORDER, COMPARE_LIMIT, METRIC, actuator_url, cad_link, compare_ids, escape_html,
  TEST_METRICS, format_number, load_catalog, mount_compare_badge, set_compare_ids, show_load_error, thumbnail_html,
} from "./catalog.js";

const SECTIONS = [
  ["Performance", ["peak_torque", "no_load_speed", "peak_power", "torque_density", "power_density"]],
  ["Gearing", ["category", "gear_ratio"]],
  ["Size and mass", ["mass", "outer_diameter", "length", "volume"]],
  ["Inertia", ["rotor_inertia", "reflected_inertia"]],
  ["Software and source", ["driver", "vendor", "source", "cad", "status"]],
];

function datasheet_link(a) {
  if (!a.source_url) return "—";
  const host = new URL(a.source_url).hostname.replace(/^www\./, "");
  return `<a href="${escape_html(a.source_url)}" rel="noopener">${escape_html(host)}</a>`;
}

const TEXT_ROWS = {
  category: {
    label: "Architecture",
    value: (a) => `${CATEGORIES[a.category].name}<br><span class="muted">${CATEGORIES[a.category].reduction}</span>`,
  },
  driver: {
    label: "actuator-control",
    value: (a) => (a.driver ? `<code>${a.driver}</code>` : `<span class="empty">Not supported</span>`),
  },
  vendor: { label: "Vendor", value: (a) => escape_html(a.vendor) },
  source: { label: "Datasheet", value: datasheet_link },
  cad: {
    label: "3D model",
    value: (a) => {
      const cad = cad_link(a);
      if (!cad) return `<span class="empty">Not found</span>`;
      return `<a href="${escape_html(cad.href)}" rel="noopener">${cad.label}</a>`;
    },
  },
  status: {
    label: "Catalog status",
    value: (a) => (a.fitted ? "In the paper's fitted trends" : "New, added after the paper"),
  },
};

let catalog;
let ids = [];

function save(next_ids) {
  ids = next_ids.slice(0, COMPARE_LIMIT);
  set_compare_ids(ids);
  history.replaceState(null, "", ids.length ? `?ids=${ids.map(encodeURIComponent).join(",")}` : location.pathname);
  render();
}

function select_html(slot, selected_id) {
  const groups = CATEGORY_ORDER.map((category) => {
    const options = catalog.actuators
      .filter((a) => a.category === category)
      .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))
      .map((a) => `<option value="${escape_html(a.id)}" ${a.id === selected_id ? "selected" : ""}>
        ${escape_html(a.name)} · ${escape_html(a.vendor)}</option>`)
      .join("");
    return `<optgroup label="${CATEGORIES[category].name}">${options}</optgroup>`;
  });
  return `<select class="field-select" data-slot="${slot}" aria-label="Actuator ${slot + 1}">
    <option value="">${selected_id ? "Remove" : "Choose an actuator"}</option>${groups.join("")}</select>`;
}

function cell_html(metric_id, a, row_values, column_class, can_rank) {
  if (!a) return `<div class="compare-cell ${column_class}"></div>`;
  if (TEXT_ROWS[metric_id]) {
    return `<div class="compare-cell ${column_class}"><span class="text">${TEXT_ROWS[metric_id].value(a)}</span></div>`;
  }
  const metric = METRIC[metric_id];
  const value = metric.value(a);
  if (value == null) {
    const untested = a.test ? "Not measured" : "Not tested yet";
    const reason = TEST_METRICS.includes(metric) ? untested : "Not published";
    return `<div class="compare-cell ${column_class}"><span class="empty">${reason}</span></div>`;
  }
  const known = row_values.filter((v) => v != null);
  const best = metric.better === "high" ? Math.max(...known) : metric.better === "low" ? Math.min(...known) : null;
  const is_best = can_rank && best != null && known.length > 1 && value === best && new Set(known).size > 1;
  const shown = metric.unit === ":1"
    ? `${format_number(value)}:1`
    : `${metric.bound?.(a) ?? ""}${format_number(value)}<small>${metric.unit}</small>`;
  return `<div class="compare-cell ${column_class} cat-${a.category}">
    <div class="value">${shown}</div>
    <div class="compare-bar" aria-hidden="true">
      <span style="width: ${(100 * value) / Math.max(...known)}%"></span></div>
    ${is_best ? `<span class="compare-best">${metric.better === "high" ? "Highest" : "Lowest"}</span>` : ""}
  </div>`;
}

function render() {
  const columns = Math.min(COMPARE_LIMIT, Math.max(3, ids.length + (ids.length < COMPARE_LIMIT ? 1 : 0)));
  const slots = Array.from({ length: columns }, (_, i) => catalog.by_id.get(ids[i]) ?? null);
  const extra = (i) => (i >= 2 ? "col-extra" : "");
  const grid = (cells) => `<div class="compare-grid" style="--columns: ${columns}">${cells.join("")}</div>`;

  const selectors = grid(slots.map((a, i) => `<div class="compare-select ${extra(i)}">${select_html(i, a?.id)}</div>`));
  const heads = grid(slots.map((a, i) => `<div class="compare-col-head ${extra(i)} cat-${a?.category ?? ""}">${a
    ? `<div class="compare-media">${thumbnail_html(a)}</div>
       <h2>${escape_html(a.name)}</h2>
       <p>${escape_html(a.vendor)} · ${format_number(a.peak_torque_nm)} N·m · ${format_number(a.mass_kg)} kg</p>
       <a class="link-arrow" href="${actuator_url(a)}" style="font-size: 14px">Details</a>`
    : `<div class="compare-media" style="color: var(--text-3); font-size: 14px">Empty</div>`}</div>`));

  const tested = slots.some((a) => a?.test);
  const shown_sections = tested
    ? [["In-house testing", TEST_METRICS.map((metric) => metric.id)], ...SECTIONS]
    : SECTIONS;
  const sections = shown_sections.map(([title, rows]) => `<section class="compare-section"><h3>${title}</h3>
    ${rows.map((row) => {
      const label = TEXT_ROWS[row]?.label ?? METRIC[row].label;
      const values = TEXT_ROWS[row] ? [] : slots.map((a) => (a ? METRIC[row].value(a) : null));
      const can_rank = !slots.some((a) => a && METRIC[row]?.bound?.(a));
      return `<div class="compare-row"><p class="compare-row-label">${label}</p>
        ${grid(slots.map((a, i) => cell_html(row, a, values, extra(i), can_rank)))}</div>`;
    }).join("")}</section>`);

  document.querySelector("#compare-body").innerHTML = `
    <div class="compare-columns"><div class="container">${selectors}</div></div>
    <div class="container">
      <div style="padding: 24px 0 40px">${heads}</div>
      ${ids.length ? sections.join("") : `<div class="empty-state"><h2>Nothing to compare yet.</h2>
        <p>Choose actuators above, or tick Compare on any card in the catalog.</p>
        <a class="button" href="catalog.html">Browse the catalog</a></div>`}
    </div>`;
}

try {
  catalog = await load_catalog();
  const from_url = new URLSearchParams(location.search).get("ids");
  ids = (from_url ? from_url.split(",") : compare_ids()).filter((id) => catalog.by_id.has(id)).slice(0, COMPARE_LIMIT);
  if (from_url) set_compare_ids(ids);
  mount_compare_badge();
  document.addEventListener("change", (event) => {
    const slot = event.target.dataset?.slot;
    if (slot == null) return;
    const next = [...ids];
    if (event.target.value) next[Number(slot)] = event.target.value;
    else next.splice(Number(slot), 1);
    save([...new Set(next.filter(Boolean))]);
  });
  render();
} catch (error) {
  show_load_error(error);
  throw error;
}
