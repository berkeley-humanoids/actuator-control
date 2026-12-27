// Log-log scatter of two actuator metrics, colored by category, with an optional fitted trend line.

import {
  CATEGORIES, CATEGORY_ORDER, METRIC, actuator_url, escape_html, format_metric, format_number,
  trend_gear_ratio, trend_mass_kg, trend_rotor_inertia_kgcm2, trend_speed_rad_s,
} from "./catalog.js";

const MARGIN = { top: 16, right: 20, bottom: 44, left: 56 };
const RPM_TO_RAD_S = (2 * Math.PI) / 60;

/** Fitted Draft trend for an axis pair, as y = f(x), or null when none applies. */
export function trend_for(x_id, y_id, trends) {
  const key = `${x_id}|${y_id}`;
  if (key === "peak_torque|mass") return (torque) => trend_mass_kg(trends, torque);
  if (key === "mass|peak_torque") return (mass) => (mass / trends.mass.coef) ** (1 / trends.mass.torque_exp);
  if (key === "gear_ratio|no_load_speed") return (gear) => trend_speed_rad_s(trends, gear) / RPM_TO_RAD_S;
  if (key === "no_load_speed|gear_ratio") return (rpm) => trend_gear_ratio(trends, rpm * RPM_TO_RAD_S);
  if (key === "outer_diameter|rotor_inertia") return (diameter) => trend_rotor_inertia_kgcm2(trends, diameter);
  if (key === "fitted_volume|volume") return (volume) => volume;
  return null;
}

// Fewer ticks per decade as the axis gets shorter, so labels never touch.
function log_ticks(min, max, pixels) {
  const pixels_per_decade = pixels / Math.log10(max / min);
  const steps = pixels_per_decade >= 150 ? [1, 2, 5] : pixels_per_decade >= 80 ? [1, 3] : [1];
  const ticks = [];
  for (let exponent = Math.floor(Math.log10(min)); exponent <= Math.ceil(Math.log10(max)); exponent++) {
    for (const step of steps) {
      const value = step * 10 ** exponent;
      if (value >= min && value <= max) ticks.push(value);
    }
  }
  return ticks;
}

function log_scale(min, max, from, to) {
  const lo = Math.log10(min);
  const span = Math.log10(max) - lo;
  return (value) => from + ((Math.log10(value) - lo) / span) * (to - from);
}

function padded_domain(values) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pad = Math.max(0.08, (Math.log10(max) - Math.log10(min)) * 0.06);
  return [min / 10 ** pad, max * 10 ** pad];
}

/**
 * Draw the scatter into `container` and redraw it on resize.
 *
 * Args:
 *   container: element that receives the chart and its tooltip.
 *   options.actuators: records to plot; rows missing either value are skipped.
 *   options.x, options.y: metric ids from METRICS.
 *   options.trends: catalog trends, for the fitted line.
 *   options.highlight_id: actuator drawn large and labeled.
 *   options.marker: `{x, y, label}`, a point that is not an actuator. Not drawn outside the axes.
 *   options.trend_label: write the name of the trend on its line.
 *   options.aspect: height over width.
 */
export function render_scatter(container, options) {
  container._scatter_options = options;
  if (!container._scatter_observer) {
    let last_width = 0;
    container._scatter_observer = new ResizeObserver(() => {
      if (container.clientWidth !== last_width) {
        last_width = container.clientWidth;
        draw(container, container._scatter_options);
      }
    });
    container._scatter_observer.observe(container);
  }
  draw(container, options);
}

function draw(container, { actuators, x, y, trends, highlight_id = null, marker = null, trend_label = true, aspect = 0.58 }) {
  const x_metric = METRIC[x];
  const y_metric = METRIC[y];
  const points = actuators.filter((a) => x_metric.value(a) > 0 && y_metric.value(a) > 0);
  const width = Math.max(280, container.clientWidth);
  const height = Math.round(Math.min(560, Math.max(300, width * aspect)));
  if (points.length === 0) {
    container.innerHTML = `<p class="chart-note">No actuators in this selection publish both values.</p>`;
    return;
  }

  const [x_min, x_max] = padded_domain(points.map((a) => x_metric.value(a)));
  const [y_min, y_max] = padded_domain(points.map((a) => y_metric.value(a)));
  const sx = log_scale(x_min, x_max, MARGIN.left, width - MARGIN.right);
  const sy = log_scale(y_min, y_max, height - MARGIN.bottom, MARGIN.top);

  const x_ticks = log_ticks(x_min, x_max, width - MARGIN.left - MARGIN.right);
  const y_ticks = log_ticks(y_min, y_max, height - MARGIN.top - MARGIN.bottom);
  const grid = [
    ...x_ticks.map((t) => `<line class="gridline" x1="${sx(t)}" x2="${sx(t)}" y1="${MARGIN.top}"
        y2="${height - MARGIN.bottom}"/>
      <text class="tick-label" x="${sx(t)}" y="${height - MARGIN.bottom + 16}"
        text-anchor="middle">${format_number(t)}</text>`),
    ...y_ticks.map((t) => `<line class="gridline" x1="${MARGIN.left}" x2="${width - MARGIN.right}" y1="${sy(t)}"
        y2="${sy(t)}"/>
      <text class="tick-label" x="${MARGIN.left - 8}" y="${sy(t) + 4}" text-anchor="end">${format_number(t)}</text>`),
  ].join("");

  let trend_path = "";
  const trend = trends && trend_for(x, y, trends);
  if (trend) {
    const samples = [];
    for (let i = 0; i <= 60; i++) {
      const value = x_min * (x_max / x_min) ** (i / 60);
      const fitted = trend(value);
      if (fitted >= y_min && fitted <= y_max) samples.push([sx(value), sy(fitted)]);
    }
    if (samples.length > 1) {
      const [end_x, end_y] = samples[samples.length - 1];
      trend_path = `<path class="trend" d="M${samples.map((p) => p.map((v) => v.toFixed(1)).join(",")).join("L")}"/>`;
      if (trend_label) {
        trend_path += `<text class="trend-label" x="${Math.min(end_x, width - MARGIN.right) - 4}" y="${end_y - 8}"
          text-anchor="end">Catalog trend</text>`;
      }
    }
  }

  const placed = points.map((a) => ({ a, px: sx(x_metric.value(a)), py: sy(y_metric.value(a)) }));
  const highlight = placed.find((p) => p.a.id === highlight_id);
  const dots = placed
    .filter((p) => p !== highlight)
    .map((p) => `<circle class="point cat-${p.a.category}${highlight ? " is-muted" : ""}"
      data-id="${escape_html(p.a.id)}" cx="${p.px.toFixed(1)}" cy="${p.py.toFixed(1)}" r="4.5" fill="var(--cat)"/>`)
    .join("");
  let highlight_mark = "";
  if (highlight) {
    const anchor = highlight.px > width * 0.7 ? "end" : "start";
    const dx = anchor === "end" ? -12 : 12;
    const { a, px, py } = highlight;
    highlight_mark = `<circle class="point point-highlight cat-${a.category}" cx="${px}" cy="${py}" r="7"
        fill="var(--cat)"/>
      <text class="highlight-label" x="${px + dx}" y="${py - 10}"
        text-anchor="${anchor}">${escape_html(a.name)}</text>`;
  }

  let marker_html = "";
  if (marker && marker.x > x_min && marker.x < x_max && marker.y > y_min && marker.y < y_max) {
    const [px, py] = [sx(marker.x), sy(marker.y)];
    const left = px > width * 0.7;
    marker_html = `<circle class="marker" cx="${px}" cy="${py}" r="7"/>
      <text class="highlight-label" x="${px + (left ? -12 : 12)}" y="${py + 18}"
        text-anchor="${left ? "end" : "start"}">${escape_html(marker.label)}</text>`;
  }

  const label = `${y_metric.label} against ${x_metric.label}, log scales, ${points.length} actuators`;
  container.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img"
      aria-label="${escape_html(label)}">
      <g class="axis">${grid}</g>
      <text class="axis-title" x="${width - MARGIN.right}" y="${height - 6}" text-anchor="end">
        ${escape_html(x_metric.label)} (${escape_html(x_metric.unit)}) →</text>
      <text class="axis-title" x="${MARGIN.left}" y="${MARGIN.top - 4}">
        ↑ ${escape_html(y_metric.label)} (${escape_html(y_metric.unit)})</text>
      ${trend_path}
      <g class="points">${dots}</g>
      ${highlight_mark}${marker_html}
    </svg>
    <div class="tooltip" hidden></div>`;

  const svg = container.querySelector("svg");
  const tooltip = container.querySelector(".tooltip");
  let hovered = null;

  const nearest = (event) => {
    const box = svg.getBoundingClientRect();
    const mx = ((event.clientX - box.left) / box.width) * width;
    const my = ((event.clientY - box.top) / box.height) * height;
    let best = null;
    let best_distance = 14 ** 2;
    for (const p of placed) {
      const distance = (p.px - mx) ** 2 + (p.py - my) ** 2;
      if (distance < best_distance) [best, best_distance] = [p, distance];
    }
    return best;
  };

  svg.addEventListener("mousemove", (event) => {
    const p = nearest(event);
    if (hovered) svg.querySelector(`[data-id="${CSS.escape(hovered.a.id)}"]`)?.classList.remove("is-hover");
    hovered = p;
    svg.style.cursor = p ? "pointer" : "default";
    if (!p) {
      tooltip.hidden = true;
      return;
    }
    svg.querySelector(`[data-id="${CSS.escape(p.a.id)}"]`)?.classList.add("is-hover");
    const category = CATEGORIES[p.a.category].short;
    tooltip.innerHTML = `<strong>${escape_html(p.a.name)}</strong>${escape_html(p.a.vendor)} · ${category}
      <dl><dt>${escape_html(x_metric.label)}</dt><dd>${format_metric(x_metric, p.a)}</dd>
      <dt>${escape_html(y_metric.label)}</dt><dd>${format_metric(y_metric, p.a)}</dd></dl>`;
    tooltip.hidden = false;
    const scale = svg.getBoundingClientRect().width / width;
    const left = p.px * scale;
    const flip = left > container.clientWidth - 220;
    tooltip.style.left = `${flip ? left - tooltip.offsetWidth - 14 : left + 14}px`;
    tooltip.style.top = `${Math.max(0, p.py * scale - tooltip.offsetHeight / 2)}px`;
  });
  svg.addEventListener("mouseleave", () => {
    tooltip.hidden = true;
    if (hovered) svg.querySelector(`[data-id="${CSS.escape(hovered.a.id)}"]`)?.classList.remove("is-hover");
    hovered = null;
  });
  svg.addEventListener("click", (event) => {
    const p = nearest(event);
    if (p) window.location.href = actuator_url(p.a);
  });
}

export function legend_html(actuators, with_trend) {
  const counts = Object.fromEntries(CATEGORY_ORDER.map((c) => [c, actuators.filter((a) => a.category === c).length]));
  const items = CATEGORY_ORDER.filter((c) => counts[c] > 0).map(
    (c) => `<li class="cat-${c}"><span class="cat-dot"></span>${CATEGORIES[c].name}
      <span class="muted">${counts[c]}</span></li>`,
  );
  if (with_trend) items.push(`<li><span class="legend-line"></span>Catalog trend (Draft fit)</li>`);
  return `<ul class="legend">${items.join("")}</ul>`;
}
