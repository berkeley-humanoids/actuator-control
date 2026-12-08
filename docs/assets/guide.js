// Guide page: per-category medians and the trend-based sizing calculator.

import {
  CATEGORIES, CATEGORY_ORDER, actuator_url, escape_html, format_number, load_catalog, median, mount_compare_badge,
  show_load_error, thumbnail_html, trend_envelope, trend_gear_ratio, trend_mass_kg, typical_actuator,
} from "./catalog.js";

const RPM_TO_RAD_S = (2 * Math.PI) / 60;
const MATCHES_SHOWN = 5;

function render_architectures(catalog) {
  const cards = CATEGORY_ORDER.map((category) => {
    const members = catalog.actuators.filter((a) => a.category === category);
    const torques = members.map((a) => a.peak_torque_nm);
    const stats = [
      ["Actuators", members.length],
      ["Peak torque", `${format_number(Math.min(...torques))}–${format_number(Math.max(...torques))} N·m`],
      ["No-load speed", `${format_number(median(members.map((a) => a.no_load_speed_rpm)))} rpm`],
      ["Torque density", `${format_number(median(members.map((a) => a.torque_density)))} N·m/kg`],
      ["Power density", `${format_number(median(members.map((a) => a.power_density)))} W/kg`],
      ["Length to diameter", format_number(median(members.map((a) => a.aspect_ratio)))],
    ];
    return `<article class="arch-card cat-${category}">
      <div class="arch-media">${thumbnail_html(typical_actuator(members), { scale_cue: false })}</div>
      <h3>${CATEGORIES[category].name}</h3>
      <p class="ratio">${CATEGORIES[category].reduction} reduction</p>
      <p class="arch-text">${CATEGORIES[category].summary}</p>
      <ul class="arch-stats">
        ${stats.map(([label, value]) => `<li><span>${label}</span><strong>${value}</strong></li>`).join("")}
      </ul>
      <a class="button" href="./?category=${category}">Browse ${CATEGORIES[category].short}</a>
    </article>`;
  });
  document.querySelector("#arch-grid").innerHTML = cards.join("");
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
    return;
  }

  const speed_rad_s = speed_rpm * RPM_TO_RAD_S;
  const gear_ratio = trend_gear_ratio(catalog.trends, speed_rad_s);
  const envelope = trend_envelope(catalog.trends, torque, gear_ratio);
  const category = closest_category(gear_ratio);
  document.querySelector("#sizer-tiles").innerHTML = [
    tile("Gear ratio", format_number(gear_ratio), ":1", `Closest category: ${CATEGORIES[category].name}`),
    tile("Mass", format_number(trend_mass_kg(catalog.trends, torque)), "kg"),
    tile("Peak power", format_number((torque * speed_rad_s) / 4), "W", "τ·ω/4"),
    tile("Diameter", format_number(envelope.outer_diameter_mm), "mm"),
    tile("Length", format_number(envelope.length_mm), "mm"),
    tile("Reflected inertia", format_number(envelope.reflected_inertia_kgcm2), "kg·cm²"),
  ].join("");

  const matches = catalog.actuators
    .filter((a) => a.peak_torque_nm >= torque && a.no_load_speed_rpm >= speed_rpm)
    .sort((a, b) => a.mass_kg - b.mass_kg);
  const link = `./?peak_torque_min=${torque}&no_load_speed_min=${speed_rpm}&sort=mass-asc`;
  const list = matches.slice(0, MATCHES_SHOWN).map((a) => `<li class="cat-${a.category}"><a href="${actuator_url(a)}">
      <span class="thumb">${thumbnail_html(a, { scale_cue: false })}</span>
      <span><strong>${escape_html(a.name)}</strong>
        <small>${escape_html(a.vendor)} · ${CATEGORIES[a.category].short}</small></span>
      <span class="figure">${format_number(a.peak_torque_nm)} N·m · ${format_number(a.no_load_speed_rpm)} rpm
        <span class="mass">${format_number(a.mass_kg)} kg</span></span>
    </a></li>`);
  document.querySelector("#sizer-matches").innerHTML = matches.length
    ? `<h3>${matches.length} ${matches.length === 1 ? "actuator meets" : "actuators meet"} both numbers.</h3>
       <p>The lightest ${Math.min(MATCHES_SHOWN, matches.length)}, from the whole catalog:</p>
       <ul class="match-list">${list.join("")}</ul>
       <a class="button button-secondary" href="${link}">See all matches</a>`
    : `<h3>No cataloged actuator meets both numbers.</h3>
       <p>Lower the speed and add an external reduction, or split the load over two actuators.</p>
       <a class="button button-secondary" href="./?peak_torque_min=${torque}&sort=mass-asc">
         Actuators with enough torque</a>`;
}

try {
  const catalog = await load_catalog();
  mount_compare_badge();
  render_architectures(catalog);
  render_sizer(catalog);
  const form = document.querySelector("#sizer-form");
  form.addEventListener("input", () => render_sizer(catalog));
  form.addEventListener("submit", (event) => event.preventDefault());
} catch (error) {
  show_load_error(error);
  throw error;
}
