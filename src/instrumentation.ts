// Runs once when the server starts: refuses unsafe settings, then keeps the staff side up to date.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { assertStartupSafety } = await import('./server/env');
    assertStartupSafety();
    const { startStaffSync } = await import('./server/staff/sync');
    startStaffSync();
  }
}
