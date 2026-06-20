'use strict';

// Config — set these in the Catalyst console → Environment Variables (do NOT hardcode secrets).
// Placeholders shown for sharing; replace with your own credentials in the Catalyst environment.
process.env.ANTHROPIC_API_KEY    = process.env.ANTHROPIC_API_KEY    || "<ANTHROPIC_API_KEY>";
process.env.ZOHO_CLIENT_ID       = process.env.ZOHO_CLIENT_ID       || "<ZOHO_CLIENT_ID>";
process.env.ZOHO_CLIENT_SECRET   = process.env.ZOHO_CLIENT_SECRET   || "<ZOHO_CLIENT_SECRET>";
process.env.ZOHO_REDIRECT_URI    = process.env.ZOHO_REDIRECT_URI    || "https://<your-app>.development.catalystserverless.com/server/email_assistantversiontwo_function/auth/zoho/callback";
process.env.ZOHO_ACCESS_TOKEN    = process.env.ZOHO_ACCESS_TOKEN    || "";
process.env.ZOHO_REFRESH_TOKEN   = process.env.ZOHO_REFRESH_TOKEN   || "";
process.env.ZOHO_ACCOUNT_ID      = process.env.ZOHO_ACCOUNT_ID      || "";
process.env.GOOGLE_CLIENT_ID     = process.env.GOOGLE_CLIENT_ID     || "<GOOGLE_CLIENT_ID>";
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "<GOOGLE_CLIENT_SECRET>";

const express = require('express');
const cors = require('cors');
const Anthropic = require('@anthropic-ai/sdk');
const crypto = require('crypto');
const catalyst = require('zcatalyst-sdk-node');

const app = express();
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '10mb' }));

// Catalyst Data Store helpers
function getCatalystApp(req) {
  try { return catalyst.initialize(req); } catch { return null; }
}

async function saveUserConfig(req, email, config) {
  const catalystApp = getCatalystApp(req);
  if (!catalystApp) return;
  try {
    const ds = catalystApp.datastore();
    const table = ds.table('UserConfig');
    // Check if user exists
    const zcql = catalystApp.zcql();
    const rows = await zcql.executeZCQLQuery(`SELECT ROWID, user_email FROM UserConfig WHERE user_email = '${email.replace(/'/g, "''")}'`);
    if (rows.length > 0) {
      await table.updateRow({ ROWID: rows[0].UserConfig.ROWID, config_data: JSON.stringify(config) });
    } else {
      await table.insertRow({ user_email: email, config_data: JSON.stringify(config) });
    }
  } catch (e) { console.error('saveUserConfig error:', e.message); }
}

async function loadUserConfig(req, email) {
  const catalystApp = getCatalystApp(req);
  if (!catalystApp) return null;
  try {
    const zcql = catalystApp.zcql();
    const rows = await zcql.executeZCQLQuery(`SELECT config_data FROM UserConfig WHERE user_email = '${email.replace(/'/g, "''")}'`);
    if (rows.length > 0) return JSON.parse(rows[0].UserConfig.config_data);
  } catch (e) { console.error('loadUserConfig error:', e.message); }
  return null;
}

// DataStore helpers for key-value storage (sessions, signatures)
// Requires "AppData" table in Catalyst DataStore with columns: data_key (text), data_value (text)
async function dsGet(req, key) {
  try {
    const app = getCatalystApp(req);
    if (!app) return null;
    const zcql = app.zcql();
    const rows = await zcql.executeZCQLQuery(`SELECT data_value FROM AppData WHERE data_key = '${key.replace(/'/g, "''")}'`);
    if (rows.length > 0) return JSON.parse(rows[0].AppData.data_value);
  } catch { }
  return null;
}

async function dsPut(req, key, value) {
  try {
    const app = getCatalystApp(req);
    if (!app) return;
    const ds = app.datastore();
    const table = ds.table('AppData');
    const zcql = app.zcql();
    const rows = await zcql.executeZCQLQuery(`SELECT ROWID FROM AppData WHERE data_key = '${key.replace(/'/g, "''")}'`);
    const val = JSON.stringify(value);
    if (rows.length > 0) {
      await table.updateRow({ ROWID: rows[0].AppData.ROWID, data_value: val });
    } else {
      await table.insertRow({ data_key: key, data_value: val });
    }
  } catch (e) { console.error('dsPut error:', e.message); }
}

async function dsDelete(req, key) {
  try {
    const app = getCatalystApp(req);
    if (!app) return;
    const ds = app.datastore();
    const table = ds.table('AppData');
    const zcql = app.zcql();
    const rows = await zcql.executeZCQLQuery(`SELECT ROWID FROM AppData WHERE data_key = '${key.replace(/'/g, "''")}'`);
    if (rows.length > 0) await table.deleteRow(rows[0].AppData.ROWID);
  } catch {}
}

// Session store — Catalyst DataStore for persistence across cold starts
async function createSession(req, userData) {
  const sid = crypto.randomBytes(32).toString('hex');
  await dsPut(req, 'sess:' + sid, { ...userData, created: Date.now() });
  return sid;
}

async function getSession(req) {
  const sid = req.headers['x-session-id'] || req.query.sid;
  if (!sid) return null;
  return await dsGet(req, 'sess:' + sid);
}

async function updateSession(req, data) {
  const sid = req.headers['x-session-id'] || req.query.sid;
  if (!sid) return;
  const existing = await dsGet(req, 'sess:' + sid);
  if (existing) await dsPut(req, 'sess:' + sid, { ...existing, ...data });
}

// Auth middleware — reads auth data from x-auth header
function requireAuth(req, res, next) {
  const openPaths = ['/auth/zoho', '/auth/zoho/callback', '/auth/status', '/auth/google', '/auth/google/callback', '/health'];
  if (openPaths.some(p => req.path.startsWith(p))) return next();
  const authHeader = req.headers['x-auth'] || req.query.auth;
  if (!authHeader) return res.status(401).json({ error: 'Not authenticated. Please sign in with Zoho.' });
  try {
    const data = JSON.parse(Buffer.from(authHeader, 'base64').toString());
    req.userSession = { accessToken: data.at, refreshToken: data.rt, accountId: data.aid, email: data.email, name: data.name };
    req._origToken = data.at;
  } catch {
    return res.status(401).json({ error: 'Invalid auth data.' });
  }
  // After response, check if token was refreshed and send updated auth
  const origEnd = res.json.bind(res);
  res.json = function(body) {
    if (req.userSession && req._origToken && req.userSession.accessToken !== req._origToken) {
      const newAuth = Buffer.from(JSON.stringify({
        at: req.userSession.accessToken, rt: req.userSession.refreshToken,
        aid: req.userSession.accountId, email: req.userSession.email, name: req.userSession.name
      })).toString('base64');
      res.set('x-auth-refresh', newAuth);
    }
    return origEnd(body);
  };
  next();
}

app.use(requireAuth);

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Signature and config stored in Catalyst DataStore (no /tmp)

const SYSTEM_PROMPT = `You are an email assistant for Alfonso Mendez, President & CEO of Metwall, a demountable wall manufacturer based in Houston, TX.

Given an email subject and body:
1. Detect the sender's language (English or Spanish)
2. Classify priority: "urgent", "follow-up", or "low-priority"
3. Write a professional draft reply that:
   - Uses the ACTUAL sender's name from the email if found, otherwise use "Estimado/a" or "Dear"
   - Is relevant to the ACTUAL content of the email
   - Is signed as "Alfonso Mendez" - NEVER use [Su nombre] or placeholders
   - Matches the sender's language

CRITICAL: Never use placeholder text like [Su nombre], [nombre], María, or any fake names.
Always sign as: Alfonso Mendez | President & CEO | Metwall

Respond ONLY with valid JSON, no code blocks:
{
  "language": "English" | "Spanish",
  "priority": "urgent" | "follow-up" | "low-priority",
  "reason": "<one sentence>",
  "draft_reply": "<full reply signed as Alfonso Mendez>"
}`;

app.post('/triage', async (req, res) => {
  const { subject, body, from: sender, personality } = req.body;
  const autoSenders = ['noreply','no-reply','notification','notifications','mailer','alerts','newsletter','marketing','feedback@service','zoho-','donotreply','auto-confirm'];
  const isAuto = autoSenders.some(k => (sender || '').toLowerCase().includes(k));
  if (isAuto) return res.json({ no_reply: 'This is an automated email — no reply needed.', priority: 'no-reply', draft_reply: '' });

  if (!subject || !body) {
    return res.status(400).json({ error: "Both 'subject' and 'body' fields are required." });
  }

  try {
    const userMessage = `Subject: ${subject}\n\nBody:\n${body}`;
    const response = await client.messages.create({
      model: 'claude-opus-4-6',
      max_tokens: 1024,
      thinking: { type: 'adaptive' },
      system: personality ? personality + '\n\n' + SYSTEM_PROMPT : SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userMessage }],
    });

    const textBlock = response.content.find(b => b.type === 'text');
    if (!textBlock) return res.status(500).json({ error: 'No text response from Claude.' });

    const cleaned = textBlock.text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    const triage = JSON.parse(cleaned);
    const htmlReply = '<div>' + triage.draft_reply.replace(/\n/g, '<br>') + '<br><br><hr><strong>Alfonso Mendez</strong><br>President & CEO | Metwall<br>M (281) 827 3470 | D (346) 406 1330<br>www.metwall.com</div>';
    res.json({ draft_reply: htmlReply });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// --- Zoho OAuth flow ---

app.get('/auth/zoho', (_req, res) => {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.ZOHO_CLIENT_ID,
    scope: 'ZohoMail.messages.All,ZohoMail.accounts.All,ZohoMail.folders.ALL,ZohoCalendar.calendar.ALL,ZohoCalendar.event.ALL',
    redirect_uri: process.env.ZOHO_REDIRECT_URI,
    access_type: 'offline',
    prompt: 'consent',
  });
  res.redirect(`https://accounts.zoho.com/oauth/v2/auth?${params.toString()}`);
});

app.get('/auth/zoho/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).send('Missing code');
  try {
    const tokenRes = await fetch('https://accounts.zoho.com/oauth/v2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: process.env.ZOHO_CLIENT_ID,
        client_secret: process.env.ZOHO_CLIENT_SECRET,
        redirect_uri: process.env.ZOHO_REDIRECT_URI,
      }).toString(),
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) throw new Error('Token error: ' + (tokenData.error || JSON.stringify(tokenData)));

    // Get user's mail account
    const accountRes = await fetch('https://mail.zoho.com/api/accounts', {
      headers: { Authorization: `Zoho-oauthtoken ${tokenData.access_token}` },
    });
    const accountData = await accountRes.json();
    const account = accountData.data?.[0] || {};

    // Encode session data for client storage
    const sessionData = Buffer.from(JSON.stringify({
      at: tokenData.access_token,
      rt: tokenData.refresh_token,
      aid: account.accountId || '',
      email: account.emailAddress || account.primaryEmailAddress || '',
      name: account.displayName || account.accountDisplayName || '',
    })).toString('base64');

    // Redirect to app with session data
    res.redirect('/app/?auth=' + encodeURIComponent(sessionData));
  } catch (error) {
    console.error('OAuth callback error:', error);
    res.status(500).send('Login failed: ' + error.message);
  }
});

app.get('/auth/status', (req, res) => {
  const authHeader = req.headers['x-auth'];
  if (authHeader) {
    try {
      const data = JSON.parse(Buffer.from(authHeader, 'base64').toString());
      return res.json({ authenticated: true, email: data.email, name: data.name });
    } catch {}
  }
  res.json({ authenticated: false });
});

app.get('/auth/logout', async (req, res) => {
  const sid = req.headers['x-session-id'] || req.query.sid;
  if (sid) await dsDelete(req, 'sess:' + sid);
  res.json({ success: true });
});

// --- Zoho Mail helpers ---

let zohoAccessToken = process.env.ZOHO_ACCESS_TOKEN;

function getBearerToken(req) {
  // Use session token first, then header, then env fallback
  if (req.userSession?.accessToken) return req.userSession.accessToken;
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7);
  return zohoAccessToken || null;
}

function getAccountId(req) {
  if (req.userSession?.accountId) return req.userSession.accountId;
  return req.headers['x-account-id'] || process.env.ZOHO_ACCOUNT_ID;
}

// Refresh token for a specific session
async function refreshSessionToken(session) {
  if (!session || !session.refreshToken) return;
  try {
    const r = await fetch('https://accounts.zoho.com/oauth/v2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: session.refreshToken,
        client_id: process.env.ZOHO_CLIENT_ID,
        client_secret: process.env.ZOHO_CLIENT_SECRET,
        grant_type: 'refresh_token',
      }).toString(),
    });
    const d = await r.json();
    if (!d.access_token) { console.error('Token refresh failed:', d); return; }
    session.accessToken = d.access_token;
  } catch (e) { console.error('refreshSessionToken error:', e.message); }
}

async function refreshZohoToken() {
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: process.env.ZOHO_REFRESH_TOKEN,
    client_id: process.env.ZOHO_CLIENT_ID,
    client_secret: process.env.ZOHO_CLIENT_SECRET,
  });
  const res = await fetch('https://accounts.zoho.com/oauth/v2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  if (!res.ok) throw new Error(`Token refresh failed: ${res.status}`);
  const data = await res.json();
  if (!data.access_token) throw new Error(`Token refresh error: ${data.error}`);
  zohoAccessToken = data.access_token;
}

async function zohoFetch(url, token, retried = false, session = null) {
  const activeToken = token ?? zohoAccessToken;
  const res = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${activeToken}` } });
  if (res.status === 401 && !retried) {
    if (session) {
      await refreshSessionToken(session);
      return zohoFetch(url, session.accessToken, true, session);
    } else if (!token) {
      await refreshZohoToken();
      return zohoFetch(url, null, true);
    }
  }
  if (!res.ok) throw new Error(`Zoho API error ${res.status}: ${url}`);
  return res.json();
}

async function zohoDelete(url, token, retried = false, session = null) {
  const activeToken = token ?? zohoAccessToken;
  const res = await fetch(url, { method: 'DELETE', headers: { Authorization: `Zoho-oauthtoken ${activeToken}` } });
  if (res.status === 401 && !retried) {
    if (session) { await refreshSessionToken(session); return zohoDelete(url, session.accessToken, true, session); }
    else if (!token) { await refreshZohoToken(); return zohoDelete(url, null, true); }
  }
  if (!res.ok) throw new Error(`Zoho API error ${res.status}: ${url}`);
  return res.json();
}

async function zohoPut(url, payload, token, retried = false, session = null) {
  const activeToken = token ?? zohoAccessToken;
  const res = await fetch(url, {
    method: 'PUT',
    headers: { Authorization: `Zoho-oauthtoken ${activeToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (res.status === 401 && !retried) {
    if (session) { await refreshSessionToken(session); return zohoPut(url, payload, session.accessToken, true, session); }
    else if (!token) { await refreshZohoToken(); return zohoPut(url, payload, null, true); }
  }
  if (!res.ok) throw new Error(`Zoho API error ${res.status}: ${url}`);
  return res.json();
}

async function zohoPost(url, payload, token, retried = false, session = null) {
  const activeToken = token ?? zohoAccessToken;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Zoho-oauthtoken ${activeToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (res.status === 401 && !retried) {
    if (session) { await refreshSessionToken(session); return zohoPost(url, payload, session.accessToken, true, session); }
    else if (!token) { await refreshZohoToken(); return zohoPost(url, payload, null, true); }
  }
  if (!res.ok) {
    const errorBody = await res.text();
    console.error('Zoho error body:', errorBody);
    console.error('Request sent:', JSON.stringify(payload));
    throw new Error(`Zoho API error ${res.status}: ${url}`);
  }
  return res.json();
}

app.post('/rsvp', async (req, res) => {
  const { rsvpUrl } = req.body;
  if (!rsvpUrl) return res.status(400).json({ error: 'Missing rsvpUrl' });
  try {
    let token = getBearerToken(req);
    let r = await fetch(rsvpUrl, { headers: { Authorization: `Zoho-oauthtoken ${token}` } });
    if (r.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      token = req.userSession.accessToken;
      r = await fetch(rsvpUrl, { headers: { Authorization: `Zoho-oauthtoken ${token}` } });
    }
    if (r.ok) return res.json({ ok: true });
    const r2 = await fetch(rsvpUrl);
    return res.json({ ok: r2.ok, status: r2.status });
  } catch (err) {
    console.error('RSVP error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Paginated fetch — gets all emails from a folder (200 per page)
async function fetchAllFromFolder(accountId, folderId, token, maxPages = 8, session = null) {
  const all = [];
  let start = 0;
  let activeToken = token || zohoAccessToken;
  for (let page = 0; page < maxPages; page++) {
    const url = `https://mail.zoho.com/api/accounts/${accountId}/messages/view?${folderId ? 'folderId=' + folderId + '&' : ''}limit=200&start=${start}&sortorder=false`;
    let r = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${activeToken}` } });
    if (r.status === 401 && session) {
      await refreshSessionToken(session);
      activeToken = session.accessToken;
      r = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${activeToken}` } });
    }
    if (!r.ok) break;
    const d = await r.json();
    const msgs = d.data ?? [];
    all.push(...msgs.map(msg => ({
      id: msg.messageId, subject: msg.subject ?? '', from: msg.fromAddress ?? '',
      sender: msg.sender ?? msg.fromAddress ?? '', summary: msg.summary ?? '',
      receivedTime: msg.receivedTime ?? null, folderId: msg.folderId ?? folderId,
      messageId: msg.messageId, toAddress: msg.toAddress ?? '', ccAddress: msg.ccAddress ?? '', status: msg.status ?? '',
    })));
    if (msgs.length < 200) break; // No more pages
    start += 200;
  }
  return all;
}

app.get('/inbox', async (req, res) => {
  const token = getBearerToken(req);
  const accountId = getAccountId(req);
  if (!accountId) return res.status(500).json({ error: 'ZOHO_ACCOUNT_ID not set' });
  try {
    const emails = await fetchAllFromFolder(accountId, null, token, 2, req.userSession);
    res.json(emails);
  } catch (error) {
    console.error('Error fetching inbox:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/create-draft', async (req, res) => {
  const { fromAddress, toAddress, subject, content } = req.body;
  const token = getBearerToken(req);
  const accountId = getAccountId(req);

  if (!fromAddress || !toAddress || !subject || !content) {
    return res.status(400).json({ error: "Fields 'fromAddress', 'toAddress', 'subject', and 'content' are required." });
  }
  if (!accountId) return res.status(500).json({ error: 'ZOHO_ACCOUNT_ID not set' });

  try {
    const data = await zohoPost(
      `https://mail.zoho.com/api/accounts/${accountId}/messages`,
      { fromAddress, toAddress, subject, content, mailFormat: 'html', mode: 'draft' },
      token, false, req.userSession
    );
    const draftId = data?.data?.messageId ?? data?.data?.id ?? null;
    res.json({ success: true, draftId });
  } catch (error) {
    console.error('Error creating draft:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/message/:folderId/:messageId', async (req, res) => {
  const token = getBearerToken(req);
  const accountId = getAccountId(req);
  if (!accountId) return res.status(500).json({ error: 'ZOHO_ACCOUNT_ID not set' });

  const { folderId, messageId } = req.params;
  try {
    const detail = await zohoFetch(
      `https://mail.zoho.com/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/content`,
      token, false, req.userSession
    );
    let html = detail.data?.content ?? '';
    // Fix relative Zoho image URLs to absolute (loads if user is logged into Zoho Mail)
    html = html.replace(/src=(["'])\/(mail\/ImageDisplay)/g, 'src=$1https://mail.zoho.com/$2');
    // Strip Zoho's native attachment blocks (we render our own with working download/preview)
    html = html.replace(/<div[^>]*class=["'][^"']*zmPAttach[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, '');
    html = html.replace(/<table[^>]*class=["'][^"']*zmAttach[^"']*["'][^>]*>[\s\S]*?<\/table>/gi, '');
    html = html.replace(/<div[^>]*id=["']zmPreviewAttachArea["'][^>]*>[\s\S]*?<\/div>/gi, '');
    const text = html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<img[^>]*>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const d = detail.data || {};
    const hasAttachments = d.hasAttachment === 'true' || d.hasAttachment === true || !!d.hasAttachment;

    let attachments = [];
    // Try attachments embedded in the content response first
    const embeddedAtt = d.attachments || d.attachmentList;
    if (Array.isArray(embeddedAtt) && embeddedAtt.length > 0) {
      attachments = embeddedAtt.map(a => ({
        attachmentId: a.attachmentId || a.id || a.attachId,
        attachmentName: a.attachmentName || a.fileName || a.name,
        attachmentSize: a.attachmentSize || a.size || a.fileSize,
        mimeType: a.mimeType || a.contentType || '',
      }));
    }
    // Always try attachmentinfo endpoint regardless of flag
    if (attachments.length === 0) {
      try {
        const attData = await zohoFetch(
          `https://mail.zoho.com/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/attachmentinfo`,
          token, false, req.userSession
        );
        console.log('[attachmentinfo response]', JSON.stringify(attData).slice(0, 1000));
        const list = attData.data?.attachments || attData.data?.attachmentList || attData.data || [];
        const arr = Array.isArray(list) ? list : (list.attachments || []);
        attachments = arr.map(a => ({
          attachmentId: a.attachmentId || a.id || a.attachId,
          attachmentName: a.attachmentName || a.fileName || a.name,
          attachmentSize: a.attachmentSize || a.size || a.fileSize,
          mimeType: a.mimeType || a.contentType || '',
        }));
      } catch (e) {
        console.log('[attachmentinfo error]', e.message);
      }
    }

    console.log('[message debug] contentKeys:', Object.keys(d).join(','), 'hasAttachments:', hasAttachments, 'attachCount:', attachments.length);

    res.json({ id: messageId, html, text, hasAttachments, attachments, _debug: { keys: Object.keys(d), rawHasAttachment: d.hasAttachment } });
  } catch (error) {
    console.error('Error fetching message:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/attachment/:folderId/:messageId/:attachmentId/:filename?', async (req, res) => {
  const token = getBearerToken(req);
  const accountId = getAccountId(req);
  if (!accountId) return res.status(500).json({ error: 'ZOHO_ACCOUNT_ID not set' });

  const { folderId, messageId, attachmentId } = req.params;
  const reqFilename = req.params.filename ? decodeURIComponent(req.params.filename) : (req.query.fname ? decodeURIComponent(req.query.fname) : null);
  const wantInline = req.query.inline === '1';
  const url = `https://mail.zoho.com/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/attachments/${attachmentId}`;

  async function doFetch(useToken) {
    return fetch(url, {
      headers: {
        'Authorization': `Zoho-oauthtoken ${useToken}`,
        'Accept': 'application/octet-stream',
      }
    });
  }

  try {
    let activeToken = token || (req.userSession?.accessToken) || zohoAccessToken;
    let zohoRes = await doFetch(activeToken);
    console.log('[attachment] status=', zohoRes.status, 'ct=', zohoRes.headers.get('content-type'), 'url=', url);

    if (zohoRes.status === 401) {
      if (req.userSession) {
        await refreshSessionToken(req.userSession);
        activeToken = req.userSession.accessToken;
      } else {
        await refreshZohoToken();
        activeToken = zohoAccessToken;
      }
      zohoRes = await doFetch(activeToken);
      console.log('[attachment retry] status=', zohoRes.status);
    }

    if (!zohoRes.ok) {
      const txt = await zohoRes.text();
      console.error('[attachment fail]', zohoRes.status, txt.slice(0, 500));
      return res.status(zohoRes.status).json({ error: `Zoho ${zohoRes.status}`, detail: txt.slice(0, 500), url });
    }

    const ct = zohoRes.headers.get('content-type') || '';
    const cd = zohoRes.headers.get('content-disposition');

    // Zoho sometimes wraps binary content in JSON with base64
    if (ct.includes('application/json')) {
      const body = await zohoRes.json();
      console.log('[attachment JSON keys]', Object.keys(body || {}), Object.keys(body?.data || {}));
      const data = body.data || body;
      const b64 = data.content || data.attachmentContent || data.fileContent;
      if (b64) {
        const mime = data.mimeType || data.contentType || 'application/octet-stream';
        const name = data.attachmentName || data.fileName || 'attachment';
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Disposition', `inline; filename="${name}"`);
        return res.send(Buffer.from(b64, 'base64'));
      }
      return res.status(500).json({ error: 'Unexpected JSON response from Zoho', body });
    }

    // Determine filename - prefer client-provided, fallback to Zoho's
    let filename = reqFilename;
    if (!filename && cd) {
      const m = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i);
      if (m) filename = decodeURIComponent(m[1]);
    }
    if (!filename) filename = 'attachment';
    // Infer better content type from filename if Zoho returns octet-stream
    let finalCt = ct;
    if (!ct || ct.includes('octet-stream')) {
      const ext = filename.split('.').pop().toLowerCase();
      const mimeMap = { pdf:'application/pdf', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', svg:'image/svg+xml', txt:'text/plain', html:'text/html', csv:'text/csv', json:'application/json' };
      if (mimeMap[ext]) finalCt = mimeMap[ext];
    }
    if (finalCt) res.setHeader('Content-Type', finalCt);
    const safeFilename = filename.replace(/"/g, '');
    const disposition = wantInline ? 'inline' : 'attachment';
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeFilename}"; filename*=UTF-8''${encodeURIComponent(safeFilename)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const buffer = await zohoRes.arrayBuffer();
    res.send(Buffer.from(buffer));
  } catch (error) {
    console.error("Error downloading attachment:", error);
    res.status(500).json({ error: error.message });
  }
});

// Proxy Zoho inline images
app.get('/zoho-image', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const { path } = req.query;
  if (!path) return res.status(400).send('Missing path');
  try {
    const url = 'https://mail.zoho.com' + decodeURIComponent(path);
    let r = await fetch(url, {
      headers: { Authorization: `Zoho-oauthtoken ${token}`, Cookie: `ZM_AUTH_TOKEN=${token}` },
    });
    if (r.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      token = req.userSession.accessToken;
      r = await fetch(url, {
        headers: { Authorization: `Zoho-oauthtoken ${token}`, Cookie: `ZM_AUTH_TOKEN=${token}` },
      });
    }
    if (!r.ok) return res.status(r.status).send('Image not found');
    const contentType = r.headers.get('content-type') || 'image/png';
    res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    const buffer = await r.arrayBuffer();
    res.send(Buffer.from(buffer));
  } catch (e) {
    res.status(500).send('Error loading image');
  }
});

// Calendar — fetch events from Zoho Calendar
app.get('/calendar/events', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const { from, to } = req.query;
  try {
    // Get calendars list
    let r = await fetch('https://calendar.zoho.com/api/v1/calendars', {
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });
    if (r.status === 401) {
      if (req.userSession) {
        await refreshSessionToken(req.userSession);
        token = req.userSession.accessToken;
      } else {
        await refreshZohoToken();
        token = zohoAccessToken;
      }
      r = await fetch('https://calendar.zoho.com/api/v1/calendars', {
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
      });
    }
    const cals = await r.json();
    const calList = cals.calendars || [];
    // Fetch events from all calendars
    const allEvents = [];
    for (const cal of calList) {
      try {
        const rangeParam = from && to ? `?range=${encodeURIComponent(JSON.stringify({ start: from, end: to }))}` : '';
        const er = await fetch(`https://calendar.zoho.com/api/v1/calendars/${cal.uid}/events${rangeParam}`, {
          headers: { Authorization: `Zoho-oauthtoken ${token}` },
        });
        if (er.ok) {
          const ed = await er.json();
          (ed.events || []).forEach(e => {
            allEvents.push({
              id: e.uid,
              title: e.title || '(No title)',
              start: e.dateandtime?.start || '',
              end: e.dateandtime?.end || '',
              allDay: e.dateandtime?.allday === 'true',
              calendar: cal.name,
              color: cal.color || '#1a73e8',
              location: e.location || '',
              description: e.description || '',
            });
          });
        }
      } catch (e) { /* skip failed calendar */ }
    }
    allEvents.sort((a, b) => new Date(a.start) - new Date(b.start));
    res.json(allEvents);
  } catch (error) {
    console.error('Calendar error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Create calendar event
app.post('/calendar/events', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const { title, start, end, location, description, allDay, calendarUid, participants, recurrence, reminder, isPrivate, busyStatus, url } = req.body;
  if (!title) return res.status(400).json({ error: 'Title required' });
  try {
    let uid = calendarUid;
    if (!uid) {
      let cr = await fetch('https://calendar.zoho.com/api/v1/calendars', {
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
      });
      if (cr.status === 401 && req.userSession) {
        await refreshSessionToken(req.userSession);
        token = req.userSession.accessToken;
        cr = await fetch('https://calendar.zoho.com/api/v1/calendars', {
          headers: { Authorization: `Zoho-oauthtoken ${token}` },
        });
      }
      const cd = await cr.json();
      uid = (cd.calendars || []).find(c => c.isdefault)?.uid || (cd.calendars || [])[0]?.uid;
    }
    if (!uid) throw new Error('No calendar found');
    const eventdata = {
      title,
      dateandtime: { start: start || '', end: end || '', timezone: 'America/Chicago' },
      location: location || '',
      description: description || '',
    };
    if (allDay) eventdata.dateandtime.allday = 'true';
    if (participants && participants.length) eventdata.participants = participants.map(e => ({ email: e, type: 'required' }));
    if (recurrence) eventdata.recurrence = [recurrence];
    if (reminder) eventdata.reminders = [{ minutes: String(reminder), action: 'popup' }];
    if (isPrivate) eventdata.isprivate = 'true';
    if (busyStatus) eventdata.transparency = busyStatus;
    if (url) eventdata.url = url;
    let r = await fetch(`https://calendar.zoho.com/api/v1/calendars/${uid}/events`, {
      method: 'POST',
      headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventdata }),
    });
    if (r.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      token = req.userSession.accessToken;
      r = await fetch(`https://calendar.zoho.com/api/v1/calendars/${uid}/events`, {
        method: 'POST',
        headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventdata }),
      });
    }
    const d = await r.json();
    if (d.events) res.json({ success: true, event: d.events[0] });
    else res.status(r.status).json(d);
  } catch (e) {
    console.error('Create event error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Update calendar event
app.put('/calendar/events/:eventId', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const { eventId } = req.params;
  const { title, start, end, location, description, allDay, calendarUid, participants, recurrence, reminder, isPrivate, busyStatus, url } = req.body;
  try {
    let uid = calendarUid;
    if (!uid) {
      let cr = await fetch('https://calendar.zoho.com/api/v1/calendars', {
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
      });
      if (cr.status === 401 && req.userSession) {
        await refreshSessionToken(req.userSession);
        token = req.userSession.accessToken;
        cr = await fetch('https://calendar.zoho.com/api/v1/calendars', {
          headers: { Authorization: `Zoho-oauthtoken ${token}` },
        });
      }
      const cd = await cr.json();
      uid = (cd.calendars || []).find(c => c.isdefault)?.uid || (cd.calendars || [])[0]?.uid;
    }
    const eventdata = { title };
    if (start || end) eventdata.dateandtime = { start: start || '', end: end || '', timezone: 'America/Chicago' };
    if (allDay && eventdata.dateandtime) eventdata.dateandtime.allday = 'true';
    if (location !== undefined) eventdata.location = location;
    if (description !== undefined) eventdata.description = description;
    if (participants && participants.length) eventdata.participants = participants.map(e => ({ email: e, type: 'required' }));
    if (recurrence) eventdata.recurrence = [recurrence];
    if (reminder !== undefined) eventdata.reminders = [{ minutes: String(reminder), action: 'popup' }];
    if (isPrivate !== undefined) eventdata.isprivate = isPrivate ? 'true' : 'false';
    if (busyStatus) eventdata.transparency = busyStatus;
    if (url !== undefined) eventdata.url = url;
    let r = await fetch(`https://calendar.zoho.com/api/v1/calendars/${uid}/events/${eventId}`, {
      method: 'PUT',
      headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventdata }),
    });
    if (r.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      token = req.userSession.accessToken;
      r = await fetch(`https://calendar.zoho.com/api/v1/calendars/${uid}/events/${eventId}`, {
        method: 'PUT',
        headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventdata }),
      });
    }
    const d = await r.json();
    res.json({ success: true, data: d });
  } catch (e) {
    console.error('Update event error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Delete calendar event
app.delete('/calendar/events/:eventId', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const { eventId } = req.params;
  const { calendarUid } = req.query;
  try {
    let uid = calendarUid;
    if (!uid) {
      let cr = await fetch('https://calendar.zoho.com/api/v1/calendars', {
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
      });
      if (cr.status === 401 && req.userSession) {
        await refreshSessionToken(req.userSession);
        token = req.userSession.accessToken;
        cr = await fetch('https://calendar.zoho.com/api/v1/calendars', {
          headers: { Authorization: `Zoho-oauthtoken ${token}` },
        });
      }
      const cd = await cr.json();
      uid = (cd.calendars || []).find(c => c.isdefault)?.uid || (cd.calendars || [])[0]?.uid;
    }
    let r = await fetch(`https://calendar.zoho.com/api/v1/calendars/${uid}/events/${eventId}`, {
      method: 'DELETE',
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });
    if (r.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      token = req.userSession.accessToken;
      r = await fetch(`https://calendar.zoho.com/api/v1/calendars/${uid}/events/${eventId}`, {
        method: 'DELETE',
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
      });
    }
    res.json({ success: true });
  } catch (e) {
    console.error('Delete event error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Google OAuth for Contacts
let googleAccessToken = null;
let googleRefreshToken = null;

const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || 'https://emailassistantversiontwo-919781692.development.catalystserverless.com/server/email_assistantversiontwo_function/auth/google/callback';

app.get('/auth/google', (req, res) => {
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_REDIRECT_URI,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/contacts.readonly',
    access_type: 'offline',
    prompt: 'consent',
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

// Debug endpoint - shows the exact redirect URI being sent to Google
app.get('/auth/google/debug', (req, res) => {
  res.send(`<html><body style="font-family:system-ui;padding:40px;max-width:800px;margin:auto;">
    <h2>Google OAuth Debug Info</h2>
    <p><b>Add this EXACT URL</b> to Google Cloud Console → Credentials → your OAuth Client → Authorized redirect URIs:</p>
    <div style="background:#f5f5f5;padding:16px;border-radius:8px;font-family:monospace;font-size:14px;word-break:break-all;border:1px solid #ddd;">${GOOGLE_REDIRECT_URI}</div>
    <p><button onclick="navigator.clipboard.writeText('${GOOGLE_REDIRECT_URI}');this.textContent='Copied!';" style="padding:10px 20px;font-size:14px;border-radius:6px;border:none;background:#1a73e8;color:white;cursor:pointer;margin-top:8px;">Copy URL</button></p>
    <hr/>
    <p><b>Client ID present:</b> ${process.env.GOOGLE_CLIENT_ID ? 'Yes (' + process.env.GOOGLE_CLIENT_ID.slice(0,20) + '...)' : 'NO - missing!'}</p>
    <p><b>Client Secret present:</b> ${process.env.GOOGLE_CLIENT_SECRET ? 'Yes' : 'NO - missing!'}</p>
    <p><b>Env var GOOGLE_REDIRECT_URI:</b> ${process.env.GOOGLE_REDIRECT_URI || '(not set, using hardcoded fallback)'}</p>
    <hr/>
    <p>After adding the URL above to Google Cloud Console, wait ~1 minute then <a href="/server/email_assistantversiontwo_function/auth/google">try connecting again</a>.</p>
  </body></html>`);
});

app.get('/auth/google/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).send('Missing code');
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: GOOGLE_REDIRECT_URI,
        grant_type: 'authorization_code',
      }).toString(),
    });
    const d = await r.json();
    if (d.access_token) {
      googleAccessToken = d.access_token;
      if (d.refresh_token) googleRefreshToken = d.refresh_token;
      // Persist to datastore so tokens survive cold starts
      await dsPut(req, 'google:tokens', { at: googleAccessToken, rt: googleRefreshToken });
      res.send('<html><body><h2>Google Connected!</h2><p>You can close this window.</p><script>window.close();</script></body></html>');
    } else {
      res.status(400).json(d);
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

async function loadGoogleTokens(req) {
  if (googleAccessToken && googleRefreshToken) return;
  const stored = await dsGet(req, 'google:tokens');
  if (stored) {
    googleAccessToken = googleAccessToken || stored.at;
    googleRefreshToken = googleRefreshToken || stored.rt;
  }
}

async function refreshGoogleToken(req) {
  if (!googleRefreshToken) return;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: googleRefreshToken,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      grant_type: 'refresh_token',
    }).toString(),
  });
  const d = await r.json();
  if (d.access_token) {
    googleAccessToken = d.access_token;
    await dsPut(req, 'google:tokens', { at: googleAccessToken, rt: googleRefreshToken });
  }
}

app.get('/google/contacts', async (req, res) => {
  await loadGoogleTokens(req);
  if (!googleAccessToken) return res.status(401).json({ error: 'Not connected to Google. Visit /auth/google first.' });
  try {
    let r = await fetch('https://people.googleapis.com/v1/people/me/connections?personFields=names,emailAddresses,organizations,phoneNumbers,photos,addresses,birthdays,urls,biographies,nicknames,occupations&pageSize=1000&sortOrder=LAST_NAME_ASCENDING', {
      headers: { Authorization: `Bearer ${googleAccessToken}` },
    });
    if (r.status === 401) {
      await refreshGoogleToken(req);
      r = await fetch('https://people.googleapis.com/v1/people/me/connections?personFields=names,emailAddresses,organizations,phoneNumbers,photos,addresses,birthdays,urls,biographies,nicknames,occupations&pageSize=1000&sortOrder=LAST_NAME_ASCENDING', {
        headers: { Authorization: `Bearer ${googleAccessToken}` },
      });
    }
    const d = await r.json();
    const contacts = (d.connections || []).filter(c => c.emailAddresses?.length).map(c => ({
      name: c.names?.[0]?.displayName || '',
      firstName: c.names?.[0]?.givenName || '',
      lastName: c.names?.[0]?.familyName || '',
      nickname: c.nicknames?.[0]?.value || '',
      email: c.emailAddresses?.[0]?.value || '',
      emails: (c.emailAddresses || []).map(e => ({ value: e.value, type: e.type || 'other' })),
      phone: c.phoneNumbers?.[0]?.value || '',
      phones: (c.phoneNumbers || []).map(p => ({ value: p.value, type: p.type || 'other' })),
      company: c.organizations?.[0]?.name || '',
      jobTitle: c.organizations?.[0]?.title || '',
      department: c.organizations?.[0]?.department || '',
      photo: c.photos?.[0]?.url || '',
      addresses: (c.addresses || []).map(a => ({ formatted: a.formattedValue || '', type: a.type || 'other' })),
      birthday: c.birthdays?.[0]?.date ? `${c.birthdays[0].date.month}/${c.birthdays[0].date.day}${c.birthdays[0].date.year ? '/' + c.birthdays[0].date.year : ''}` : '',
      urls: (c.urls || []).map(u => u.value),
      bio: c.biographies?.[0]?.value || '',
      occupation: c.occupations?.[0]?.value || '',
      source: 'google',
    }));
    res.json(contacts);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/google/status', async (req, res) => {
  await loadGoogleTokens(req);
  res.json({ connected: !!googleAccessToken });
});

app.get('/contacts', async (req, res) => {
  const token = getBearerToken(req);
  const accountId = getAccountId(req);
  if (!accountId) return res.status(500).json({ error: 'ZOHO_ACCOUNT_ID not set' });

  try {
    const data = await zohoFetch(`https://mail.zoho.com/api/accounts/${accountId}/contacts`, token, false, req.userSession);
    const contacts = (data.data ?? []).map(c => ({
      name: c.fullName ?? c.firstName ?? '',
      email: c.email ?? '',
      company: c.company ?? '',
    }));
    res.json(contacts);
  } catch (error) {
    console.error('Error fetching contacts:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/auth', (req, res) => {
  const { password } = req.body;
  if (password && password === process.env.APP_PASSWORD) {
    return res.json({ token: 'valid' });
  }
  return res.status(401).json({ error: 'wrong' });
});

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.get('/debug/folders', async (req, res) => {
  try {
    let token = getBearerToken(req) || zohoAccessToken;
    const accountId = getAccountId(req);
    let r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders`, {
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });
    if (r.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      token = req.userSession.accessToken;
      r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders`, {
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
      });
    }
    const d = await r.json();
    res.json(d);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/message/:folderId/:messageId/spam', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  const { folderId, messageId } = req.params;
  try {
    // Find the Spam folder ID
    const folders = await getFolders(token, accountId, req.userSession);
    const spamFolder = folders.find(f => (f.folderType || '').toLowerCase() === 'spam' || (f.folderName || '').toLowerCase() === 'spam');
    if (!spamFolder) throw new Error('Spam folder not found');
    // Use possibly-refreshed token from getFolders
    let activeToken = req.userSession ? req.userSession.accessToken : token;
    // Move to Spam folder
    const spamPayload = { mode: 'moveMessage', messageId: [messageId], folderId, destfolderId: spamFolder.folderId };
    let r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/updatemessage`, {
      method: 'PUT',
      headers: { Authorization: `Zoho-oauthtoken ${activeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(spamPayload),
    });
    if (r.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      activeToken = req.userSession.accessToken;
      r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/updatemessage`, {
        method: 'PUT',
        headers: { Authorization: `Zoho-oauthtoken ${activeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(spamPayload),
      });
    }
    if (!r.ok) throw new Error('Zoho ' + r.status);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/agent', async (req, res) => {
  const { message, emails, lanes } = req.body;
  const token = getBearerToken(req);
  const accountId = getAccountId(req);
  try {
    const list = (emails || []).slice(0, 100).map(e =>
      `ID:${e.id} FolderID:${e.folderId} From:${e.from} To:${e.to||''} CC:${e.cc||''} Subject:${e.subject} Summary:${(e.summary||'').slice(0,80)} Lane:${e.lane}`
    ).join('\n');
    const ls = (lanes || []).map(l => `${l.id}:${l.label}(folderId:${l.folderId||'none'})`).join(', ');
    const prompt = `You are an AI email agent for a business email app. You can execute actions on emails.

Available lanes: ${ls}

Current emails:
${list}

User instruction: "${message}"

Available action types:
- "move": Move email to a lane/folder. Needs: emailId, folderId (current), toLane, toFolderId
- "spam": Mark as spam. Needs: emailId, folderId
- "delete": Delete email. Needs: emailId, folderId
- "markRead": Mark as read. Needs: emailId, folderId
- "markUnread": Mark as unread. Needs: emailId, folderId

Reply ONLY with valid JSON (no markdown, no code blocks):
{"actions":[{"type":"move","emailId":"...","folderId":"...","toLane":"...","toFolderId":"..."}],"message":"brief confirmation of what you did","count":number_of_actions}

If the user asks a question (not an action), return: {"actions":[],"message":"your answer here","count":0}
Be smart about bulk operations. If user says "move all newsletters", find ALL matching emails.`;

    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 2048, messages: [{ role: 'user', content: prompt }] }),
    });
    const d = await r.json();
    const txt = (d.content?.[0]?.text || '{}').replace(/```json|```/g, '').trim();
    const result = JSON.parse(txt);

    // Execute actions server-side
    let executed = 0;
    for (const action of (result.actions || [])) {
      try {
        if (action.type === 'move' && action.emailId && action.folderId && action.toFolderId) {
          await fetch(`https://mail.zoho.com/api/accounts/${accountId}/updatemessage`, {
            method: 'PUT',
            headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'moveMessage', messageId: [action.emailId], folderId: action.folderId, destfolderId: action.toFolderId }),
          });
          executed++;
        } else if (action.type === 'spam' && action.emailId && action.folderId) {
          const folders = await getFolders(token, accountId, req.userSession);
          const spamFolder = folders.find(f => (f.folderType || '').toLowerCase() === 'spam');
          if (spamFolder) {
            await fetch(`https://mail.zoho.com/api/accounts/${accountId}/updatemessage`, {
              method: 'PUT',
              headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ mode: 'moveMessage', messageId: [action.emailId], folderId: action.folderId, destfolderId: spamFolder.folderId }),
            });
            executed++;
          }
        } else if (action.type === 'delete' && action.emailId && action.folderId) {
          await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders/${action.folderId}/messages/${action.emailId}`, {
            method: 'DELETE',
            headers: { Authorization: `Zoho-oauthtoken ${token}` },
          });
          executed++;
        } else if ((action.type === 'markRead' || action.type === 'markUnread') && action.emailId && action.folderId) {
          const isRead = action.type === 'markRead';
          await fetch(`https://mail.zoho.com/api/accounts/${accountId}/updatemessage`, {
            method: 'PUT',
            headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: isRead ? 'markAsRead' : 'markAsUnread', messageId: [action.emailId], folderId: action.folderId }),
          });
          executed++;
        }
      } catch (e) { console.error('Agent action error:', e.message); }
    }

    result.executed = executed;
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message, message: 'Agent error: ' + e.message, actions: [] });
  }
});

app.post('/refine-draft', async (req, res) => {
  const { instruction, currentDraft, subject, from } = req.body;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 1024, messages: [{ role: 'user', content: `You are refining an email draft for Alfonso Mendez, President & CEO at Metwall.\nEmail context: Replying to "${from}" about "${subject}"\nCurrent draft:\n${currentDraft}\n\nUser instruction: "${instruction}"\n\nRewrite the draft following the instruction. Keep Alfonso's signature style: professional, concise, warm. This is a ONE-TIME refinement for THIS specific email only — do not generalize. Apply the instruction precisely to this email.\nReply ONLY with valid JSON: {"draft":"the refined draft text here","message":"brief note about what you changed"}` }] }),
    });
    const d = await r.json();
    const txt = (d.content?.[0]?.text || '{}').replace(/```json|```/g, '').trim();
    res.json(JSON.parse(txt));
  } catch (e) {
    res.status(500).json({ error: e.message, message: 'Failed: ' + e.message });
  }
});

app.post('/reply', async (req, res) => {
  const { fromAddress, toAddress, ccAddress, subject, content, messageId } = req.body;
  const token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  try {
    const payload = { fromAddress, toAddress, subject, content, mailFormat: 'html', mode: 'sendmail', inReplyTo: messageId };
    if (ccAddress) payload.ccAddress = ccAddress;
    const data = await zohoPost(
      `https://mail.zoho.com/api/accounts/${accountId}/messages`,
      payload,
      token, false, req.userSession
    );
    res.json({ success: true, messageId: data?.data?.messageId });
  } catch (e) {
    console.error('Reply error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

async function fetchAndReuploadAttachments(accountId, folderId, messageId, initialToken, session, debug) {
  let activeToken = initialToken || zohoAccessToken;
  const auth = () => ({ Authorization: `Zoho-oauthtoken ${activeToken}` });
  const refreshIf401 = async (r) => {
    if (r.status === 401 && session) { await refreshSessionToken(session); activeToken = session.accessToken; return true; }
    return false;
  };
  const guessMime = (filename) => {
    const ext = (filename.split('.').pop() || '').toLowerCase();
    const m = { pdf:'application/pdf', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', svg:'image/svg+xml', txt:'text/plain', html:'text/html', csv:'text/csv', json:'application/json', doc:'application/msword', docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls:'application/vnd.ms-excel', xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt:'application/vnd.ms-powerpoint', pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation', zip:'application/zip' };
    return m[ext] || 'application/octet-stream';
  };

  const listUrl = `https://mail.zoho.com/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/attachmentinfo`;
  let r = await fetch(listUrl, { headers: auth() });
  if (await refreshIf401(r)) r = await fetch(listUrl, { headers: auth() });
  debug.attachmentinfoStatus = r.status;
  if (!r.ok) { debug.error = 'attachmentinfo failed'; return []; }
  const attData = await r.json();
  debug.attachmentinfoKeys = Object.keys(attData?.data || {});
  const raw = attData.data?.attachments || attData.data?.attachmentList || attData.data || [];
  const arr = Array.isArray(raw) ? raw : (raw.attachments || []);
  debug.foundCount = arr.length;
  if (!arr.length) return [];

  const result = [];
  debug.steps = [];
  for (const a of arr) {
    const step = {};
    debug.steps.push(step);
    const attachmentId = a.attachmentId || a.id || a.attachId;
    const name = a.attachmentName || a.fileName || a.name || 'attachment';
    step.name = name;
    step.attachmentId = attachmentId;
    if (!attachmentId) { step.skipReason = 'no-id'; continue; }

    const dlUrl = `https://mail.zoho.com/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/attachments/${attachmentId}`;
    let dr = await fetch(dlUrl, { headers: { ...auth(), Accept: 'application/octet-stream' } });
    if (await refreshIf401(dr)) dr = await fetch(dlUrl, { headers: { ...auth(), Accept: 'application/octet-stream' } });
    step.downloadStatus = dr.status;
    if (!dr.ok) { step.skipReason = 'download-failed'; continue; }

    const ct = dr.headers.get('content-type') || '';
    step.downloadCT = ct;
    let bytes, mime;
    if (ct.includes('application/json')) {
      const body = await dr.json();
      const data = body.data || body;
      const b64 = data.content || data.attachmentContent || data.fileContent;
      if (!b64) { step.skipReason = 'json-no-content'; step.jsonKeys = Object.keys(data || {}); continue; }
      bytes = Buffer.from(b64, 'base64');
      mime = data.mimeType || data.contentType || guessMime(name);
    } else {
      bytes = Buffer.from(await dr.arrayBuffer());
      mime = (ct && !ct.includes('octet-stream')) ? ct : guessMime(name);
    }
    step.bytes = bytes.length;
    step.mime = mime;

    const tryUpload = async (variant) => {
      const baseUrl = `https://mail.zoho.com/api/accounts/${accountId}/messages/attachments`;
      let url, opts;
      if (variant === 'raw') {
        url = `${baseUrl}?uploadType=multipart&fileName=${encodeURIComponent(name)}&isInline=false`;
        opts = { method: 'POST', headers: { ...auth(), 'Content-Type': mime }, body: bytes };
      } else {
        url = `${baseUrl}?uploadType=multipart&isInline=false`;
        const fd = new FormData();
        fd.append('attach', new Blob([bytes], { type: mime }), name);
        opts = { method: 'POST', headers: auth(), body: fd };
      }
      let up = await fetch(url, opts);
      if (await refreshIf401(up)) up = await fetch(url, opts);
      return up;
    };

    let up = await tryUpload('form');
    step.uploadStatusForm = up.status;
    if (!up.ok) {
      const formErr = (await up.text()).slice(0, 300);
      step.uploadErrorForm = formErr;
      up = await tryUpload('raw');
      step.uploadStatusRaw = up.status;
      if (!up.ok) { step.uploadErrorRaw = (await up.text()).slice(0, 300); step.skipReason = 'upload-failed'; continue; }
    }
    const upText = await up.text();
    let upData;
    try { upData = JSON.parse(upText); } catch { step.skipReason = 'upload-not-json'; step.uploadResponse = upText.slice(0, 300); continue; }
    step.uploadKeys = Object.keys(upData || {});
    const info = Array.isArray(upData.data) ? upData.data[0] : (upData.data || upData);
    step.uploadDataKeys = info ? Object.keys(info) : [];
    if (info && (info.storeName || info.attachmentPath)) {
      result.push({ storeName: info.storeName, attachmentPath: info.attachmentPath, attachmentName: info.attachmentName || name });
      step.attached = true;
    } else {
      step.skipReason = 'no-storeName';
      step.uploadResponse = JSON.stringify(upData).slice(0, 300);
    }
  }
  return result;
}

app.post('/forward', async (req, res) => {
  const { fromAddress, toAddress, ccAddress, subject, content, messageId, folderId } = req.body;
  const token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  const debug = { gotMessageId: !!messageId, gotFolderId: !!folderId };
  try {
    let attachments = [];
    if (messageId && folderId) {
      try { attachments = await fetchAndReuploadAttachments(accountId, folderId, messageId, token, req.userSession, debug); }
      catch (e) { debug.exception = e.message; console.warn('[forward] attachment reupload error:', e.message); }
    }
    console.log('[forward] debug:', JSON.stringify(debug));
    const payload = { fromAddress, toAddress, subject, content, mailFormat: 'html', mode: 'sendmail' };
    if (ccAddress) payload.ccAddress = ccAddress;
    if (attachments.length) payload.attachments = attachments;
    const data = await zohoPost(
      `https://mail.zoho.com/api/accounts/${accountId}/messages`,
      payload,
      token, false, req.userSession
    );
    res.json({ success: true, messageId: data?.data?.messageId, attachmentCount: attachments.length, debug });
  } catch (e) {
    console.error('Forward error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/drafts', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  try {
    // Dynamically find the Drafts folder for this user
    const folders = await getFolders(token, accountId, req.userSession);
    const draftsFolder = folders.find(f => (f.folderType || '').toLowerCase() === 'drafts' || (f.folderName || '').toLowerCase() === 'drafts');
    const draftsFolderId = draftsFolder ? draftsFolder.folderId : '4862555000000008015';
    // Use possibly-refreshed token
    let activeToken = req.userSession ? req.userSession.accessToken : token;
    let r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/messages/view?folderId=${draftsFolderId}&limit=50&sortorder=false`, {
      headers: { Authorization: `Zoho-oauthtoken ${activeToken}` },
    });
    if (r.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      activeToken = req.userSession.accessToken;
      r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/messages/view?folderId=${draftsFolderId}&limit=50&sortorder=false`, {
        headers: { Authorization: `Zoho-oauthtoken ${activeToken}` },
      });
    }
    const d = await r.json();
    const raw = Array.isArray(d.data) ? d.data : (d.data ? [d.data] : []);
    const msgs = raw.map(m => ({
      id: m.messageId,
      subject: m.subject || '(no subject)',
      to: m.toAddress || m.toAddr || '',
      time: m.sentDateInGMT || m.receivedTime,
      summary: m.summary || '',
      folderId: draftsFolderId,
    }));
    res.json(msgs);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Signature — stored in Catalyst Cache per user + uploaded to Imgur for public URL
app.post('/signature', async (req, res) => {
  try {
    const { image } = req.body;
    if (!image) return res.status(400).json({ error: 'No image' });
    const base64 = image.replace(/^data:image\/\w+;base64,/, '');
    const email = req.userSession?.email || 'default';
    await dsPut(req, 'sig:' + email, base64);
    // Upload to Imgur for a permanent public URL
    let publicUrl = null;
    try {
      const imgurRes = await fetch('https://api.imgur.com/3/image', {
        method: 'POST',
        headers: { Authorization: 'Client-ID 546c25a59c58ad7', 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: base64, type: 'base64' }),
      });
      const imgurData = await imgurRes.json();
      if (imgurData.success && imgurData.data?.link) {
        publicUrl = imgurData.data.link;
      }
    } catch (e) { console.warn('Imgur upload failed:', e.message); }
    res.json({ success: true, publicUrl });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/signature.png', async (req, res) => {
  try {
    const email = req.userSession?.email || 'default';
    const base64 = await dsGet(req, 'sig:' + email);
    if (!base64) return res.status(404).send('Not found');
    res.set('Content-Type', 'image/png');
    res.set('Access-Control-Allow-Origin', '*');
    res.send(Buffer.from(base64, 'base64'));
  } catch (e) {
    res.status(500).send('Error');
  }
});

// Save app config (lanes, rules, overrides, etc.) to Catalyst DataStore
app.post('/config', async (req, res) => {
  try {
    const config = req.body;
    if (!config) return res.status(400).json({ error: 'No config data' });
    const email = req.userSession?.email || 'default';
    await saveUserConfig(req, email, config);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Load app config from Catalyst DataStore
app.get('/config', async (req, res) => {
  try {
    const email = req.userSession?.email || 'default';
    const config = await loadUserConfig(req, email);
    res.json(config || {});
  } catch (e) {
    res.json({});
  }
});

app.post('/mark-read', async (req, res) => {
  const { folderId, messageId, isRead } = req.body;
  if (!folderId || !messageId) return res.status(400).json({ error: 'Missing fields' });
  try {
    let token = getBearerToken(req) || zohoAccessToken;
    const accountId = getAccountId(req);
    const url = `https://mail.zoho.com/api/accounts/${accountId}/updatemessage`;
    const payload = { mode: isRead ? 'markAsRead' : 'markAsUnread', messageId: [messageId], folderId };
    const response = await fetch(url, {
      method: 'PUT',
      headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (response.status === 401) {
      if (req.userSession) {
        await refreshSessionToken(req.userSession);
        token = req.userSession.accessToken;
      } else {
        await refreshZohoToken();
        token = zohoAccessToken;
      }
      const retry = await fetch(url, {
        method: 'PUT',
        headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const retryData = await retry.json();
      return res.json({ success: true, data: retryData });
    }
    const zohoData = await response.json();
    res.json({ success: true, data: zohoData });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const _folderCache = {};

async function getFolders(token, accountId, session = null) {
  if (_folderCache[accountId]) return _folderCache[accountId];
  let activeToken = token;
  let r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders`, {
    headers: { Authorization: `Zoho-oauthtoken ${activeToken}` },
  });
  if (r.status === 401) {
    if (session) {
      await refreshSessionToken(session);
      activeToken = session.accessToken;
    } else {
      await refreshZohoToken();
      activeToken = zohoAccessToken;
    }
    r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders`, {
      headers: { Authorization: `Zoho-oauthtoken ${activeToken}` },
    });
  }
  const d = await r.json();
  if (!d.data || d.status?.code === 401) throw new Error('Could not fetch folders: ' + JSON.stringify(d));
  _folderCache[accountId] = d.data;
  return _folderCache[accountId];
}

async function getFolderIdByName(token, accountId, name, session = null) {
  const folders = await getFolders(token, accountId, session);
  const f = folders.find(f => (f.folderName||'').toLowerCase() === name.toLowerCase());
  return f ? f.folderId : null;
}

app.delete('/message/:folderId/:messageId', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  const { folderId, messageId } = req.params;
  try {
    let response = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}`, {
      method: 'DELETE',
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });
    if (response.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      token = req.userSession.accessToken;
      response = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}`, {
        method: 'DELETE',
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
      });
    }
    if (!response.ok) throw new Error(`Zoho error ${response.status}: ${await response.text()}`);
    res.json({ success: true });
  } catch (error) {
    console.error('Error trashing message:', error);
    res.status(500).json({ error: error.message });
  }
});

// Rename a folder in Zoho Mail
app.put('/folders/:folderId', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  const { folderId } = req.params;
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Folder name required' });
  try {
    let r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders/${folderId}`, {
      method: 'PUT',
      headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'rename', folderName: '@' + name }),
    });
    if (r.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      token = req.userSession.accessToken;
      r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders/${folderId}`, {
        method: 'PUT',
        headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'rename', folderName: '@' + name }),
      });
    }
    if (!r.ok) throw new Error('Zoho ' + r.status);
    delete _folderCache[accountId];
    res.json({ success: true });
  } catch (error) {
    console.error('Error renaming folder:', error);
    res.status(500).json({ error: error.message });
  }
});

// List all Zoho folders
app.get('/folders', async (req, res) => {
  const token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  try {
    delete _folderCache[accountId];
    const folders = await getFolders(token, accountId, req.userSession);
    res.json({ data: folders });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create a new folder in Zoho Mail
app.post('/folders', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  const { name, parentFolderId } = req.body;

  if (!name) return res.status(400).json({ error: 'Folder name required' });

  try {
    const payload = { folderName: '@' + name, parentFolderId: parentFolderId || '4862555000000008013' };

    let response = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders`, {
      method: 'POST',
      headers: {
        Authorization: `Zoho-oauthtoken ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
    });

    if (response.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      token = req.userSession.accessToken;
      response = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders`, {
        method: 'POST',
        headers: {
          Authorization: `Zoho-oauthtoken ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
      });
    }

    if (!response.ok) throw new Error(`Zoho error ${response.status}: ${await response.text()}`);
    const data = await response.json();

    // Clear folder cache so it refreshes
    delete _folderCache[accountId];

    res.json({ success: true, folder: data.data });
  } catch (error) {
    console.error('Error creating folder:', error);
    res.status(500).json({ error: error.message });
  }
});

// Move a message to a different folder
app.post('/message/:folderId/:messageId/move', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  const { folderId, messageId } = req.params;
  const { destinationFolderId } = req.body;

  if (!destinationFolderId) return res.status(400).json({ error: 'Destination folder ID required' });

  try {
    const movePayload = { mode: 'moveMessage', messageId: [messageId], folderId, destfolderId: destinationFolderId };
    let response = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/updatemessage`, {
      method: 'PUT',
      headers: {
        Authorization: `Zoho-oauthtoken ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(movePayload),
    });

    if (response.status === 401 && req.userSession) {
      await refreshSessionToken(req.userSession);
      token = req.userSession.accessToken;
      response = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/updatemessage`, {
        method: 'PUT',
        headers: {
          Authorization: `Zoho-oauthtoken ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(movePayload),
      });
    }

    if (!response.ok) throw new Error(`Zoho error ${response.status}: ${await response.text()}`);
    const data = await response.json();

    res.json({ success: true, data: data.data });
  } catch (error) {
    console.error('Error moving message:', error);
    res.status(500).json({ error: error.message });
  }
});

// Setup folders for all lanes — creates missing ones, returns mappings
app.post('/setup-folders', async (req, res) => {
  let token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  const { lanes } = req.body;

  if (!lanes || !Array.isArray(lanes)) return res.status(400).json({ error: 'lanes array required' });

  try {
    delete _folderCache[accountId];
    const folders = await getFolders(token, accountId, req.userSession);
    const mappings = {};

    for (const lane of lanes) {
      const zohoName = '@' + lane.label;
      const existing = folders.find(f => {
        const fn = (f.folderName || '').toLowerCase();
        return fn === zohoName.toLowerCase() || fn === (lane.label || '').toLowerCase();
      });
      if (existing) {
        mappings[lane.id] = existing.folderId;
        continue;
      }
      // Use current token (may have been refreshed by getFolders)
      let activeToken = req.userSession ? req.userSession.accessToken : token;
      let r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders`, {
        method: 'POST',
        headers: {
          Authorization: `Zoho-oauthtoken ${activeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ folderName: zohoName, parentFolderId: '4862555000000008013' }),
      });
      if (r.status === 401 && req.userSession) {
        await refreshSessionToken(req.userSession);
        activeToken = req.userSession.accessToken;
        r = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/folders`, {
          method: 'POST',
          headers: {
            Authorization: `Zoho-oauthtoken ${activeToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ folderName: zohoName, parentFolderId: '4862555000000008013' }),
        });
      }
      if (!r.ok) {
        console.error(`Failed to create folder "${lane.label}": ${r.status}`);
        continue;
      }
      const d = await r.json();
      if (d.data && d.data.folderId) {
        mappings[lane.id] = d.data.folderId;
      }
    }

    delete _folderCache[accountId];
    res.json({ mappings });
  } catch (error) {
    console.error('Error setting up folders:', error);
    res.status(500).json({ error: error.message });
  }
});

// Fetch emails from multiple folders
app.get('/emails', async (req, res) => {
  const token = getBearerToken(req) || zohoAccessToken;
  const accountId = getAccountId(req);
  const folderIds = (req.query.folderIds || '').split(',').filter(Boolean);

  if (!accountId) return res.status(500).json({ error: 'ZOHO_ACCOUNT_ID not set' });
  if (!folderIds.length) return res.status(400).json({ error: 'folderIds query param required' });

  try {
    const results = await Promise.all(
      folderIds.map(async (fid) => {
        try {
          return await fetchAllFromFolder(accountId, fid, token, 2, req.userSession);
        } catch (e) {
          console.error(`Error fetching folder ${fid}:`, e.message);
          return [];
        }
      })
    );

    const allEmails = results.flat();
    const seen = new Set();
    const unique = allEmails.filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return true;
    });
    unique.sort((a, b) => (b.receivedTime || 0) - (a.receivedTime || 0));

    res.json(unique);
  } catch (error) {
    console.error('Error fetching emails:', error);
    res.status(500).json({ error: error.message });
  }
});

module.exports = app;
