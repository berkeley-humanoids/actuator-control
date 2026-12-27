// Card titles with a help button, shared by the sections of the actuator page.

/** Card title. The help button shows how the chart is made and how to read it. */
export function panel_title_html(title, method, reading) {
  const id = `help-${title.toLowerCase().replaceAll(" ", "-")}`;
  return `<div class="panel-title"><h3>${title}</h3>
    <span class="help"><button type="button" aria-label="About this chart" aria-describedby="${id}">?</button>
      <span class="help-text" role="tooltip" id="${id}"><strong>How it works</strong>${method}
        <strong>How to read it</strong>${reading}</span></span></div>`;
}

/** Open each help text above its title to keep the chart visible, unless the sticky navigation would cover it. */
export function bind_help_placement() {
  for (const help of document.querySelectorAll(".help")) {
    const place = () => {
      const nav_bottom = document.querySelector(".local-nav").getBoundingClientRect().bottom;
      const room = help.getBoundingClientRect().top - nav_bottom;
      help.classList.toggle("is-below", room < help.querySelector(".help-text").offsetHeight + 10);
    };
    help.addEventListener("pointerenter", place);
    help.addEventListener("focusin", place);
  }
}
