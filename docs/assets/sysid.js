// System Identification page: the tested actuators, their results side by side, and the test procedure.

import {
  COMPARE_LIMIT, actuator_url, escape_html, format_number, load_catalog, mount_compare_badge, show_load_error, thumbnail_html,
} from "./catalog.js";
import { bind_help_placement, panel_title_html } from "./panel.js";
import { MODELS, bar_chart, legend_html, loads_html } from "./testing.js";

const TUNED = { name: "Tuned", color: "var(--cat-qdd)" };
const FACTORY = { name: "Factory default", color: "var(--text-3)" };
const MEASURED = { name: "Measured", color: "var(--cat-harmonic)" };
const DATASHEET = { name: "Datasheet", color: "var(--cat-midgear)" };

const armature_kgcm2 = (a) => a.test.model.detailed.armature_kgm2 * 1e4;
// A motor that never rang may stay quiet at higher values.
const quiet_text = ({ ringing_natural_frequency_hz: ringing, quiet_natural_frequency_hz: quiet }) =>
  `${ringing == null ? "≥" : ""}${quiet} Hz`;

const CHARTS = [
  {
    id: "rise", title: "Current rise time", legend: [TUNED, FACTORY], includes: ({ test }) => test.tuned,
    method: "Time to 90% of a current step on the D axis, with our tuned gains and with the factory default gains.",
    reading: `Shorter bars are better. With the factory default gains, the torque arrives 10 to 80 ms late. The
      tuned values are upper limits, because the motor reports its current too slowly to show the exact time. We
      did not measure the current loop of the Damiao motors.`,
    bars: ({ test }) => [
      { ...TUNED, value: test.tuned.rise_ms, text: `≤${test.tuned.rise_ms} ms` },
      { ...FACTORY, value: test.factory.rise_ms, text: `${test.factory.rise_ms} ms` },
    ],
  },
  {
    id: "armature", title: "Reflected inertia (armature)", legend: [MEASURED, DATASHEET],
    method: `Rotor inertia as the output sees it through the gearbox, in kg·cm². Measured is the 1 ms model that we fitted
      on three loads.`,
    reading: "A large difference between the bars means that a simulation with the datasheet value is wrong.",
    bars: (a) => [
      { ...MEASURED, value: armature_kgcm2(a), text: format_number(armature_kgcm2(a)) },
      { ...DATASHEET, value: a.reflected_inertia_kgcm2, text: format_number(a.reflected_inertia_kgcm2) },
    ],
  },
  {
    id: "quiet", title: "Highest quiet natural frequency",
    method: `We raise kP and kD under short torque pulses until the motor rings, reaches its highest gain, or reaches
      80 Hz. RobStride motors use the tuned current gains.`,
    reading: `Longer bars are better, because the joint can be stiffer without ringing. A value with ≥ belongs to a
      motor that did not ring. The Damiao motors accept only kD 5 or less, which ends the test early.`,
    bars: ({ test }) => [{ ...TUNED, value: test.quiet_natural_frequency_hz, text: quiet_text(test) }],
  },
  {
    id: "error", title: "Model error on an unseen load", legend: MODELS,
    method: `RMS difference between the predicted and the measured position, in mrad, on a fourth load that the fit did not
      use.`,
    reading: "Shorter bars are better. A fitted model must beat the model with datasheet values.",
    bars: ({ test }) => MODELS.map(({ id, name, color }) => {
      const value = test.held_out_error_mrad[id];
      return { name, color, value, text: format_number(value) };
    }),
  },
];

function card(a) {
  const { test } = a;
  const { detailed } = test.model;
  const stats = [
    ...(test.tuned ? [["Current rise time, tuned", `≤${test.tuned.rise_ms} ms`]] : []),
    ["Highest quiet natural frequency", quiet_text(test)],
    ["Reflected inertia (armature)", `${format_number(armature_kgcm2(a))} kg·cm²`],
    ["Friction loss", `${format_number(detailed.friction_nm)} N·m`],
    ["Model error", `${format_number(test.held_out_error_mrad.detailed)} mrad`],
  ];
  return `<article class="arch-card">
    <div class="arch-media">${thumbnail_html(a, { scale_cue: false })}</div>
    <h3>${escape_html(a.name)}</h3>
    <p class="ratio">${escape_html(a.vendor)} · ${format_number(a.peak_torque_nm)} N·m peak</p>
    <ul class="arch-stats">
      ${stats.map(([label, value]) => `<li><span>${label}</span><strong>${value}</strong></li>`).join("")}
    </ul>
    <a class="button" href="${actuator_url(a)}#testing">See results</a>
  </article>`;
}

function render(catalog) {
  const tested = catalog.actuators.filter((a) => a.test).sort((a, b) => a.peak_torque_nm - b.peak_torque_nm);
  document.querySelector("#tested-grid").innerHTML = tested.map(card).join("");
  const compared = tested.slice(0, COMPARE_LIMIT).map((a) => a.id);
  document.querySelector("#compare-tested").href = `compare.html?ids=${compared.join(",")}`;

  document.querySelector("#result-grid").innerHTML = CHARTS.map((chart) => `<div class="panel">
    ${panel_title_html(chart.title, chart.method, chart.reading)}
    ${chart.legend ? legend_html(chart.legend) : ""}
    <div class="chart" id="result-${chart.id}"></div></div>`).join("");
  for (const { id, title, bars, includes = () => true } of CHARTS) {
    const rows = tested.filter(includes).map((a) => ({ label: escape_html(a.name), bars: bars(a) }));
    const max = Math.max(...rows.flatMap((row) => row.bars.map((bar) => bar.value)));
    bar_chart(document.querySelector(`#result-${id}`), { rows, max, label: `${title} of each tested actuator` });
  }

  const [example] = tested;
  document.querySelector("#load-panel").innerHTML = `${panel_title_html("Load arm",
    "A 300 mm arm swings known weights. We fit the model on three loads and lock it. Then we mount the fourth load.",
    `Labels are grams on each tip. The fourth load shows whether the model also works for a load that the fit did not
      use. Motors with more reflected inertia get heavier loads.`)}
    ${loads_html(example)}`;
}

try {
  const catalog = await load_catalog();
  mount_compare_badge();
  render(catalog);
  bind_help_placement();
} catch (error) {
  show_load_error(error);
  throw error;
}
