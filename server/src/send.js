// Shop Worker — sending summaries in forwarding mode.
// One function: sendSummary(customer, { subject, text, html }).
// Providers (env SEND_PROVIDER, default 'postfix'):
//   postfix — our own Postfix on the Oracle server, SMTP to localhost:25,
//             no login (closed relay: only this app can send through it).
//   ses     — Amazon SES over SMTP (endpoint + login from env). Wired but
//             unused until the SES account exists; code must not break
//             when the SES env vars are absent — it only errors if the
//             provider is picked and the env is missing.
//   oracle  — Oracle Email Delivery over SMTP (endpoint + login from
//             env, port 587 STARTTLS). Same fail-closed rule as SES:
//             it only errors if the provider is picked and the env is
//             missing. Oracle blocks outbound port 25, but 587 is open.
// From address is ALWAYS no-reply.orders@agktechhub.com.
// No provider ever adds a logo: the mail is exactly what we send.
// Raw SMTP (node:net / node:tls), no new npm dependency.
// Never log credentials. deps.smtp overrides the network call (tests).
const net = require('node:net');
const tls = require('node:tls');
const config = require('./config');

const FROM_ADDRESS = 'no-reply.orders@agktechhub.com';
const SMTP_TIMEOUT_MS = 15000;

// Build the message (headers + body). Subject is flattened to one line:
// a headline from Gemini must never smuggle a newline into the headers.
// Body line endings are normalized to CRLF first: SMTP is a CRLF
// protocol, and the dot-stuffing in sendSmtp only works per CRLF line.
function buildMessage({ from, to, replyTo, subject, text, html }) {
  const cleanSubject = String(subject || '').replace(/[\r\n]+/g, ' ').trim();
  const body = String(text || '').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  const head = [
    `From: ${from}`,
    `To: ${to}`,
    replyTo ? `Reply-To: ${replyTo}` : '',
    `Subject: ${cleanSubject}`,
    'MIME-Version: 1.0',
  ].filter(Boolean);
  if (!html) {
    return [...head, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', body].join('\r\n');
  }
  const htmlBody = String(html).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  const boundary = `sw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return [
    ...head,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    body,
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    htmlBody,
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

// Does the EHLO reply advertise this AUTH mechanism?
// The line looks like "250-AUTH PLAIN LOGIN" (or "250 AUTH PLAIN LOGIN").
// Oracle Email Delivery only supports AUTH PLAIN: sending AUTH LOGIN
// gets "504 The requested authentication mechanism is not supported".
// SES advertises PLAIN too, so it moves to PLAIN as well — same result.
function authAdvertised(ehlo, mechanism) {
  return ehlo.lines.some((line) => {
    const m = line.match(/^250[ -]AUTH\s+(.+)$/i);
    if (!m) return false;
    return m[1].trim().split(/\s+/).some((s) => s.toUpperCase() === mechanism.toUpperCase());
  });
}

// One SMTP conversation, strictly one command at a time.
class SmtpClient {
  constructor(socket) {
    this.buf = '';
    // Lines that arrived before anyone asked for them (a server can send
    // several replies in one TCP packet — e.g. a multi-line EHLO reply).
    // Without this queue the second line would be dropped and the client
    // would wait forever for a reply that already arrived.
    this.lineQueue = [];
    this.waiters = [];
    this.attach(socket);
  }

  attach(socket) {
    this.socket = socket;
    this.onData = (d) => {
      this.buf += d.toString('utf8');
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        const w = this.waiters.shift();
        if (w) w.resolve(line);
        else this.lineQueue.push(line);
      }
    };
    this.onError = (e) => {
      const ws = this.waiters.splice(0);
      ws.forEach((w) => w.reject(e));
    };
    socket.on('data', this.onData);
    socket.once('error', this.onError);
    socket.once('close', () => this.onError(new Error('smtp connection closed')));
    socket.setTimeout(SMTP_TIMEOUT_MS, () => socket.destroy(new Error('smtp timeout')));
  }

  detach() {
    if (!this.socket) return;
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
  }

  readLine() {
    const queued = this.lineQueue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }); });
  }

  // Read until a "250 text" final line (multi-line replies use "250-...").
  async readResponse() {
    const lines = [];
    for (;;) {
      const line = await this.readLine();
      lines.push(line);
      if (/^\d{3} /.test(line)) return { code: Number(line.slice(0, 3)), lines };
      if (!/^\d{3}-/.test(line)) return { code: Number(line.slice(0, 3)) || 0, lines };
    }
  }

  async cmd(line, expectCode) {
    this.socket.write(`${line}\r\n`);
    const r = await this.readResponse();
    if (expectCode && r.code !== expectCode) {
      throw new Error(`smtp ${line.split(' ')[0]} failed: ${r.lines.join(' ')}`);
    }
    return r;
  }

  // Upgrade a plain connection to TLS (STARTTLS on port 587).
  async starttls(host) {
    await this.cmd('STARTTLS', 220);
    const plain = this.socket;
    this.detach();
    const upgraded = tls.connect({ socket: plain, servername: host });
    await new Promise((resolve, reject) => {
      upgraded.once('secureConnect', resolve);
      upgraded.once('error', reject);
    });
    this.attach(upgraded);
    return this.cmd('EHLO shop-worker', 250);
  }
}

async function sendSmtp({ host, port, secure, user, pass, from, to, subject, text, html, replyTo, starttls }) {
  const socket = await new Promise((resolve, reject) => {
    const s = secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    s.once(secure ? 'secureConnect' : 'connect', () => resolve(s));
    s.once('error', reject);
  });
  const client = new SmtpClient(socket);
  try {
    const greeting = await client.readResponse();
    if (greeting.code !== 220) throw new Error(`smtp greeting failed: ${greeting.lines.join(' ')}`);
    // The EHLO after STARTTLS is the one that advertises AUTH (a server
    // only lists AUTH on the encrypted connection), so keep its reply.
    let ehlo = await client.cmd('EHLO shop-worker', 250);
    if (!secure && starttls && ehlo.lines.join('\n').includes('STARTTLS')) {
      ehlo = await client.starttls(host);
    }
    if (user && pass) {
      if (authAdvertised(ehlo, 'PLAIN')) {
        // AUTH PLAIN: one line, base64 of NUL + user + NUL + pass.
        const blob = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
        await client.cmd(`AUTH PLAIN ${blob}`, 235);
      } else {
        await client.cmd('AUTH LOGIN', 334);
        await client.cmd(Buffer.from(user, 'utf8').toString('base64'), 334);
        await client.cmd(Buffer.from(pass, 'utf8').toString('base64'), 235);
      }
    }
    await client.cmd(`MAIL FROM:<${from}>`, 250);
    await client.cmd(`RCPT TO:<${to}>`, 250);
    await client.cmd('DATA', 354);
    // Dot-stuff: a line starting with '.' ends the message early.
    const message = buildMessage({ from, to, replyTo, subject, text, html })
      .split('\r\n').map((l) => (l.startsWith('.') ? `.${l}` : l)).join('\r\n');
    client.socket.write(`${message}\r\n.\r\n`);
    const sent = await client.readResponse();
    if (sent.code !== 250) throw new Error(`smtp DATA failed: ${sent.lines.join(' ')}`);
    try { await client.cmd('QUIT', 221); } catch { /* already sent — ignore */ }
    return true;
  } finally {
    try { socket.destroy(); } catch { /* closed */ }
  }
}

// Low-level send: pick the provider, then send. deps.smtp (tests) replaces
// the network call entirely.
async function sendMail({ to, subject, text, html, replyTo }, deps = {}) {
  const provider = deps.provider || config.sendProvider || 'postfix';
  const smtp = deps.smtp || sendSmtp;
  if (provider === 'ses') {
    const host = config.sesSmtpHost;
    const user = config.sesSmtpUser;
    const pass = config.sesSmtpPass;
    if (!host || !user || !pass) {
      throw new Error('SES is not set up yet — add SES_SMTP_HOST, SES_SMTP_USER and SES_SMTP_PASSWORD to the server env');
    }
    const port = config.sesSmtpPort || 465;
    return smtp({
      host, port, secure: port === 465, starttls: port === 587,
      user, pass, from: FROM_ADDRESS, to, subject, text, html, replyTo,
    });
  }
  if (provider === 'oracle') {
    const host = config.oedSmtpHost;
    const user = config.oedSmtpUser;
    const pass = config.oedSmtpPass;
    if (!host || !user || !pass) {
      throw new Error('Oracle Email Delivery is not set up yet — add OED_SMTP_HOST, OED_SMTP_USER and OED_SMTP_PASSWORD to the server env');
    }
    const port = config.oedSmtpPort || 587;
    return smtp({
      host, port, secure: port === 465, starttls: port === 587,
      user, pass, from: FROM_ADDRESS, to, subject, text, html, replyTo,
    });
  }
  if (provider !== 'postfix') throw new Error(`unknown SEND_PROVIDER: ${provider}`);
  return smtp({
    host: '127.0.0.1', port: 25, secure: false, starttls: false,
    from: FROM_ADDRESS, to, subject, text, html, replyTo,
  });
}

// Send a summary to the shop owner. From is always our address;
// replies go back to the shop (Reply-To = the shop's own email).
async function sendSummary(customer, { subject, text, html }, deps = {}) {
  return sendMail({
    to: customer.email,
    replyTo: customer.email,
    subject,
    text,
    html,
  }, deps);
}

module.exports = { FROM_ADDRESS, buildMessage, sendSmtp, sendMail, sendSummary };
