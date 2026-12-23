// Keeps the [data-live] part of a screen up to date, unless someone is typing in it.
const live = document.querySelector('[data-live]');
const busy = () => document.hidden || [...live.querySelectorAll('input:not([type=hidden]), textarea, select')]
  .some((box) => box === document.activeElement || (box.value !== box.defaultValue && box.tagName !== 'SELECT'));

// The hidden form token differs on every load, so leave it out when comparing.
const content = (node) => node.innerHTML.replace(/<input[^>]*csrfmiddlewaretoken[^>]*>/g, '');
let shown = live && content(live);

async function refresh() {
  if (busy()) return;
  try {
    const reply = await fetch(location.href, { credentials: 'same-origin' });
    if (reply.redirected) return location.reload(); // logged out
    if (!reply.ok) return;
    const fresh = new DOMParser().parseFromString(await reply.text(), 'text/html').querySelector('[data-live]');
    if (!fresh) return location.reload(); // the page has moved on, such as a record that was just opened
    if (busy() || content(fresh) === shown) return; // unchanged: do not pull a button from under a click
    shown = content(fresh);
    live.replaceChildren(...fresh.childNodes);
  } catch { /* offline for a moment: try again next time */ }
}

if (live) {
  setInterval(refresh, 5000);
  document.addEventListener('visibilitychange', refresh); // straight away on coming back to the tab
}
