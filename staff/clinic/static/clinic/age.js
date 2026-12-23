const dob = document.getElementById('id_dob');
const age = document.getElementById('age');
function showAge() {
  const [y, m, d] = dob.value.split('-').map(Number);
  const now = new Date();
  let years = now.getFullYear() - y;
  if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) years -= 1;
  age.textContent = dob.value && years >= 0 && years <= 120 ? years : '–';
}
dob.addEventListener('input', showAge);
showAge();
