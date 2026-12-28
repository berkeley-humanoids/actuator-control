// In-house test results: the "In-house testing" section of an actuator page. Other pages reuse parts of it.
//
// data/tests.json holds the headline values of each tested actuator. data/tests/<id>.json holds its curves.

import { escape_html, format_number } from "./catalog.js";
import { panel_title_html } from "./panel.js";

const MARGIN = { top: 26, right: 16, bottom: 42, left: 50 };
const MAX_NATURAL_FREQUENCY_HZ = 80; // the last value that the tuning script tries
const ACCENT = "var(--cat-qdd)";
const CONTEXT = "var(--text-3)";
const WARNING = "var(--cat-midgear)";
export const MODELS = [
  { id: "detailed", name: "Fitted, 1 ms model", color: "var(--cat-harmonic)" },
  { id: "training", name: "Fitted, 5 ms training model", color: "var(--cat-qdd)" },
  { id: "datasheet", name: "Datasheet armature, 0.10 N·m friction", color: "var(--cat-midgear)" },
];

export async function load_test_curves(id) {
  const response = await fetch(new URL(`../data/tests/${id}.json`, import.meta.url));
  if (!response.ok) throw new Error(`Could not load the test curves of ${id} (HTTP ${response.status})`);
  return response.json();
}

// ── Charts ────────────────────────────────────────────────────────────────────

/** Call `draw(width)` now and whenever the width of the container changes. */
function redraw_on_resize(container, draw) {
  let last_width = container.clientWidth;
  draw(Math.max(280, last_width));
  const observer = new ResizeObserver(() => {
    if (container.clientWidth === last_width) return;
    last_width = container.clientWidth;
    draw(Math.max(280, last_width));
  });
  observer.observe(container);
}

function linear_scale([min, max], from, to) {
  return (value) => from + ((value - min) / (max - min)) * (to - from);
}

/** Round tick values from 0 to `max`, at most six. */
function round_ticks(max) {
  const magnitude = 10 ** Math.floor(Math.log10(max / 5));
  const step = [1, 2, 2.5, 5, 10].map((s) => s * magnitude).find((s) => max / s <= 5);
  return Array.from({ length: Math.floor(max / step) + 1 }, (_, i) => i * step);
}

function axes_html({ width, height, sx, sy, x_ticks, y_ticks, x_title, y_title }) {
  const bottom = height - MARGIN.bottom;
  return `<g class="axis">
    ${y_ticks.map((t) => `<line class="gridline" x1="${MARGIN.left}" x2="${width - MARGIN.right}" y1="${sy(t)}"
        y2="${sy(t)}"/>
      <text class="tick-label" x="${MARGIN.left - 8}" y="${sy(t) + 4}" text-anchor="end">${t}</text>`).join("")}
    ${x_ticks.map((t) => `<text class="tick-label" x="${sx(t)}" y="${bottom + 16}"
      text-anchor="middle">${t}</text>`).join("")}</g>
    <text class="axis-title" x="${width - MARGIN.right}" y="${height - 6}" text-anchor="end">${x_title}</text>
    <text class="axis-title" x="${MARGIN.left}" y="12">${y_title}</text>`;
}

function place_tooltip(container, tooltip, x, y) {
  tooltip.hidden = false;
  const flip = x > container.clientWidth / 2;
  tooltip.style.left = `${Math.max(0, flip ? x - tooltip.offsetWidth - 14 : x + 14)}px`;
  tooltip.style.top = `${Math.max(0, y)}px`;
}

/**
 * Line chart with a crosshair.
 *
 * Args:
 *   options.series: `{name, x, y, color, width, dash, label_at, label_dy}`; `label_at` puts the name on the line.
 *   options.x_domain, options.y_domain: axis limits, fixed so that related charts stay comparable.
 */
function line_chart(container, options) {
  const { series, x_domain, y_domain, x_unit, y_unit, height = 280 } = options;
  redraw_on_resize(container, (width) => {
    const sx = linear_scale(x_domain, MARGIN.left, width - MARGIN.right);
    const sy = linear_scale(y_domain, height - MARGIN.bottom, MARGIN.top);
    const index_at = (s, x) => {
      const i = s.x.findIndex((v) => v >= x);
      if (i <= 0) return i === 0 ? 0 : s.x.length - 1;
      return x - s.x[i - 1] < s.x[i] - x ? i - 1 : i;
    };
    const paths = series.map((s) => {
      const points = s.x.map((x, i) => `${sx(x).toFixed(1)},${sy(s.y[i]).toFixed(1)}`);
      return `<path class="series" d="M${points.join("L")}" style="stroke: ${s.color}; stroke-width: ${s.width ?? 2};
        stroke-dasharray: ${s.dash ?? "none"}"/>`;
    });
    const labels = series.filter((s) => s.label_at != null).map((s) => `<text class="highlight-label"
      x="${sx(s.label_at)}" y="${sy(s.y[index_at(s, s.label_at)]) + (s.label_dy ?? -8)}">${s.name}</text>`);
    container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img"
        aria-label="${escape_html(options.label)}">
        ${axes_html({ ...options, width, height, sx, sy })}${paths.join("")}${labels.join("")}
        <line class="crosshair" y1="${MARGIN.top}" y2="${height - MARGIN.bottom}" hidden/></svg>
      <div class="tooltip" hidden></div>`;

    const svg = container.querySelector("svg");
    const crosshair = container.querySelector(".crosshair");
    const tooltip = container.querySelector(".tooltip");
    svg.addEventListener("pointermove", (event) => {
      const box = svg.getBoundingClientRect();
      const share = (event.clientX - box.left - MARGIN.left) / (box.width - MARGIN.left - MARGIN.right);
      const x = x_domain[0] + Math.min(1, Math.max(0, share)) * (x_domain[1] - x_domain[0]);
      crosshair.removeAttribute("hidden");
      crosshair.setAttribute("x1", sx(x));
      crosshair.setAttribute("x2", sx(x));
      tooltip.innerHTML = `<strong>${x.toFixed(x_unit === "s" ? 2 : 1)} ${x_unit}</strong>
        <dl>${series.map((s) => `<dt><i class="key-line" style="background: ${s.color}"></i>${s.name}</dt>
          <dd>${s.y[index_at(s, x)].toFixed(2)} ${y_unit}</dd>`).join("")}</dl>`;
      place_tooltip(container, tooltip, sx(x), MARGIN.top);
    });
    svg.addEventListener("pointerleave", () => {
      crosshair.setAttribute("hidden", "");
      tooltip.hidden = true;
    });
  });
}

/** Horizontal bars, one group for each row. A row is `{label, bars: [{value, text, color, name}]}`. */
export function bar_chart(container, { rows, max, limit, label }) {
  const bar = 14;
  const gap = 3;
  const row_height = rows[0].bars.length * (bar + gap) + 14;
  const left = Math.max(104, 12 + 7 * Math.max(...rows.map((row) => row.label.length)));
  const right = 48;
  const height = rows.length * row_height + (limit ? 22 : 0);
  redraw_on_resize(container, (width) => {
    const sx = linear_scale([0, max], left, width - right);
    const top = limit ? 22 : 0;
    const body = rows.map((row, i) => {
      const y = top + i * row_height + 7;
      const middle = y + (row.bars.length * (bar + gap) - gap) / 2 + 4;
      return `<text class="row-label" x="${left - 12}" y="${middle}" text-anchor="end">${row.label}</text>
        ${row.bars.map((b, j) => {
          const by = y + j * (bar + gap);
          const end = Math.max(left + 2, sx(b.value));
          const r = Math.min(3, end - left);
          return `<path style="fill: ${b.color}"
              d="M${left},${by}H${end - r}q${r},0 ${r},${r}v${bar - 2 * r}q0,${r} ${-r},${r}H${left}z">
              <title>${row.label}, ${b.name}: ${b.text}</title></path>
            <text class="bar-label" x="${end + 6}" y="${by + bar - 3}">${b.text}</text>`;
        }).join("")}`;
    });
    const limit_line = limit ? `<line class="limit" x1="${sx(limit.value)}" x2="${sx(limit.value)}" y1="16"
        y2="${height}"/><text class="axis-title" x="${sx(limit.value)}" y="10"
        text-anchor="middle">${limit.text}</text>` : "";
    container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img"
      aria-label="${escape_html(label)}">${limit_line}${body.join("")}</svg>`;
  });
}

/** Tested kP and kD pairs. Circles stayed quiet, crosses made the motor ring. */
function gain_map(container, points) {
  const height = 420;
  const kd_max = 1.2 * Math.max(...points.map((p) => p.kd));
  const kp_max = 1.12 * Math.max(...points.map((p) => p.kp));
  redraw_on_resize(container, (width) => {
    const sx = linear_scale([0, kd_max], MARGIN.left, width - MARGIN.right);
    const sy = linear_scale([-0.055 * kp_max, kp_max], height - MARGIN.bottom, MARGIN.top);
    const marks = points.map((p, i) => {
      const x = sx(p.kd);
      const y = sy(p.kp);
      const mark = p.rings
        ? `<path class="mark-rings" d="M${x - 6},${y - 6}l12,12m0,-12l-12,12"/>`
        : `<circle class="mark-quiet" cx="${x}" cy="${y}" r="6.5"/>`;
      const text = p.natural_frequency_hz ? `${p.natural_frequency_hz} Hz` : "";
      return `<g data-point="${i}"><circle cx="${x}" cy="${y}" r="16" fill="transparent"/>${mark}
        <text class="highlight-label" x="${x}" y="${y - 13}" text-anchor="middle">${text}</text></g>`;
    });
    container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img"
        aria-label="Tested position gains, quiet or ringing">
        ${axes_html({
          width, height, sx, sy, x_ticks: round_ticks(kd_max), y_ticks: round_ticks(kp_max),
          x_title: "kD (N·m·s/rad) →", y_title: "↑ kP (N·m/rad)",
        })}${marks.join("")}
        <text class="tick-label" x="${sx(0.39 * kd_max)}" y="${sy(0) - 14}">kP 0, damping only</text></svg>
      <div class="tooltip" hidden></div>`;
    const tooltip = container.querySelector(".tooltip");
    for (const group of container.querySelectorAll("[data-point]")) {
      const p = points[Number(group.dataset.point)];
      group.addEventListener("pointerenter", () => {
        const rings = p.ringing_runs < p.runs ? `Rang in ${p.ringing_runs} of ${p.runs} runs` : "Rings";
        tooltip.innerHTML = `<strong>${p.rings ? rings : "Quiet"}</strong>
          ${p.natural_frequency_hz ? `${p.natural_frequency_hz} Hz natural frequency` : "Damping only"}
          <dl><dt>kP</dt><dd>${p.kp}</dd><dt>kD</dt><dd>${p.kd}</dd><dt>Runs</dt><dd>${p.runs}</dd>
          <dt>Loads</dt><dd>${p.loads.join(", ")}</dd></dl>`;
        place_tooltip(container, tooltip, sx(p.kd), sy(p.kp) - 60);
      });
      group.addEventListener("pointerleave", () => { tooltip.hidden = true; });
    }
  });
}

// ── Section ───────────────────────────────────────────────────────────────────

/** Drawings of the loads. The last load is the one that the fit did not use. */
export function loads_html(a) {
  const { loads } = a.test;
  return `<ul class="rig-loads">${loads.map((load, i) => {
    const [left, right] = load.split("-");
    return `<li><img class="art" src="assets/test-rig/${a.id}_${load}.png"
        alt="Load arm with ${left} g and ${right} g at the tips">
      <strong>${load}</strong><span>${i < loads.length - 1 ? "Fit" : "Check only"}</span></li>`;
  }).join("")}</ul>`;
}

export function legend_html(items) {
  return `<ul class="legend">${items.map(({ name, color, line }) => `<li>
    <i class="${line ? "key-line" : "key-box"}" style="background: ${color}"></i>${name}</li>`).join("")}</ul>`;
}

function tile_html(label, value, unit, note) {
  return `<li class="stat-tile"><p class="label">${label}</p><div class="value">${value}<small>${unit}</small></div>
    <p class="note">${note}</p></li>`;
}

function kd_callout_html(t) {
  const { factory_quiet, tuned_quiet, empty_arm_quiet, tuned_rings, recommended } = t.kd_limit;
  if (tuned_rings == null) {
    const empty_arm = empty_arm_quiet ? ` We tested the empty arm only up to kD ${empty_arm_quiet}.` : "";
    return `<div class="callout test-caution"><h3>This motor did not ring.</h3>
      <p>With ${t.tuned ? "the tuned current gains and " : ""}the ${t.loads.at(-1)} load, it stays quiet up to
        kD ${tuned_quiet}, the highest value that it accepts.${empty_arm}</p></div>`;
  }
  const factory = factory_quiet ? `With the factory default gains, the motor stays quiet at kD ${factory_quiet}. ` : "";
  return `<div class="callout test-caution"><h3>Lower kD before you use the tuned current gains.</h3>
    <p>${factory}With the tuned gains, the motor can ring at kD ${tuned_rings}, even at kP 0. Always keep kD at
      ${recommended} or less, also in standby and at shutdown.</p></div>`;
}

function quiet_note(t) {
  const quiet = t.quiet_natural_frequency_hz;
  const noise = `The torque noise at ${quiet} Hz is ${t.quiet_torque_noise_nm} N·m RMS.`;
  if (t.ringing_natural_frequency_hz) {
    return `The motor rings at ${t.ringing_natural_frequency_hz} Hz, the next value we tried. ${noise}`;
  }
  return quiet === MAX_NATURAL_FREQUENCY_HZ
    ? `The motor did not ring. We do not test higher values. ${noise}`
    : `The motor did not ring. A higher value needs more kD than it accepts. ${noise}`;
}

export function headline_tiles_html(a) {
  const t = a.test;
  const { detailed } = t.model;
  const datasheet = a.reflected_inertia_kgcm2 * 1e-4;
  const change = Math.round((detailed.armature_kgm2 / datasheet - 1) * 100);
  const ringing_hz = t.ringing_natural_frequency_hz;
  return `<ul class="stat-tiles">
    ${t.tuned
      ? tile_html("Current rise time, tuned", `≤${t.tuned.rise_ms}`, "ms",
        `${t.factory.rise_ms} ms with the factory default gains. Time to 90% of a current step.`)
      : tile_html("Friction loss", format_number(detailed.friction_nm), "N·m",
        "Friction of the motor and its gearbox at the output, from the 1 ms model.")}
    ${tile_html("Highest quiet natural frequency", `${ringing_hz ? "" : "≥"}${t.quiet_natural_frequency_hz}`, "Hz",
      quiet_note(t))}
    ${tile_html("Reflected inertia (armature)", format_number(detailed.armature_kgm2 * 1e4), "kg·cm²",
      `${Math.abs(change)}% ${change > 0 ? "above" : "below"} the datasheet value of
      ${format_number(datasheet * 1e4)} kg·cm².`)}
  </ul>`;
}

export function step_panel_html(t) {
  return `<div class="panel">
    ${panel_title_html("Step response",
      `The motor gets current steps on its D axis, which makes no torque. The line is the median of many steps.`,
      `A good loop reaches 1 quickly and stays there. ${t.tuned.bandwidth_hz} Hz gets there in ${t.tuned.rise_ms}
        ms or less. The factory default gains need ${t.factory.rise_ms} ms, so their torque arrives late.`)}
    <div class="chart" id="test-current"></div>
  </div>`;
}

export function render_step_response(t, curves) {
  const step_style = {
    "Factory default": { color: CONTEXT, dash: "5 4", label_at: 3.4 },
    "200 Hz": { color: CONTEXT, label_at: 0.8, label_dy: 26 },
    [`${t.tuned.bandwidth_hz} Hz`]: { color: ACCENT, width: 2.5, label_at: 0.5, label_dy: -4 },
    "1000 Hz": { color: WARNING, label_at: 0.35, label_dy: -8 },
  };
  line_chart(document.querySelector("#test-current"), {
    series: curves.current_steps.map((s) => ({ name: s.name, x: s.time_ms, y: s.current, ...step_style[s.name] })),
    x_domain: [0, 5], y_domain: [0, 1.4], x_ticks: [0, 1, 2, 3, 4, 5], y_ticks: [0, 0.5, 1],
    x_title: "Time after the step (ms) →", y_title: "↑ Current / target", x_unit: "ms", y_unit: "", height: 320,
    label: `Current step responses at factory default gains, 200, ${t.tuned.bandwidth_hz} and 1000 Hz bandwidth`,
  });
}

export function held_out_panel_html(t) {
  return `<div class="panel">
    ${panel_title_html("Prediction against the motor",
      `The motor and the locked model follow the same target with the fourth load, ${t.loads.at(-1)}. The
        fit did not use this load or these signals.`,
      `The dashed line must lie on the measured line. The distance to the target is normal, because these gains
        are soft.`)}
    <div class="segmented test-signals" role="group" aria-label="Test signal"></div>
    ${legend_html([
      { name: "Target", color: "var(--text-3)", line: true },
      { name: "Measured", color: "var(--text)", line: true },
      { name: "Predicted, 5 ms training model", color: "var(--cat-qdd)", line: true },
    ])}
    <div class="chart" id="test-held-out"></div>
  </div>`;
}

export function render_held_out(curves) {
  const signals = document.querySelector(".test-signals");
  signals.innerHTML = curves.held_out.map((run, i) =>
    `<button type="button" data-signal="${i}">${run.signal}</button>`).join("");
  const show_signal = (index) => {
    const run = curves.held_out[index];
    for (const button of signals.children) {
      button.setAttribute("aria-pressed", String(Number(button.dataset.signal) === index));
    }
    const limit = Math.max(...run.target_rad.map(Math.abs)) > 0.3 ? 0.6 : 0.2;
    const chart = document.querySelector("#test-held-out");
    chart.replaceWith(Object.assign(document.createElement("div"), { className: "chart", id: "test-held-out" }));
    line_chart(document.querySelector("#test-held-out"), {
      series: [
        { name: "Target", x: run.time_s, y: run.target_rad, color: CONTEXT, width: 1.25 },
        { name: "Measured", x: run.time_s, y: run.measured_rad, color: "var(--text)", width: 2.5 },
        { name: "Predicted", x: run.time_s, y: run.predicted_rad, color: ACCENT, dash: "5 3" },
      ],
      x_domain: [0, 3], y_domain: [-1.1 * limit, 1.1 * limit], x_ticks: [0, 1, 2, 3], y_ticks: [-limit, 0, limit],
      x_title: "Time (s) →", y_title: "↑ Position (rad)", x_unit: "s", y_unit: "rad", height: 320,
      label: `Measured and predicted position, ${run.signal}`,
    });
  };
  signals.addEventListener("click", (event) => {
    const index = event.target.closest("[data-signal]")?.dataset.signal;
    if (index != null) show_signal(Number(index));
  });
  show_signal(0);
}

export function testing_html(a) {
  const t = a.test;
  const { detailed, training } = t.model;
  const datasheet = a.reflected_inertia_kgcm2 * 1e-4;
  const ringing_hz = t.ringing_natural_frequency_hz;
  const conditions = [
    ["Sample", t.sample],
    ["Date", t.date],
    ["Firmware", t.firmware],
    ["Supply", `${t.supply_v} V`],
    ["Motor temperature", `${t.max_temperature_c} °C or less`],
    [`Winding, ${t.tuned ? "fitted" : "measured by the motor"}`, `${t.resistance_ohm} Ω, ${t.inductance_mh} mH`],
    ...(t.tuned ? [
      ["Factory default current gains", `kp ${t.factory.kp}, ki ${t.factory.ki}, filter ${t.factory.filter}`],
      ["Tuned current gains", `kp ${t.tuned.kp}, ki ${t.tuned.ki}, filter ${t.tuned.filter}`],
    ] : [["Current-loop bandwidth", `${t.current_bandwidth_hz} Hz, as stored in the motor`]]),
  ];
  const model_rows = [
    ["Armature (kg·m²)", datasheet.toFixed(5), detailed.armature_kgm2.toFixed(5), training.armature_kgm2.toFixed(5)],
    ["Friction loss (N·m)", "—", detailed.friction_nm, training.friction_nm],
    ["Damping (N·m·s/rad)", "—", detailed.damping_nms, training.damping_nms],
    ["Torque scale", "—", detailed.torque_scale, "1 (fixed)"],
    ["Delay (ms)", "—", detailed.delay_ms, "0 (fixed)"],
  ];
  return `<section class="section outlined" id="testing">
    <div class="container">
      <h2 class="section-title">In-house testing.</h2>
      <p class="section-lede">Measured on our own bench, not taken from the datasheet. Every motor we test
        gets the same procedure, so you can compare the results.</p>

      ${headline_tiles_html(a)}

      ${t.tuned ? `<h3 class="test-title">Current loop</h3>
      <div class="insight-grid">
        ${step_panel_html(t)}
        <div class="panel">
          ${panel_title_html("Overshoot by bandwidth",
            `We raise the current-loop bandwidth step by step. The test ends when the overshoot passes 15% or the noise
              rises by half.`,
            `Shorter bars are better. Blue is the bandwidth we chose for the position-loop tests and the recordings.
              Orange is too fast.`)}
          <div class="chart" id="test-overshoot"></div>
        </div>
      </div>` : ""}

      <h3 class="test-title">Position loop</h3>
      <div class="insight-grid">
        <div class="panel">
          ${panel_title_html("Which gains stay quiet",
            `${t.tuned ? "With the tuned current gains, the" : "The"} motor holds its position while we apply short
              torque pulses of up to ${t.max_pulse_nm} N·m. We raise kP and kD until it rings, kD reaches the highest
              value that it accepts, or the natural frequency reaches ${MAX_NATURAL_FREQUENCY_HZ} Hz.`,
            `Use gains near the blue dots and stay away from the crosses. Labels show the natural frequency that the
              gains give.`)}
          <ul class="legend"><li><svg width="14" height="14"><circle class="mark-quiet" cx="7" cy="7" r="5.5"/></svg>
            Quiet</li><li><svg width="14" height="14"><path class="mark-rings" d="M2,2l10,10m0,-10l-10,10"/></svg>
            Rings</li></ul>
          <div class="chart" id="test-gain-map"></div>
        </div>
        <div class="panel">
          ${panel_title_html("Torque after a pulse",
            `The torque that the motor reports after a torque pulse of <span id="test-pulse-size"></span> N·m, which
              lasts 20 ms.`,
            `A quiet motor settles soon after the pulse. A ringing motor oscillates more and more, until the test stops
              it.`)}
          <h4>${t.quiet_natural_frequency_hz} Hz natural frequency, quiet</h4>
          <div class="chart" id="test-pulse-quiet"></div>
          ${ringing_hz ? `<h4>${ringing_hz} Hz natural frequency, rings</h4>
            <div class="chart" id="test-pulse-rings"></div>` : ""}
        </div>
      </div>
      ${kd_callout_html(t)}

      <h3 class="test-title">System identification</h3>
      <div class="panel">
        ${panel_title_html("Load arm",
          `A 300 mm arm swings known weights. We fit the model on three loads and lock it. Then we mount the fourth
            load.`,
          `Labels are grams on each tip. The fourth load shows whether the model also works for a load that the fit did
            not use.`)}
        ${loads_html(a)}
      </div>
      <div class="insight-grid" style="margin-top: 24px">
        ${held_out_panel_html(t)}
        <div class="panel">
          ${panel_title_html("Prediction error",
            `RMS difference between the predicted and the measured position on the fourth load, in mrad.`,
            `Shorter bars are better. The motor itself repeats within ${t.repeatability_mrad.join(" to ")} mrad, so no
              model can be much better than that.`)}
          ${legend_html(MODELS)}
          <div class="chart" id="test-error" style="margin-top: 12px"></div>
        </div>
      </div>
      <div class="table-wrap test-table"><table class="spec-table">
        <thead><tr><th>Model parameter</th><th>Datasheet</th><th>Fitted, 1 ms model</th>
          <th>Fitted, 5 ms training model</th></tr></thead>
        <tbody>${model_rows.map((row) => `<tr>${row.map((v) => `<td>${v}</td>`).join("")}</tr>`).join("")}</tbody>
      </table></div>
      <p class="chart-note">Use the 1 ms values to describe the motor. The 5 ms values also absorb the error of the
        longer time step, so use them only in a simulation with that step.${t.model_note ? ` ${t.model_note}` : ""}</p>

      <h3 class="test-title">How we tested</h3>
      <dl class="test-conditions">
        ${conditions.map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join("")}
      </dl>
      ${t.tuned ? `<p class="chart-note">We did not test a second unit, a hot motor, long runs, or the tuned gains on a
        robot. The current steps use the D axis, which makes no torque. The motor reports its current every 0.4 ms, so a
        short peak can be higher than the chart shows.</p>
      <details class="test-data"><summary>Current-loop values</summary>
        <div class="table-wrap" id="test-ladder"></div></details>`
      : `<p class="chart-note">We did not test a second unit, a hot motor, long runs, or the motor on a robot. We did
        not measure or tune its current loop.</p>`}
    </div>
  </section>`;
}

function render_current_loop(t, curves) {
  render_step_response(t, curves);

  bar_chart(document.querySelector("#test-overshoot"), {
    rows: curves.current_ladder.map((r) => ({
      label: `${r.bandwidth_hz} Hz`,
      bars: [{
        name: "overshoot", value: r.overshoot * 100, text: `${Math.round(r.overshoot * 100)}%`,
        color: r.overshoot > 0.15 ? WARNING : r.bandwidth_hz === t.tuned.bandwidth_hz ? ACCENT : CONTEXT,
      }],
    })),
    max: 30, limit: { value: 15, text: "Limit 15%" }, label: "Current overshoot for each bandwidth",
  });

  document.querySelector("#test-ladder").innerHTML = `<table class="spec-table"><thead><tr><th>Bandwidth (Hz)</th>
    <th>kp</th><th>ki</th><th>Filter</th><th>90% rise (ms)</th><th>Overshoot</th>
    <th>Noise against 50 Hz</th></tr></thead>
    <tbody>${curves.current_ladder.map((r) => `<tr><td>${r.bandwidth_hz}</td><td>${r.kp}</td><td>${r.ki}</td>
      <td>${r.filter}</td><td>${r.rise_ms.toFixed(1)}</td><td>${Math.round(r.overshoot * 100)}%</td>
      <td>${r.noise_ratio.toFixed(2)}×</td></tr>`).join("")}</tbody></table>`;
}

export function render_testing(a, curves) {
  if (a.test.tuned) render_current_loop(a.test, curves);

  gain_map(document.querySelector("#test-gain-map"), curves.position_points);

  document.querySelector("#test-pulse-size").textContent = curves.pulse_traces[0].pulse_nm;
  const torque_limit = Math.max(6, ...curves.pulse_traces.flatMap((trace) => trace.torque_nm.map(Math.abs)));
  const pulse_charts = [["#test-pulse-quiet", ACCENT], ["#test-pulse-rings", WARNING]];
  for (const [i, trace] of curves.pulse_traces.entries()) {
    const [id, color] = pulse_charts[i];
    line_chart(document.querySelector(id), {
      series: [{ name: "Torque", x: trace.time_ms, y: trace.torque_nm, color, width: 1.5 }],
      x_domain: [-20, 120], y_domain: [-torque_limit, torque_limit], x_ticks: [0, 40, 80, 120], y_ticks: [-5, 0, 5],
      x_title: "Time after the pulse starts (ms) →", y_title: "↑ Torque (N·m)", x_unit: "ms", y_unit: "N·m",
      height: 176, label: `Torque after a pulse at ${trace.natural_frequency_hz} Hz natural frequency`,
    });
  }

  render_held_out(curves);

  bar_chart(document.querySelector("#test-error"), {
    rows: curves.held_out.map((run) => ({
      label: run.signal,
      bars: MODELS.map((m) => ({
        name: m.name, value: run.error_mrad[m.id], text: run.error_mrad[m.id].toFixed(1), color: m.color,
      })),
    })),
    max: Math.max(14, ...curves.held_out.flatMap((run) => Object.values(run.error_mrad))),
    label: "Prediction error for each test signal and model",
  });
}
