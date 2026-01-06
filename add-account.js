#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import http from 'http';
import { google } from 'googleapis';
import open from 'open';

const CONFIG_DIR = path.join(process.env.HOME, '.gmail-mcp');
const ACCOUNTS_DIR = path.join(CONFIG_DIR, 'accounts');
const OAUTH_PATH = path.join(CONFIG_DIR, 'gcp-oauth.keys.json');

// Ensure accounts directory exists
if (!fs.existsSync(ACCOUNTS_DIR)) {
    fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });
}

// Load OAuth credentials
if (!fs.existsSync(OAUTH_PATH)) {
    console.error('Error: OAuth keys file not found at', OAUTH_PATH);
    process.exit(1);
}

const oauthKeys = JSON.parse(fs.readFileSync(OAUTH_PATH, 'utf8'));
const { client_id, client_secret, redirect_uris } = oauthKeys.installed || oauthKeys.web || {};

if (!client_id || client_secret) {
    console.log('Using OAuth credentials from:', OAUTH_PATH);
}

const oauth2Client = new google.auth.OAuth2(
    client_id,
    client_secret,
    'http://localhost:3000/oauth2callback'
);

const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: [
        'https://www.googleapis.com/auth/gmail.modify',
        'https://www.googleapis.com/auth/gmail.settings.basic'
    ],
});

console.log('Please visit this URL to authenticate:', authUrl);
console.log('\nOAuth uruchomiony - sprawdź przeglądarkę!');

// Start local server
const server = http.createServer(async (req, res) => {
    if (!req.url?.startsWith('/oauth2callback')) {
        res.writeHead(404);
        res.end('Not found');
        return;
    }

    const url = new URL(req.url, 'http://localhost:3000');
    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');

    if (error) {
        console.error('OAuth error:', error);
        res.writeHead(400);
        res.end(`Authentication failed: ${error}`);
        server.close();
        process.exit(1);
        return;
    }

    if (!code) {
        res.writeHead(400);
        res.end('No code provided');
        return;
    }

    try {
        const { tokens } = await oauth2Client.getToken(code);
        oauth2Client.setCredentials(tokens);

        // Get email address
        const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
        const profile = await gmail.users.getProfile({ userId: 'me' });
        const email = profile.data.emailAddress;

        console.log('\nAuthenticated as:', email);

        // Save credentials
        const sanitizedEmail = email.replace(/[@.]/g, '_');
        const credPath = path.join(ACCOUNTS_DIR, `${sanitizedEmail}.json`);
        fs.writeFileSync(credPath, JSON.stringify(tokens, null, 2));
        console.log('Credentials saved to:', credPath);

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`
            <html>
                <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                    <h1>Authentication Successful!</h1>
                    <p>Account: ${email}</p>
                    <p>You can close this window.</p>
                </body>
            </html>
        `);

        server.close();
        console.log('\nDone! You can restart Claude Code to use the new account.');
        process.exit(0);
    } catch (err) {
        console.error('Server error:', err);
        res.writeHead(500);
        res.end('Authentication failed: ' + err.message);
        server.close();
        process.exit(1);
    }
});

server.listen(3000, () => {
    console.log('Waiting for OAuth callback on port 3000...');
    open(authUrl);
});
