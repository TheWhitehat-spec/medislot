// "Add another" for the medicine (rx) and lab test (lab) rows.
for (const button of document.querySelectorAll('[data-add]')) {
  const prefix = button.dataset.add;
  const list = document.getElementById(`${prefix}-list`);
  const total = document.getElementById(`id_${prefix}-TOTAL_FORMS`);
  const blank = document.getElementById(`${prefix}-blank`);
  button.addEventListener('click', () => {
    list.insertAdjacentHTML('beforeend', blank.innerHTML.replaceAll('__prefix__', String(Number(total.value))));
    total.value = Number(total.value) + 1;
    list.lastElementChild.querySelector('select, input:not([type=hidden])').focus();
  });
}
