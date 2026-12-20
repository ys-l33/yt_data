import { handle, json } from './_lib/http.js';
import { requireUser } from './_lib/auth.js';

export const GET = handle(async request => json(200, { user: await requireUser(request, { ai: false }) }));
