/**
 * One-time: let the clinic's Google account (a free Gmail works) create Meet
 * meetings for the API. Prints GOOGLE_OAUTH_REFRESH_TOKEN for your .env.
 *
 *   npm run google:connect
 *
 * Needs GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in .env (an OAuth
 * client of type "Desktop app"). Sign in with the clinic account, not your own.
 */
import 'dotenv/config';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { GOOGLE_SCOPES, TOKEN_URL } from '../src/modules/video/google.constants.js';

const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in .env first (README: "Video visits").');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname !== '/callback') {
    res.writeHead(404).end();
    return;
  }
  const done = (message: string) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(message);
    server.close();
  };
  if (url.searchParams.get('state') !== state) return done('State did not match. Run the command again.');
  const code = url.searchParams.get('code');
  if (!code) return done(`Google said: ${url.searchParams.get('error') ?? 'no code'}. Run the command again.`);

  const tokenRes = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }),
  });
  const json = (await tokenRes.json()) as { refresh_token?: string; scope?: string; error?: string; error_description?: string };
  if (!json.refresh_token) {
    console.error('No refresh token:', json.error ?? '', json.error_description ?? '');
    return done('Something went wrong. See the terminal.');
  }
  if (!json.scope?.includes('calendar.events')) {
    console.error('Calendar access was not granted. Run again and tick the calendar permission.');
    return done('Calendar access was not granted. See the terminal.');
  }
  console.log('\nConnected. Put this line in the API .env (keep it secret):\n');
  console.log(`GOOGLE_OAUTH_REFRESH_TOKEN=${json.refresh_token}\n`);
  console.log('Then set VIDEO_PROVIDER=google_meet and restart the API.');
  done('Connected. You can close this tab and go back to the terminal.');
});

let redirectUri = '';
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address() as { port: number };
  redirectUri = `http://127.0.0.1:${port}/callback`;
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    // offline + consent: Google returns a refresh token
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  console.log('Open this link and sign in with the clinic’s Google account:\n');
  console.log(auth.toString());
});
