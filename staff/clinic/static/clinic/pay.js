const countdown = document.getElementById('countdown');
if (countdown) {
  const end = Date.now() + Number(countdown.dataset.seconds) * 1000;
  const tick = () => {
    const left = Math.max(0, Math.round((end - Date.now()) / 1000));
    countdown.textContent = left
      ? `Slot held for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
      : 'The hold on this slot has ended. Please book again.';
    if (left) return;
    clearInterval(timer);
    document.querySelectorAll('main button:not(.link)').forEach((b) => { b.disabled = true; });
  };
  const timer = setInterval(tick, 1000);
  tick();
}

const payButton = document.getElementById('pay');
if (payButton) {
  const error = document.getElementById('pay-error');
  payButton.addEventListener('click', () => {
    error.textContent = '';
    if (!window.Razorpay) {
      error.textContent = 'The payment window could not load. Check your connection and refresh this page.';
      return;
    }
    const options = JSON.parse(document.getElementById('checkout').textContent);
    const checkout = new window.Razorpay(options);
    checkout.on('payment.failed', (reply) => { error.textContent = reply.error.description; });
    checkout.open();
  });
}
