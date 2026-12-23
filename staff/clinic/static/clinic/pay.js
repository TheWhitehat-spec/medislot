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
