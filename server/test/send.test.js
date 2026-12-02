const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const config = require('../src/config');
const send = require('../src/send');

// A tiny fake SMTP server on localhost. Sends replies[0] as the greeting,
// then one reply per client command line. After DATA it swallows message
// lines until the lone '.' terminator, then replies once.
function startFakeSmtp(replies) {
  const received = [];
  const bodyLines = [];
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.write(replies[0]);
      let i = 1;
      let buf = '';
      let inData = false;
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\r\n')) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (inData) {
            if (line === '.') { inData = false; if (replies[i]) socket.write(replies[i++]); }
            else bodyLines.push(line);
            continue;
          }
          received.push(line);
          if (/^DATA$/i.test(line)) inData = true;
          if (replies[i]) socket.write(replies[i++]);
        }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received, bodyLines }));
  });
}

const PLAIN_REPLIES = [
  '220 mail ready\r\n',
  '250-localhost\r\n250 STARTTLS\r\n', // EHLO, multi-line
  '250 OK\r\n', // MAIL FROM
  '250 OK\r\n', // RCPT TO
  '354 End data\r\n', // DATA
  '250 OK queued\r\n', // message accepted
  '221 Bye\r\n', // QUIT
];

const AUTH_REPLIES = [
  '220 mail ready\r\n',
  '250-localhost\r\n250 AUTH LOGIN\r\n', // EHLO (no STARTTLS advertised)
  '334 VXNlcm5hbWU6\r\n', // AUTH LOGIN
  '334 UGFzc3dvcmQ6\r\n', // username
  '235 OK\r\n', // password
  '250 OK\r\n', // MAIL FROM
  '250 OK\r\n', // RCPT TO
  '354 End data\r\n', // DATA
  '250 OK queued\r\n',
  '221 Bye\r\n',
];

test('sendSmtp plain: MAIL FROM is our address, no AUTH, message headers correct', async () => {
  const fake = await startFakeSmtp(PLAIN_REPLIES);
  try {
    await send.sendSmtp({
      host: '127.0.0.1', port: fake.port, secure: false, starttls: false,
      from: send.FROM_ADDRESS, to: 'shop-aaa111bbb2@orders.agktechhub.com',
      subject: 'Test', text: 'hello',
    });
    assert.ok(fake.received.some((l) => l === 'MAIL FROM:<no-reply.orders@agktechhub.com>'));
    assert.ok(fake.received.some((l) => l === 'RCPT TO:<shop-aaa111bbb2@orders.agktechhub.com>'));
    assert.equal(fake.received.some((l) => /^AUTH/.test(l)), false);
    assert.ok(fake.bodyLines.some((l) => l === 'From: no-reply.orders@agktechhub.com'));
    assert.ok(fake.bodyLines.some((l) => l === 'To: shop-aaa111bbb2@orders.agktechhub.com'));
    assert.ok(fake.bodyLines.some((l) => l === 'Subject: Test'));
  } finally { fake.server.close(); }
});

test('sendSmtp with user/pass: AUTH LOGIN with base64 credentials', async () => {
  const fake = await startFakeSmtp(AUTH_REPLIES);
  try {
    await send.sendSmtp({
      host: '127.0.0.1', port: fake.port, secure: false, starttls: false,
      user: 'AKIDEXAMPLE', pass: 'secret',
      from: send.FROM_ADDRESS, to: 'a@b.com', subject: 'Hi', text: 'hi',
    });
    const userB64 = Buffer.from('AKIDEXAMPLE', 'utf8').toString('base64');
    const passB64 = Buffer.from('secret', 'utf8').toString('base64');
    assert.ok(fake.received.includes('AUTH LOGIN'));
    assert.ok(fake.received.includes(userB64));
    assert.ok(fake.received.includes(passB64));
  } finally { fake.server.close(); }
});

// Oracle Email Delivery only supports AUTH PLAIN (AUTH LOGIN gets 504),
// so PLAIN is used whenever the server advertises it.
const AUTH_PLAIN_REPLIES = [
  '220 mail ready\r\n',
  '250-localhost\r\n250 AUTH PLAIN LOGIN\r\n', // EHLO advertises PLAIN first
  '235 OK\r\n', // AUTH PLAIN
  '250 OK\r\n', // MAIL FROM
  '250 OK\r\n', // RCPT TO
  '354 End data\r\n', // DATA
  '250 OK queued\r\n',
  '221 Bye\r\n',
];

test('sendSmtp EHLO advertises PLAIN: AUTH PLAIN with the NUL user NUL pass blob', async () => {
  const fake = await startFakeSmtp(AUTH_PLAIN_REPLIES);
  try {
    await send.sendSmtp({
      host: '127.0.0.1', port: fake.port, secure: false, starttls: false,
      user: 'AKIDEXAMPLE', pass: 'secret',
      from: send.FROM_ADDRESS, to: 'a@b.com', subject: 'Hi', text: 'hi',
    });
    const blob = Buffer.from('\0AKIDEXAMPLE\0secret', 'utf8').toString('base64');
    assert.ok(fake.received.includes(`AUTH PLAIN ${blob}`));
    assert.equal(Buffer.from(blob, 'base64').toString('utf8'), '\0AKIDEXAMPLE\0secret');
    assert.equal(fake.received.some((l) => /^AUTH LOGIN/.test(l)), false, 'LOGIN must not be sent');
    const userB64 = Buffer.from('AKIDEXAMPLE', 'utf8').toString('base64');
    const passB64 = Buffer.from('secret', 'utf8').toString('base64');
    assert.equal(fake.received.includes(userB64), false, 'bare user line must not be sent');
    assert.equal(fake.received.includes(passB64), false, 'bare pass line must not be sent');
  } finally { fake.server.close(); }
});

const NO_AUTH_REPLIES = [
  '220 mail ready\r\n',
  '250-localhost\r\n250 SIZE 1000000\r\n', // EHLO, no AUTH line at all
  '334 VXNlcm5hbWU6\r\n', // AUTH LOGIN
  '334 UGFzc3dvcmQ6\r\n', // username
  '235 OK\r\n', // password
  '250 OK\r\n', // MAIL FROM
  '250 OK\r\n', // RCPT TO
  '354 End data\r\n', // DATA
  '250 OK queued\r\n',
  '221 Bye\r\n',
];

test('sendSmtp EHLO with no AUTH line: falls back to AUTH LOGIN', async () => {
  const fake = await startFakeSmtp(NO_AUTH_REPLIES);
  try {
    await send.sendSmtp({
      host: '127.0.0.1', port: fake.port, secure: false, starttls: false,
      user: 'AKIDEXAMPLE', pass: 'secret',
      from: send.FROM_ADDRESS, to: 'a@b.com', subject: 'Hi', text: 'hi',
    });
    const userB64 = Buffer.from('AKIDEXAMPLE', 'utf8').toString('base64');
    const passB64 = Buffer.from('secret', 'utf8').toString('base64');
    assert.ok(fake.received.includes('AUTH LOGIN'));
    assert.ok(fake.received.includes(userB64));
    assert.ok(fake.received.includes(passB64));
    assert.equal(fake.received.some((l) => /^AUTH PLAIN/.test(l)), false, 'PLAIN must not be sent');
  } finally { fake.server.close(); }
});

test('sendSmtp dot-stuffs a body line starting with a dot', async () => {
  const fake = await startFakeSmtp(PLAIN_REPLIES);
  try {
    await send.sendSmtp({
      host: '127.0.0.1', port: fake.port, secure: false, starttls: false,
      from: send.FROM_ADDRESS, to: 'a@b.com', subject: 'Hi', text: 'line one\n.tricky line\nlast',
    });
    assert.ok(fake.bodyLines.includes('..tricky line'), 'dot-stuffed line sent');
    assert.equal(fake.bodyLines.includes('.tricky line'), false, 'bare dot line never sent');
  } finally { fake.server.close(); }
});

test('buildMessage flattens subject newlines so a headline cannot smuggle headers', () => {
  const msg = send.buildMessage({
    from: send.FROM_ADDRESS, to: 'a@b.com', subject: 'Bad\nBcc: victim@x.com', text: 'hi',
  });
  assert.match(msg, /Subject: Bad Bcc: victim@x\.com/);
  assert.doesNotMatch(msg, /Subject: Bad\r\nBcc:/);
});

test('sendMail postfix: localhost:25, no auth, from is always our address', async () => {
  let got = null;
  const fakeSmtp = async (params) => { got = params; return true; };
  await send.sendMail(
    { to: 'shop-aaa111bbb2@orders.agktechhub.com', subject: 'Test', text: 'hello' },
    { smtp: fakeSmtp },
  );
  assert.equal(got.host, '127.0.0.1');
  assert.equal(got.port, 25);
  assert.equal(got.secure, false);
  assert.equal(got.user, undefined);
  assert.equal(got.from, 'no-reply.orders@agktechhub.com');
});

test('sendSummary: To is the customer email, Reply-To is the customer email', async () => {
  let got = null;
  const fakeSmtp = async (params) => { got = params; return true; };
  await send.sendSummary(
    { email: 'shopowner@gmail.com' },
    { subject: 'Your shop summary', text: '1 new order.' },
    { smtp: fakeSmtp },
  );
  assert.equal(got.to, 'shopowner@gmail.com');
  assert.equal(got.replyTo, 'shopowner@gmail.com');
  assert.equal(got.from, 'no-reply.orders@agktechhub.com');
});

test('sendMail ses: uses the SES host with auth when provider is ses', async () => {
  const saved = { host: config.sesSmtpHost, user: config.sesSmtpUser, pass: config.sesSmtpPass, port: config.sesSmtpPort };
  config.sesSmtpHost = 'email-smtp.eu-west-1.amazonaws.com';
  config.sesSmtpUser = 'AKIDEXAMPLE';
  config.sesSmtpPass = 'secret';
  config.sesSmtpPort = 465;
  try {
    let got = null;
    const fakeSmtp = async (params) => { got = params; return true; };
    await send.sendMail({ to: 'a@b.com', subject: 'Hi', text: 'hi' }, { provider: 'ses', smtp: fakeSmtp });
    assert.equal(got.host, 'email-smtp.eu-west-1.amazonaws.com');
    assert.equal(got.port, 465);
    assert.equal(got.secure, true);
    assert.equal(got.user, 'AKIDEXAMPLE');
    assert.equal(got.from, 'no-reply.orders@agktechhub.com');
  } finally {
    config.sesSmtpHost = saved.host; config.sesSmtpUser = saved.user;
    config.sesSmtpPass = saved.pass; config.sesSmtpPort = saved.port;
  }
});

test('sendMail ses without env: clear error, and postfix still works with no SES env', async () => {
  const saved = { host: config.sesSmtpHost, user: config.sesSmtpUser, pass: config.sesSmtpPass };
  config.sesSmtpHost = ''; config.sesSmtpUser = ''; config.sesSmtpPass = '';
  try {
    await assert.rejects(
      send.sendMail({ to: 'a@b.com', subject: 'Hi', text: 'hi' }, { provider: 'ses' }),
      /SES is not set up yet/,
    );
  } finally {
    config.sesSmtpHost = saved.host; config.sesSmtpUser = saved.user; config.sesSmtpPass = saved.pass;
  }
  let got = null;
  const fakeSmtp = async (params) => { got = params; return true; };
  await send.sendMail({ to: 'a@b.com', subject: 'Hi', text: 'hi' }, { smtp: fakeSmtp });
  assert.equal(got.host, '127.0.0.1');
});

test('sendMail oracle: uses the OED host with STARTTLS on 587 when provider is oracle', async () => {
  const saved = { host: config.oedSmtpHost, user: config.oedSmtpUser, pass: config.oedSmtpPass, port: config.oedSmtpPort };
  config.oedSmtpHost = 'smtp.email.eu-frankfurt-1.oci.oraclecloud.com';
  config.oedSmtpUser = 'ocid1.user.oc1..example';
  config.oedSmtpPass = 'secret';
  config.oedSmtpPort = 587;
  try {
    let got = null;
    const fakeSmtp = async (params) => { got = params; return true; };
    await send.sendMail({ to: 'a@b.com', subject: 'Hi', text: 'hi' }, { provider: 'oracle', smtp: fakeSmtp });
    assert.equal(got.host, 'smtp.email.eu-frankfurt-1.oci.oraclecloud.com');
    assert.equal(got.port, 587);
    assert.equal(got.secure, false);
    assert.equal(got.starttls, true);
    assert.equal(got.user, 'ocid1.user.oc1..example');
    assert.equal(got.from, 'no-reply.orders@agktechhub.com');
  } finally {
    config.oedSmtpHost = saved.host; config.oedSmtpUser = saved.user;
    config.oedSmtpPass = saved.pass; config.oedSmtpPort = saved.port;
  }
});

test('sendMail oracle on port 465: implicit TLS, no STARTTLS', async () => {
  const saved = { host: config.oedSmtpHost, user: config.oedSmtpUser, pass: config.oedSmtpPass, port: config.oedSmtpPort };
  config.oedSmtpHost = 'smtp.email.eu-frankfurt-1.oci.oraclecloud.com';
  config.oedSmtpUser = 'ocid1.user.oc1..example';
  config.oedSmtpPass = 'secret';
  config.oedSmtpPort = 465;
  try {
    let got = null;
    const fakeSmtp = async (params) => { got = params; return true; };
    await send.sendMail({ to: 'a@b.com', subject: 'Hi', text: 'hi' }, { provider: 'oracle', smtp: fakeSmtp });
    assert.equal(got.port, 465);
    assert.equal(got.secure, true);
    assert.equal(got.starttls, false);
    assert.equal(got.from, 'no-reply.orders@agktechhub.com');
  } finally {
    config.oedSmtpHost = saved.host; config.oedSmtpUser = saved.user;
    config.oedSmtpPass = saved.pass; config.oedSmtpPort = saved.port;
  }
});

test('sendMail oracle without env: clear error, and postfix still works with no OED env', async () => {
  const saved = { host: config.oedSmtpHost, user: config.oedSmtpUser, pass: config.oedSmtpPass };
  config.oedSmtpHost = ''; config.oedSmtpUser = ''; config.oedSmtpPass = '';
  try {
    await assert.rejects(
      send.sendMail({ to: 'a@b.com', subject: 'Hi', text: 'hi' }, { provider: 'oracle' }),
      /Oracle Email Delivery is not set up yet/,
    );
  } finally {
    config.oedSmtpHost = saved.host; config.oedSmtpUser = saved.user; config.oedSmtpPass = saved.pass;
  }
  let got = null;
  const fakeSmtp = async (params) => { got = params; return true; };
  await send.sendMail({ to: 'a@b.com', subject: 'Hi', text: 'hi' }, { smtp: fakeSmtp });
  assert.equal(got.host, '127.0.0.1');
});

test('sendMail oracle defaults: host and port come from config defaults when env is empty', async () => {
  const saved = { user: config.oedSmtpUser, pass: config.oedSmtpPass };
  config.oedSmtpUser = 'ocid1.user.oc1..example';
  config.oedSmtpPass = 'secret';
  try {
    let got = null;
    const fakeSmtp = async (params) => { got = params; return true; };
    await send.sendMail({ to: 'a@b.com', subject: 'Hi', text: 'hi' }, { provider: 'oracle', smtp: fakeSmtp });
    assert.equal(got.host, 'smtp.email.eu-frankfurt-1.oci.oraclecloud.com');
    assert.equal(got.port, 587);
    assert.equal(got.starttls, true);
    assert.equal(got.from, 'no-reply.orders@agktechhub.com');
  } finally {
    config.oedSmtpUser = saved.user; config.oedSmtpPass = saved.pass;
  }
});

test('sendMail unknown provider still throws', async () => {
  await assert.rejects(
    send.sendMail({ to: 'a@b.com', subject: 'Hi', text: 'hi' }, { provider: 'carrier-pigeon' }),
    /unknown SEND_PROVIDER: carrier-pigeon/,
  );
});
