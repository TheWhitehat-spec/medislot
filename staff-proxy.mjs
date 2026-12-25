// One address for the whole clinic: staff pages, and a patient's record and bills, come from the Django
// app at STAFF_ORIGIN. Everything else is Medimo. /medimo/sync/, /medimo/busy/ and
// /medimo/referrals/ are left out on purpose: only this app's server calls those, directly.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';

const STAFF_PATH = /^\/(staff|board|manage|reception|admin|visits|bills|appointments|pay|webhooks|logout|static|medimo\/enter)(\/|\?|$)/;

export const isStaffPath = (url) => STAFF_PATH.test(url);

const STAFF_DIR = join(import.meta.dirname, 'staff');

/** Starts the Django app in staff/ along with Medimo, unless it is already running. It stops with Medimo. */
export async function startStaff(origin) {
  const { hostname, port } = new URL(origin);
  const running = await new Promise((done) => {
    const s = connect({ host: hostname, port: Number(port) }, () => done(true)).on('error', () => done(false));
    s.on('connect', () => s.end());
  });
  if (running) return console.log(`> Staff side already running on ${origin}`);
  const python = [join(STAFF_DIR, '.venv/Scripts/python.exe'), join(STAFF_DIR, '.venv/bin/python')].find(existsSync);
  if (!python) return console.error(`> Staff side not started: no .venv in ${STAFF_DIR}`);
  const child = spawn(python, ['manage.py', 'runserver', `${hostname}:${port}`, '--noreload'], { cwd: STAFF_DIR, stdio: 'inherit' });
  child.on('error', (e) => console.error(`> Staff side not started: ${e.message}`));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(0));
  process.on('exit', () => child.kill());
}

export function proxyToStaff(origin, req, res) {
  const target = new URL(origin);
  // The original Host stays, so the staff app's own links and form checks use this address.
  const up = request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: req.headers }, (reply) => {
    res.writeHead(reply.statusCode ?? 502, reply.headers);
    reply.pipe(res);
  });
  up.on('error', () => {
    if (res.headersSent) return res.destroy();
    res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>MediSlot</title><body style="font:18px/1.6 Segoe UI,sans-serif;max-width:34em;margin:15vh auto;padding:0 20px"><h1>This page isn’t available right now</h1><p>The clinic’s staff system is switched off. Please try again in a minute.</p><p><a href="/">Back to MediSlot</a></p></body></html>');
  });
  res.on('close', () => up.destroy());
  req.pipe(up);
}
