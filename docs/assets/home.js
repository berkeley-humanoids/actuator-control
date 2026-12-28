// Home page: actuator types, the trend-based selector with its fits, and one tested actuator as an example.

import {
  CATEGORIES, TILES, actuator_url, bind_compare_checkboxes, card_html, escape_html, format_number, load_catalog,
  mount_compare_badge, mount_compare_tray, show_load_error, thumbnail_html, tiles_html, trend_envelope,
  trend_gear_ratio, trend_mass_kg,
} from "./catalog.js";
import { bind_help_placement, panel_title_html } from "./panel.js";
import { legend_html, render_scatter } from "./scatter.js";
import {
  headline_tiles_html, held_out_panel_html, load_test_curves, render_held_out, render_step_response, step_panel_html,
} from "./testing.js";

const RPM_TO_RAD_S = (2 * Math.PI) / 60;
const MATCHES_SHOWN = 5;
const FEATURED_SHOWN = 8;
const EXAMPLE_ID = "rs02";

// Errors are the typical leave-one-out errors of Table I in the Draft paper.
const FITS = [
  {
    id: "mass", title: "Mass", x: "peak_torque", y: "mass", parts: 103, error: 1.28,
    reading: "Mass grows more slowly than torque: twice the torque costs about 59% more mass.",
  },
  {
    id: "gear", title: "Gear ratio", x: "no_load_speed", y: "gear_ratio", parts: 103, error: 1.33,
    reading: "A slower joint uses a higher gear ratio. The speed that you enter sets the ratio.",
  },
  {
    id: "volume", title: "Volume", x: "fitted_volume", y: "volume", parts: 103, error: 1.3,
    reading: `The trend uses torque and gear ratio, so the horizontal axis is its result. Points on the line have
      exactly the volume that the trend expects.`,
  },
  {
    id: "inertia", title: "Rotor inertia", x: "outer_diameter", y: "rotor_inertia", parts: 88, error: 1.56,
    reading: "Rotor inertia grows with the fourth power of the diameter. This is the least certain of the four fits.",
  },
];

// ── Actuator types ────────────────────────────────────────────────────────────

/** Tested actuators first, then others spread evenly over the peak torque range. */
function featured(members) {
  const tested = members.filter((a) => a.test);
  const others = members
    .filter((a) => !a.test && a.media.thumbnail)
    .sort((a, b) => a.peak_torque_nm - b.peak_torque_nm);
  const count = Math.min(others.length, FEATURED_SHOWN - tested.length);
  const spread = Array.from({ length: count }, (_, i) => others[Math.floor(((i + 0.5) * others.length) / count)]);
  return [...tested, ...spread];
}

function select_type(catalog, id) {
  const tile = TILES.find((t) => t.id === id);
  for (const button of document.querySelectorAll("[data-tile]")) {
    button.setAttribute("aria-pressed", String(button.dataset.tile === id));
  }
  document.querySelector("#featured").innerHTML =
    featured(catalog.actuators.filter(tile.filter)).map(card_html).join("");
  document.querySelector("#view-all").href = `catalog.html${tile.query}`;
}

function render_types(catalog) {
  const vendors = new Set(catalog.actuators.map((a) => a.vendor)).size;
  document.querySelector("#home-count").textContent =
    `${catalog.actuators.length} joint modules from ${vendors} vendors.`;
  const strip = document.querySelector("#category-strip");
  strip.innerHTML = tiles_html(catalog.actuators);
  strip.addEventListener("click", (event) => {
    const id = event.target.closest("[data-tile]")?.dataset.tile;
    if (id) select_type(catalog, id);
  });
  bind_compare_checkboxes(document.querySelector("#featured"));
  select_type(catalog, "all");
}

// ── Fitted from the library ───────────────────────────────────────────────────

/** The rows that the trends were fitted to. */
function fitted_rows(catalog) {
  return catalog.actuators.filter((a) => a.fitted && a.gear_ratio);
}

function build_fits(catalog) {
  document.querySelector("#fit-legend").innerHTML = legend_html(fitted_rows(catalog), true);
  document.querySelector("#fit-grid").innerHTML = FITS.map((fit) => `<div class="panel">
    ${panel_title_html(fit.title,
      `Each point is one of the ${fit.parts} geared actuators that the Draft paper fitted, at its datasheet values. Both
        axes are logarithmic.`,
      `${fit.reading} A typical part is within a factor of ${fit.error} of the line. The ring is your joint.`)}
    <div class="chart" id="fit-${fit.id}"></div></div>`).join("");
}

/** Draw the fits. `estimates` holds the point of the joint on each one, or is null without a valid input. */
function render_fits(catalog, estimates) {
  for (const { id, x, y } of FITS) {
    render_scatter(document.querySelector(`#fit-${id}`), {
      actuators: fitted_rows(catalog), x, y, trends: catalog.trends, trend_label: false, aspect: 0.6,
      marker: estimates && { ...estimates[id], label: "Your joint" },
    });
  }
}

function closest_category(gear_ratio) {
  if (gear_ratio <= 10) return "QDD";
  return gear_ratio < 50 ? "MidGear" : "Harmonic";
}

function tile(label, value, unit, note = "") {
  return `<li class="stat-tile"><p class="label">${label}</p><div class="value">${value}<small>${unit}</small></div>
    ${note ? `<p class="note">${note}</p>` : ""}</li>`;
}

function render_sizer(catalog) {
  const torque = parseFloat(document.querySelector("#sizer-torque").value);
  const speed_rpm = parseFloat(document.querySelector("#sizer-speed").value);
  if (!(torque > 0 && speed_rpm > 0)) {
    document.querySelector("#sizer-tiles").innerHTML = "";
    document.querySelector("#sizer-matches").innerHTML = `<p class="muted">Enter a positive torque and speed.</p>`;
    render_fits(catalog, null);
    return;
  }

  const speed_rad_s = speed_rpm * RPM_TO_RAD_S;
  const gear_ratio = trend_gear_ratio(catalog.trends, speed_rad_s);
  const envelope = trend_envelope(catalog.trends, torque, gear_ratio);
  const mass = trend_mass_kg(catalog.trends, torque);
  const category = closest_category(gear_ratio);
  document.querySelector("#sizer-tiles").innerHTML = [
    tile("Gear ratio", format_number(gear_ratio), ":1", `Closest category: ${CATEGORIES[category].name}`),
    tile("Mass", format_number(mass), "kg"),
    tile("Peak power", format_number((torque * speed_rad_s) / 4), "W", "τ·ω/4"),
    tile("Diameter", format_number(envelope.outer_diameter_mm), "mm"),
    tile("Length", format_number(envelope.length_mm), "mm"),
    tile("Reflected inertia", format_number(envelope.reflected_inertia_kgcm2), "kg·cm²"),
  ].join("");
  render_fits(catalog, {
    mass: { x: torque, y: mass },
    gear: { x: speed_rpm, y: gear_ratio },
    volume: { x: envelope.volume_cm3, y: envelope.volume_cm3 },
    inertia: { x: envelope.outer_diameter_mm, y: envelope.rotor_inertia_kgcm2 },
  });

  const matches = catalog.actuators
    .filter((a) => a.peak_torque_nm >= torque && a.no_load_speed_rpm >= speed_rpm)
    .sort((a, b) => a.mass_kg - b.mass_kg);
  const link = `catalog.html?peak_torque_min=${torque}&no_load_speed_min=${speed_rpm}&sort=mass-asc`;
  const list = matches.slice(0, MATCHES_SHOWN).map((a) => `<li class="cat-${a.category}"><a href="${actuator_url(a)}">
      <span class="thumb">${thumbnail_html(a, { scale_cue: false })}</span>
      <span><strong>${escape_html(a.name)}</strong>
        <small>${escape_html(a.vendor)} · ${CATEGORIES[a.category].short}</small></span>
      <span class="figure">${format_number(a.peak_torque_nm)} N·m · ${format_number(a.no_load_speed_rpm)} rpm
        <span class="mass">${format_number(a.mass_kg)} kg</span></span>
    </a></li>`);
  document.querySelector("#sizer-matches").innerHTML = matches.length
    ? `<h3>${matches.length} ${matches.length === 1 ? "actuator meets" : "actuators meet"} both numbers.</h3>
       <p>The lightest ${Math.min(MATCHES_SHOWN, matches.length)}, from the whole library:</p>
       <ul class="match-list">${list.join("")}</ul>
       <a class="button button-secondary" href="${link}">See all matches</a>`
    : `<h3>No cataloged actuator meets both numbers.</h3>
       <p>Lower the speed and add an external reduction, or split the load over two actuators.</p>
       <a class="button button-secondary" href="catalog.html?peak_torque_min=${torque}&sort=mass-asc">
         Actuators with enough torque</a>`;
}

// ── Tested in-house ───────────────────────────────────────────────────────────

async function render_example(catalog) {
  const a = catalog.by_id.get(EXAMPLE_ID);
  const curves = await load_test_curves(a.id);
  const tested = catalog.actuators.filter((other) => other.test);
  document.querySelector("#tested-body").innerHTML = `
    <h2 class="section-title">Tested in-house.</h2>
    <p class="section-lede">A datasheet does not say how a motor behaves in simulation or on a robot. We put selected
      actuators on our own bench, tune them, and fit a model to each one. We tested ${tested.length} so far and will add
      more.</p>
    <div class="example-head">
      <img class="art" src="assets/test-rig/${a.id}_200-200.png" alt="${escape_html(a.name)} on the bench with a load arm">
      <div><p class="eyebrow">Example</p><h3>${escape_html(a.vendor)} ${escape_html(a.name)}</h3>
        <a class="link-arrow" href="${actuator_url(a)}#testing">See all results of this motor</a></div>
    </div>
    ${headline_tiles_html(a)}
    <div class="insight-grid" style="margin-top: 24px">${held_out_panel_html(a.test)}${step_panel_html(a.test)}</div>
    <p class="view-all"><a class="button button-large" href="sysid.html">View All Tests</a></p>`;
  render_held_out(curves);
  render_step_response(a.test, curves);
}

// Links from before the catalog had its own page carry its filters.
if (location.search) location.replace(`catalog.html${location.search}`);

try {
  const catalog = await load_catalog();
  mount_compare_badge();
  mount_compare_tray(catalog);
  render_types(catalog);
  build_fits(catalog);
  render_sizer(catalog);
  const form = document.querySelector("#sizer-form");
  form.addEventListener("input", () => render_sizer(catalog));
  form.addEventListener("submit", (event) => event.preventDefault());
  await render_example(catalog);
  bind_help_placement();
  // The browser looked for the target before the page had content.
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
} catch (error) {
  show_load_error(error);
  throw error;
}
