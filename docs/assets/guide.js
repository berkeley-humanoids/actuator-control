// Guide page: medians of each category.

import {
  CATEGORIES, CATEGORY_ORDER, format_number, load_catalog, median, mount_compare_badge, show_load_error,
  thumbnail_html, typical_actuator,
} from "./catalog.js";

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
      <a class="button" href="catalog.html?category=${category}">Browse ${CATEGORIES[category].short}</a>
    </article>`;
  });
  document.querySelector("#arch-grid").innerHTML = cards.join("");
}

try {
  const catalog = await load_catalog();
  mount_compare_badge();
  render_architectures(catalog);
} catch (error) {
  show_load_error(error);
  throw error;
}
