// Starts Medimo, and the staff side with it. Next.js would believe any address a visitor claims to come
// from, so this server works out the real one and passes it on with a secret only it knows.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import next from 'next';
import { deriveClientIp } from './client-ip.mjs';
import { isStaffPath, proxyToStaff, startStaff } from './staff-proxy.mjs';

const prod = process.argv.includes('--prod');
process.env.NODE_ENV = prod ? 'production' : 'development';
const port = Number.parseInt(process.env.PORT || '3000', 10);
const hops = Number.parseInt(process.env.TRUSTED_PROXY_HOPS || '0', 10);
if (!Number.isInteger(hops) || hops < 0 || hops > 5) throw new Error('TRUSTED_PROXY_HOPS must be 0..5');

const EDGE_TOKEN = randomBytes(32).toString('base64url');
process.env.MEDISLOT_EDGE_TOKEN = EDGE_TOKEN;

const app = next({ dev: !prod, hostname: '127.0.0.1', port });
const handle = app.getRequestHandler();

await app.prepare();
if (process.env.STAFF_ORIGIN && process.env.STAFF_DIR) await startStaff(process.env.STAFF_ORIGIN, process.env.STAFF_DIR);
createServer((req, res) => {
  // Read per request: Next.js loads .env while it prepares.
  const staff = process.env.STAFF_ORIGIN;
  if (staff && isStaffPath(req.url)) return proxyToStaff(staff, req, res);
  const ip = deriveClientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], hops);
  delete req.headers['x-medislot-client-ip'];
  delete req.headers['x-medislot-edge'];
  if (hops === 0) delete req.headers['x-forwarded-for'];
  req.headers['x-medislot-client-ip'] = ip;
  req.headers['x-medislot-edge'] = EDGE_TOKEN;
  handle(req, res);
}).listen(port, '127.0.0.1', () => {
  console.log(`> MediSlot ready on http://localhost:${port} (${prod ? 'production' : 'development'})`);
});
