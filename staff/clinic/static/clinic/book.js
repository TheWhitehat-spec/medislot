const form = document.getElementById('booking');
if (form) {
  const box = document.getElementById('slots');
  const hint = document.getElementById('slot-hint');
  let wanted = form.dataset.start.slice(0, 5);
  let latest = 0;

  async function loadSlots() {
    const doctor = form.elements.doctor.value;
    const date = form.elements.date.value;
    if (!doctor || !date) return;
    const request = ++latest; // ignore replies that arrive out of order
    box.replaceChildren();
    hint.textContent = 'Checking free times…';
    try {
      const response = await fetch(`${form.dataset.slots}?${new URLSearchParams({ doctor, date })}`);
      if (!response.ok) throw new Error(response.status);
      const { slots } = await response.json();
      if (request !== latest) return;
      for (const slot of slots) {
        const label = document.createElement('label');
        label.className = 'choice';
        const input = Object.assign(document.createElement('input'), {
          type: 'radio', name: 'start', value: slot.value, required: true,
          disabled: slot.state !== 'free', checked: slot.state === 'free' && slot.value === wanted,
        });
        const text = document.createElement('span');
        text.textContent = slot.label;
        label.append(input, text);
        box.append(label);
      }
      hint.textContent = slots.some((s) => s.state === 'free')
        ? 'Crossed-out times are taken or past. Lunch break is 1 PM to 2 PM.'
        : 'No free times left on this day. Try another day or doctor.';
    } catch {
      if (request === latest) hint.textContent = 'Could not load times. Check your connection and choose the day again.';
    }
  }
  form.addEventListener('change', (event) => {
    if (event.target.name === 'start') wanted = event.target.value;
    if (['doctor', 'date'].includes(event.target.name)) loadSlots();
  });
  loadSlots();
}
