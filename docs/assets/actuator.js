// Product page: one actuator's specs, its place in the catalog, and similar parts.

import {
  CATEGORIES, METRIC, actuator_svg, bind_compare_checkboxes, cad_link, card_html, compare_ids, describe, escape_html,
  format_metric, format_number, format_size, load_catalog, mount_compare_badge, mount_compare_tray, show_load_error,
  toggle_compare, trend_mass_kg, trend_speed_rad_s,
} from "./catalog.js";
import { bind_help_placement, help_html, panel_title_html } from "./panel.js";
import { legend_html, render_scatter } from "./scatter.js";
import { load_test_curves, render_testing, testing_html } from "./testing.js";

const STRIP_METRICS = ["peak_torque", "no_load_speed", "torque_density", "power_density", "reflected_inertia"];
const RPM_TO_RAD_S = (2 * Math.PI) / 60;

function value_html(metric, a) {
  const value = METRIC[metric].value(a);
  if (value == null) return "—";
  if (METRIC[metric].unit === ":1") return `${format_number(value)}:1`;
  return `${format_number(value)}<small>${METRIC[metric].unit}</small>`;
}

function host_name(url) {
  return new URL(url).hostname.replace(/^www\./, "");
}

/** Render of the vendor's STEP model and the dimension drawing, with a toggle when there is a render. */
function media_html(a) {
  const drawing = actuator_svg(a, { scale_cue: false, dimensions: true });
  if (!a.media.thumbnail) return `<div class="pdp-media">${drawing}</div>`;
  const source = a.media.step_page_url ?? a.media.step_url;
  const credit = `Rendered from the <a href="${escape_html(source)}" rel="noopener">STEP model</a> on ` +
    escape_html(host_name(source));
  const sibling = a.media.step_match === "family"
    ? `<p class="pdp-media-note">The model is of a sibling part.</p>`
    : "";
  return `<div class="pdp-media" data-media-view="model">
    <img class="art" src="${escape_html(a.media.thumbnail)}" alt="${escape_html(a.name)}" style="--fit: 0.9">
    ${drawing}
    <div class="segmented pdp-media-toggle" role="group" aria-label="Image">
      <button type="button" data-media="model" aria-pressed="true">Model</button>
      <button type="button" data-media="drawing" aria-pressed="false">Dimensions</button>
    </div>
    ${help_html("help-image", "About this image", `<strong>About this image</strong>${credit}.`)}
    ${sibling}
  </div>`;
}

function hero_html(a) {
  const badges = [
    `<span class="badge cat-${a.category}" style="background: var(--bg-alt); color: var(--text)">
      <span class="cat-dot"></span> ${CATEGORIES[a.category].name}</span>`,
    a.fitted ? "" : `<span class="badge badge-new">New</span>`,
    a.driver ? `<span class="badge badge-driver">Works with actuator-control</span>` : "",
    a.test ? `<a class="badge badge-driver" href="#testing">In-house tested</a>` : "",
  ].join("");
  const power_rule = a.peak_power_published ? "published" : "τ·ω/4";
  const driver = a.driver
    ? `<div class="callout">
        <h3>Drive it with actuator-control.</h3>
        <p>This library talks to ${escape_html(a.vendor)} actuators over SocketCAN through <code>${a.driver}</code>.</p>
        <pre><code>from actuator_control import Actuator, ${a.driver}

actuators = {"joint": Actuator(id=1, model="${escape_html(a.driver_model)}")}
bus = ${a.driver}(channel="can0", actuators=actuators)
bus.connect()
bus.enable("joint")
bus.write_mit_control("joint", position=0.0, kp=10.0, kd=1.0)</code></pre>
      </div>`
    : "";
  const status = a.fitted
    ? ""
    : `<div class="callout"><h3>New in the catalog.</h3>
        <p>${escape_html(a.status_note ?? "")}. Its values are datasheet numbers like every other row, but the fitted
        trends on this site do not include it.</p></div>`;

  return `<section class="container outlined" id="overview">
    <ol class="breadcrumb" style="padding-top: 22px">
      <li><a href="catalog.html">Catalog</a></li>
      <li><a href="catalog.html?category=${a.category}">${CATEGORIES[a.category].name}</a></li>
      <li aria-current="page">${escape_html(a.name)}</li>
    </ol>
    <div class="pdp-hero cat-${a.category}">
      ${media_html(a)}
      <div class="pdp-summary">
        <div class="pdp-badges">${badges}</div>
        <p class="eyebrow">${escape_html(a.vendor)}</p>
        <h1>${escape_html(a.name)}</h1>
        <p class="pdp-desc">${escape_html(describe(a))} · ${escape_html(format_size(a))}</p>
        <p class="pdp-figure"><span class="value">${format_number(a.peak_torque_nm)}</span>
          <span class="unit">N·m</span></p>
        <p class="pdp-figure-label">Peak torque at the output</p>
        <dl class="key-specs">
          <div><dt>No-load speed</dt><dd>${format_number(a.no_load_speed_rpm)}<small>rpm</small></dd></div>
          <div><dt>Mass</dt><dd>${format_number(a.mass_kg)}<small>kg</small></dd></div>
          <div><dt>Peak power (${power_rule})</dt><dd>${format_number(a.peak_power_w)}<small>W</small></dd></div>
          <div><dt>Gear ratio</dt><dd>${value_html("gear_ratio", a)}</dd></div>
          <div><dt>Torque density</dt><dd>${value_html("torque_density", a)}</dd></div>
          <div><dt>Reflected inertia</dt><dd>${value_html("reflected_inertia", a)}</dd></div>
        </dl>
        <div class="pdp-actions">
          <button class="button button-large" type="button" data-compare-button>Add to compare</button>
          ${a.source_url ? `<a class="button button-secondary button-large" href="${escape_html(a.source_url)}"
            rel="noopener">View datasheet</a>` : ""}
        </div>
        ${cad_html(a)}
        ${status}
        ${driver}
      </div>
    </div>
  </section>`;
}

function cad_html(a) {
  const cad = cad_link(a);
  if (!cad) return "";
  const detail = cad.detail ? `${escape_html(cad.detail)}. ` : "";
  return `<p class="pdp-cad"><a class="link-arrow" href="${escape_html(cad.href)}" rel="noopener">${cad.label}</a>
    <small>${detail}Hosted by ${escape_html(host_name(cad.href))}.</small></p>`;
}

function ratio_tile(label, ratio, fewer_word, more_word, note) {
  const percent = Math.round(Math.abs(ratio - 1) * 100);
  const value = percent < 3 ? "On trend" : `${percent}%<small>${ratio < 1 ? fewer_word : more_word}</small>`;
  return `<li class="stat-tile"><p class="label">${label}</p><div class="value">${value}</div>
    <p class="note">${note}</p></li>`;
}

function comparison_html(a, catalog) {
  const peers = catalog.actuators.filter((other) => other.category === a.category);
  const trends = catalog.trends;
  const name = CATEGORIES[a.category].name.toLowerCase();

  const tiles = [];
  const mass_trend = trend_mass_kg(trends, a.peak_torque_nm);
  tiles.push(ratio_tile("Mass against the catalog trend", a.mass_kg / mass_trend, "lighter", "heavier",
    `The trend predicts ${format_number(mass_trend)} kg for ${format_number(a.peak_torque_nm)} N·m of peak torque.`));
  if (a.gear_ratio) {
    const speed_trend = trend_speed_rad_s(trends, a.gear_ratio) / RPM_TO_RAD_S;
    tiles.push(ratio_tile("Speed against the catalog trend", a.no_load_speed_rpm / speed_trend, "slower", "faster",
      `The trend predicts ${format_number(speed_trend)} rpm at ${format_number(a.gear_ratio)}:1.`));
  }
  const densities = peers.map((other) => other.torque_density);
  const above = densities.filter((v) => v > a.torque_density).length;
  tiles.push(`<li class="stat-tile"><p class="label">Torque density among ${name} actuators</p>
    <div class="value">#${above + 1}<small>of ${peers.length}</small></div>
    <p class="note">${format_number(a.torque_density)} N·m/kg. The category best is
    ${format_number(Math.max(...densities))} N·m/kg.</p></li>`);

  return `<section class="section outlined" id="comparison">
    <div class="container">
      <h2 class="section-title">How it compares.</h2>
      <p class="section-lede">Compared with the ${peers.length} ${name} actuators in the catalog and the trends
        Draft fitted to its first 114 entries.</p>
      <ul class="stat-tiles">${tiles.join("")}</ul>
      <div class="insight-grid" style="margin-top: 24px">
        <div class="panel">
          ${panel_title_html("Peak torque against mass",
            `Each dot is one actuator in the catalog, with its datasheet values. Both axes are logarithmic.`,
            `Lower and further right is better: more torque for less mass. An actuator below the trend line is lighter
              than usual for its torque.`)}
          ${legend_html(catalog.actuators, false)}
          <div class="chart" id="pdp-chart" style="margin-top: 8px"></div>
        </div>
        <div class="panel cat-${a.category}">
          ${panel_title_html("Within its category",
            `Each gray dot is another ${name} actuator, with its datasheet value on a logarithmic scale.`,
            `The large dot is the ${escape_html(a.name)}. Further right means a higher value. For reflected inertia, a
              lower value is better.`)}
          <ul class="strip-list">${STRIP_METRICS.map((id) => strip_html(a, peers, id)).join("")}</ul>
        </div>
      </div>
    </div>
  </section>`;
}

function strip_html(a, peers, metric_id) {
  const metric = METRIC[metric_id];
  const value = metric.value(a);
  const values = peers.map(metric.value).filter((v) => v != null && v > 0);
  if (value == null || values.length < 3) return "";
  const min = Math.min(...values);
  const max = Math.max(...values);
  const position = (v) => (max === min ? 50 : 4 + (92 * Math.log(v / min)) / Math.log(max / min));
  const above = values.filter((v) => v > value).length;
  const below = values.filter((v) => v < value).length;
  const rank = metric.better === "low"
    ? `Lower than ${Math.round((100 * above) / values.length)}% of the category.`
    : `Higher than ${Math.round((100 * below) / values.length)}% of the category.`;
  const dots = values.map((v) => `<circle class="peer" cx="${position(v)}%" cy="20" r="3.5"/>`).join("");
  return `<li class="strip-row">
    <div><h4>${metric.label}</h4><p>${format_metric(metric, a)}. ${rank}</p></div>
    <div class="strip"><svg aria-hidden="true">
      <line class="track" x1="2%" x2="98%" y1="20" y2="20"/>${dots}
      <circle class="self" cx="${position(value)}%" cy="20" r="7"/>
      <text x="2%" y="38">${format_number(min)}</text>
      <text x="98%" y="38" text-anchor="end">${format_number(max)}</text>
    </svg></div>
  </li>`;
}

function spec(label, value, detail = "") {
  return `<div><dt>${label}</dt><dd>${value}${detail ? `<small>${detail}</small>` : ""}</dd></div>`;
}

function specs_html(a) {
  const published = a.rotor_inertia_published;
  const inertia_detail = published
    ? `Published as ${format_number(published.value)} ${published.unit.replace(".", "·").replace("2", "²")}, ` +
      (published.kind === "output" ? "already reflected to the output; divided by N² here." : "at the motor.")
    : "";
  const host = a.source_url ? host_name(a.source_url) : null;
  const cad = cad_link(a);
  const groups = [
    ["Performance", [
      spec("Peak torque", `${format_number(a.peak_torque_nm)} N·m`, "At the output. Peak, not continuous."),
      spec("No-load speed", `${format_number(a.no_load_speed_rpm)} rpm`,
        `${format_number(a.no_load_speed_rad_s)} rad/s at the output`),
      spec("Peak power", `${format_number(a.peak_power_w)} W`,
        a.peak_power_published ? "Published mechanical peak" : "Envelope τ·ω/4 of a linear torque-speed curve"),
      spec("Torque density", `${format_number(a.torque_density)} N·m/kg`),
      spec("Power density", `${format_number(a.power_density)} W/kg`),
    ]],
    ["Gearing", [
      spec("Architecture", CATEGORIES[a.category].name, `Category reduction ${CATEGORIES[a.category].reduction}`),
      spec("Gear ratio", a.gear_ratio ? `${format_number(a.gear_ratio)}:1` : "Not published"),
    ]],
    ["Size and mass", [
      spec("Mass", `${format_number(a.mass_kg)} kg`, "Whole module: motor, gearbox, driver, encoder, housing"),
      spec("Outer diameter", `${format_number(a.outer_diameter_mm)} mm`, "Largest cross-section for a non-round body"),
      spec("Length", `${format_number(a.length_mm)} mm`, "Along the output axis"),
      spec("Length to diameter", format_number(a.aspect_ratio)),
      spec("Envelope volume", `${format_number(a.volume_cm3)} cm³`),
      spec("Effective density", `${format_number(a.effective_density)} kg/m³`, "Mass divided by envelope volume"),
    ]],
    ["Inertia", [
      a.rotor_inertia_kgcm2 == null
        ? spec("Rotor inertia", "Not published")
        : spec("Rotor inertia", `${format_number(a.rotor_inertia_kgcm2)} kg·cm²`, `Motor side. ${inertia_detail}`),
      a.reflected_inertia_kgcm2 == null
        ? spec("Reflected inertia", "—", "Needs rotor inertia and gear ratio")
        : spec("Reflected inertia", `${format_number(a.reflected_inertia_kgcm2)} kg·cm²`,
          "N² × rotor inertia, seen at the output"),
      ...(a.geared_inrunner
        ? [spec("Note", "Geared inrunner", "The published rotor sits behind a large reduction")]
        : []),
    ]],
    ["Control", [
      spec("actuator-control", a.driver ? `<code>${a.driver}</code>` : "Not supported",
        a.driver ? `model="${escape_html(a.driver_model)}"` : "No backend in this library yet"),
    ]],
    ["Source", [
      spec("Vendor", escape_html(a.vendor)),
      spec("Datasheet", host ? `<a href="${escape_html(a.source_url)}" rel="noopener">${escape_html(host)}</a>` : "—"),
      spec("3D model", cad ? `<a href="${escape_html(cad.href)}" rel="noopener">${cad.label}</a>` : "Not found",
        cad?.detail ?? ""),
      spec("Checked against source", a.checked ?? "Not yet"),
      spec("Catalog status", a.fitted ? "In the paper's fitted trends" : "New, added after the paper"),
    ]],
  ];
  const notes = a.notes ? `<p class="tech-notes"><strong>Catalog notes.</strong> ${escape_html(a.notes)}</p>` : "";
  return `<section class="section" id="specs">
    <div class="container">
      <h2 class="section-title">Tech specs.</h2>
      <div class="tech-specs">
        ${groups.map(([title, rows], i) => `<div class="tech-group"><h3>${title}</h3><dl>${rows.join("")}</dl>
          ${i === groups.length - 1 ? notes : ""}</div>`).join("")}
      </div>
    </div>
  </section>`;
}

function similar(a, catalog) {
  const distance = (other) =>
    Math.abs(Math.log(other.peak_torque_nm / a.peak_torque_nm)) +
    0.5 * Math.abs(Math.log(other.no_load_speed_rpm / a.no_load_speed_rpm));
  return catalog.actuators
    .filter((other) => other.category === a.category && other.id !== a.id)
    .sort((x, y) => distance(x) - distance(y))
    .slice(0, 4);
}

function render(a, catalog) {
  document.title = `${a.name} · Actuator DB`;
  document.querySelector('meta[name="description"]').content = `${a.name} by ${a.vendor}: ` +
    `${format_number(a.peak_torque_nm)} N·m peak, ${format_number(a.no_load_speed_rpm)} rpm, ` +
    `${format_number(a.mass_kg)} kg.`;
  document.querySelector("#local-title").textContent = a.name;

  const main = document.querySelector("#product");
  main.innerHTML = hero_html(a) + comparison_html(a, catalog) + (a.test ? testing_html(a) : "") + specs_html(a) +
    `<section class="section" id="similar"><div class="container">
      <h2 class="section-title">Similar actuators.</h2>
      <p class="section-lede">Closest in peak torque and speed within the same category.</p>
      <ul class="product-grid">${similar(a, catalog).map(card_html).join("")}</ul>
    </div></section>`;

  render_scatter(document.querySelector("#pdp-chart"), {
    actuators: catalog.actuators, x: "peak_torque", y: "mass", trends: catalog.trends, highlight_id: a.id, aspect: 0.8,
  });

  bind_help_placement();
  if (a.test) {
    document.querySelector("[data-testing-link]").hidden = false;
    load_test_curves(a.id).then((curves) => render_testing(a, curves));
  }

  const sync_buttons = () => {
    const selected = compare_ids().includes(a.id);
    for (const button of document.querySelectorAll("[data-compare-button]")) {
      button.textContent = selected ? "Remove from compare" : "Add to compare";
      button.classList.toggle("button-quiet", selected);
    }
  };
  for (const button of document.querySelectorAll("[data-compare-button]")) {
    button.addEventListener("click", () => toggle_compare(a.id));
  }
  window.addEventListener("compare-change", sync_buttons);
  sync_buttons();
  bind_compare_checkboxes(document.querySelector("#similar"));
  document.querySelector(".pdp-media-toggle")?.addEventListener("click", (event) => {
    const view = event.target.closest("[data-media]")?.dataset.media;
    if (!view) return;
    document.querySelector(".pdp-media").dataset.mediaView = view;
    for (const button of document.querySelectorAll("[data-media]")) {
      button.setAttribute("aria-pressed", String(button.dataset.media === view));
    }
  });
}

try {
  const catalog = await load_catalog();
  const id = new URLSearchParams(location.search).get("id");
  const actuator = catalog.by_id.get(id);
  mount_compare_badge();
  mount_compare_tray(catalog);
  if (actuator) {
    render(actuator, catalog);
    // The browser looked for the target before the page had content.
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  } else {
    document.querySelector(".local-nav").hidden = true;
    document.querySelector("#product").innerHTML = `<div class="container empty-state"><h2>Actuator not found.</h2>
      <p>No actuator has the id “${escape_html(id ?? "")}”.</p>
      <a class="button" href="catalog.html">Browse the catalog</a></div>`;
  }
} catch (error) {
  show_load_error(error);
  throw error;
}
