const error = document.getElementById('pay-error');
document.getElementById('pay').addEventListener('click', () => {
  error.textContent = '';
  if (!window.Razorpay) {
    error.textContent = 'The payment window could not load. Check your connection and refresh this page.';
    return;
  }
  const checkout = new window.Razorpay(JSON.parse(document.getElementById('checkout').textContent));
  checkout.on('payment.failed', (reply) => { error.textContent = reply.error.description; });
  checkout.open();
});
