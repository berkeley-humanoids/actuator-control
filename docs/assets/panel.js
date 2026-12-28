// Help buttons and card titles, shared by all pages.

/** Round button that shows `content` on hover or focus. */
export function help_html(id, label, content) {
  return `<span class="help"><button type="button" aria-label="${label}" aria-describedby="${id}">?</button>
    <span class="help-text" role="tooltip" id="${id}">${content}</span></span>`;
}

/** Card title. The help button shows how the chart is made and how to read it. */
export function panel_title_html(title, method, reading) {
  const id = `help-${title.toLowerCase().replaceAll(" ", "-")}`;
  const content = `<strong>How it works</strong>${method}<strong>How to read it</strong>${reading}`;
  return `<div class="panel-title"><h3>${title}</h3>${help_html(id, "About this chart", content)}</div>`;
}

/** Open each help text above its button to keep the card visible, unless the sticky navigation would cover it. */
export function bind_help_placement() {
  for (const help of document.querySelectorAll(".help")) {
    const place = () => {
      const nav = document.querySelector(".local-nav, .filter-bar") ?? document.querySelector(".global-nav");
      const nav_bottom = nav.getBoundingClientRect().bottom;
      const room = help.getBoundingClientRect().top - nav_bottom;
      help.classList.toggle("is-below", room < help.querySelector(".help-text").offsetHeight + 10);
    };
    help.addEventListener("pointerenter", place);
    help.addEventListener("focusin", place);
  }
}
