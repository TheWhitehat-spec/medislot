// Runs once when the server starts: refuse to boot with unsafe configuration (DESIGN §8.1, §14, M5).
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { assertStartupSafety } = await import('./server/env');
    assertStartupSafety();
    const { startStaffSync } = await import('./server/staff/sync');
    startStaffSync();
  }
}
