import { handle, json } from './_lib/http.js';
import { clearCookie } from './_lib/auth.js';

export const POST = handle(async () => json(200, { ok: true }, { 'set-cookie': clearCookie }));
