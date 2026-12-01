import { handleImage, handleImageEdit } from './worker.js';
import { handleMultiplayer } from './multiplayer.js';
import { groqModelFor } from './multiplayer-logic.js';

const FIREBASE_LOOKUP_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:lookup';
const FIREBASE_SIGNUP_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:signUp';
const BREVO_EMAIL_URL = 'https://api.brevo.com/v3/smtp/email';
const BREVO_CONFIG_KEY = 'brevo';
const GROQ_AI_CONFIG_KEY = 'groq-ai';
const REGISTRATION_KEY_PREFIX = 'registration:';
const EMAIL_PREFERENCES_PREFIX = 'email-preferences:';
const EMAIL_UNSUBSCRIBE_PREFIX = 'email-unsubscribe:';
const WELCOME_SENT_PREFIX = 'welcome-sent:';
const WELCOME_LOCK_PREFIX = 'welcome-lock:';
const SMARTQUIZ_BASE_URL = 'https://darapet.github.io/smartquiz-system';
const EMAIL_PREFERENCES_URL = `${SMARTQUIZ_BASE_URL}/email-preferences.html`;
const REGISTRATION_TTL_SECONDS = 10 * 60;
const REGISTRATION_RESEND_WAIT_MS = 60 * 1000;
const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;
const REGISTRATION_MAX_PER_WINDOW = 5;
const REGISTRATION_MAX_ATTEMPTS = 5;

function allowedOrigin(request, env) {
  const origin = request.headers.get('Origin') || '';
  const configured = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  if (!configured.length) return '*';
  return configured.includes(origin) ? origin : 'null';
}

function corsHeaders(request, env) {
  return {
    'Access-Control-Allow-Origin': allowedOrigin(request, env),
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
}

function json(request, env, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(request, env),
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function bearerToken(request) {
  const header = String(request.headers.get('Authorization') || '');
  return header.replace(/^Bearer\s+/i, '').trim();
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function registrationEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!isEmail(email)) throw registrationError('Enter a valid email address.');
  if (email === 'daramolapeter98@gmail.com') {
    throw registrationError('Use the admin sign-in account instead.');
  }
  return email;
}

function registrationError(message, status = 400) {
  const error = new Error(message);
  error.httpStatus = status;
  return error;
}

async function digestHex(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function randomRegistrationCode() {
  const values = new Uint32Array(1);
  crypto.getRandomValues(values);
  return String(100000 + (values[0] % 900000));
}

async function registrationStorageKey(email) {
  return `${REGISTRATION_KEY_PREFIX}${await digestHex(email)}`;
}

async function readRegistrationChallenge(env, email) {
  if (!env.EMAIL_CONFIG) {
    throw new Error('Registration storage is not configured on the Cloudflare Worker.');
  }
  const key = await registrationStorageKey(email);
  const data = await env.EMAIL_CONFIG.get(key, 'json');
  return { key, data: data || {} };
}

async function sendRegistrationOtp(env, payload) {
  const email = registrationEmail(payload && payload.email);
  const { key, data: previous } = await readRegistrationChallenge(env, email);
  const now = Date.now();
  const lastSentAt = Number(previous.lastSentAt || 0);

  if (lastSentAt && now - lastSentAt < REGISTRATION_RESEND_WAIT_MS) {
    const waitSeconds = Math.ceil((REGISTRATION_RESEND_WAIT_MS - (now - lastSentAt)) / 1000);
    throw registrationError(`Please wait ${waitSeconds} seconds before requesting another code.`, 429);
  }

  const windowStart = Number(previous.windowStart || 0);
  const withinWindow = windowStart && now - windowStart < REGISTRATION_WINDOW_MS;
  const sendCount = withinWindow ? Number(previous.sendCount || 0) : 0;
  if (sendCount >= REGISTRATION_MAX_PER_WINDOW) {
    throw registrationError('Too many codes were requested. Please try again later.', 429);
  }

  const challengeId = crypto.randomUUID();
  const code = randomRegistrationCode();
  const expiresAt = now + REGISTRATION_TTL_SECONDS * 1000;
  const nextWindowStart = withinWindow ? windowStart : now;

  await env.EMAIL_CONFIG.put(key, JSON.stringify({
    email,
    challengeId,
    codeHash: await digestHex(`${challengeId}:${code}`),
    expiresAt,
    attempts: 0,
    verified: false,
    consumed: false,
    createdAt: now,
    lastSentAt: now,
    windowStart: nextWindowStart,
    sendCount: sendCount + 1,
  }), { expirationTtl: REGISTRATION_TTL_SECONDS });

  let result;
  try {
    const unsubscribeUrl = await emailUnsubscribeUrl(env, email);
    const content = otpEmailContent({
      code,
      intro: 'Enter this code to continue creating your SmartQuiz account:',
      unsubscribeUrl,
    });
    result = await sendBrevoMessage(env, {
      recipient: email,
      subject: 'Your SmartQuiz verification code',
      htmlContent: content.html,
      textContent: content.text,
      headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>` },
    });
  } catch (error) {
    try {
      const { data: current } = await readRegistrationChallenge(env, email);
      if (current.challengeId === challengeId) {
        if (Object.keys(previous).length) {
          const remainingTtl = previous.expiresAt
            ? Math.max(60, Math.ceil((previous.expiresAt - Date.now()) / 1000))
            : REGISTRATION_TTL_SECONDS;
          await env.EMAIL_CONFIG.put(key, JSON.stringify(previous), { expirationTtl: remainingTtl });
        } else {
          await env.EMAIL_CONFIG.delete(key);
        }
      }
    } catch (rollbackError) {
      console.warn('Could not roll back a failed registration email challenge:', rollbackError.message);
    }
    throw error;
  }

  return {
    sent: true,
    accepted: true,
    challengeId,
    recipient: result.recipient,
    messageId: result.messageId,
    expiresIn: REGISTRATION_TTL_SECONDS,
    resendAfter: Math.floor(REGISTRATION_RESEND_WAIT_MS / 1000),
  };
}

async function verifyRegistrationOtp(env, payload) {
  const email = registrationEmail(payload && payload.email);
  const challengeId = String(payload && payload.challengeId || '').trim();
  const code = String(payload && payload.otp || '').replace(/\D/g, '');
  if (!challengeId || code.length !== 6) {
    throw registrationError('Enter the six-digit verification code.');
  }

  const { key, data: challenge } = await readRegistrationChallenge(env, email);
  const now = Date.now();
  if (!challenge.challengeId || challenge.challengeId !== challengeId || challenge.consumed) {
    throw registrationError('This verification request is no longer valid. Request a new code.');
  }
  if (now > Number(challenge.expiresAt || 0)) {
    throw registrationError('That code has expired. Request a new one.');
  }
  if (challenge.verified) return { verified: true, challengeId, expiresIn: REGISTRATION_TTL_SECONDS };

  const attempts = Number(challenge.attempts || 0);
  if (attempts >= REGISTRATION_MAX_ATTEMPTS) {
    throw registrationError('Too many incorrect attempts. Request a new code.', 429);
  }

  const receivedHash = await digestHex(`${challengeId}:${code}`);
  if (receivedHash !== challenge.codeHash) {
    await env.EMAIL_CONFIG.put(key, JSON.stringify({
      ...challenge,
      attempts: attempts + 1,
    }), { expirationTtl: Math.max(60, Math.ceil((challenge.expiresAt - now) / 1000)) });
    if (attempts + 1 >= REGISTRATION_MAX_ATTEMPTS) {
      throw registrationError('Too many incorrect attempts. Request a new code.', 429);
    }
    throw registrationError('Incorrect code. Please try again.');
  }

  await env.EMAIL_CONFIG.put(key, JSON.stringify({
    ...challenge,
    verified: true,
    verifiedAt: now,
  }), { expirationTtl: Math.max(60, Math.ceil((challenge.expiresAt - now) / 1000)) });
  return { verified: true, challengeId, expiresIn: Math.floor((challenge.expiresAt - now) / 1000) };
}

async function createRegistrationAccount(env, payload) {
  const email = registrationEmail(payload && payload.email);
  const password = String(payload && payload.password || '');
  const challengeId = String(payload && payload.challengeId || '').trim();
  if (password.length < 8) throw registrationError('Password must be at least 8 characters.');
  if (!challengeId) throw registrationError('Verify your email before creating the account.');

  const { key, data: challenge } = await readRegistrationChallenge(env, email);
  if (!challenge.challengeId || challenge.challengeId !== challengeId) {
    throw registrationError('This verification request is no longer valid. Request a new code.');
  }
  if (challenge.consumed) {
    if (challenge.firebaseUid) {
      return {
        created: true,
        email,
        uid: challenge.firebaseUid,
        reusedExisting: challenge.reusedExisting === true,
        alreadyCreated: true,
      };
    }
    throw registrationError('This verification request is no longer valid. Request a new code.');
  }
  if (!challenge.verified || Date.now() > Number(challenge.expiresAt || 0)) {
    throw registrationError('Verify your email before creating the account.');
  }

  const apiKey = String(env.FIREBASE_WEB_API_KEY || '').trim();
  if (!apiKey) throw new Error('Firebase authentication is not configured on the email Worker.');
  const response = await fetch(`${FIREBASE_SIGNUP_URL}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const body = await response.json().catch(() => ({}));
  let uid = '';
  let reusedExisting = false;
  if (!response.ok) {
    const firebaseError = String(body && body.error && body.error.message || '');
    if (firebaseError === 'EMAIL_EXISTS') {
      const existingUser = await firebaseAdminFindUserByEmail(env, email);
      if (!existingUser || existingUser.disabled || !existingUser.localId) {
        throw registrationError('That email is already registered. Sign in instead.', 409);
      }
      uid = String(existingUser.localId);
      reusedExisting = true;
    } else {
      throw new Error(firebaseError || 'Firebase could not create the account.');
    }
  } else {
    uid = String(body.localId || '');
  }

  if (!uid) throw new Error('Firebase did not return an account ID.');
  try {
    await firebaseAdminSetEmailVerified(env, uid);
  } catch (_) {
    if (!reusedExisting) {
      try {
        await firebaseAdminDeleteAuthUser(env, uid);
      } catch (cleanupError) {
        console.warn('SmartQuiz could not clean up an unverified registration account:', cleanupError.message);
      }
    }
    throw new Error('Firebase could not confirm the verified email. Please try again.');
  }

  await env.EMAIL_CONFIG.put(key, JSON.stringify({
    ...challenge,
    consumed: true,
    firebaseUid: uid,
    reusedExisting,
    consumedAt: Date.now(),
  }), { expirationTtl: REGISTRATION_TTL_SECONDS });
  let welcomeEmailSent = false;
  if (!reusedExisting) {
    try {
      const welcome = await sendWelcomeEmail(env, {
        uid,
        email,
        name: body.displayName || email.split('@')[0],
      });
      welcomeEmailSent = welcome.sent === true;
    } catch (error) {
      console.warn('SmartQuiz welcome email could not be sent:', error.message);
    }
  }
  return { created: true, email, uid, reusedExisting, welcomeEmailSent };
}

async function verifyFirebaseUser(request, env) {
  const token = bearerToken(request);
  if (!token) throw new Error('Authentication required.');

  const apiKey = String(env.FIREBASE_WEB_API_KEY || '').trim();
  if (!apiKey) throw new Error('Firebase authentication is not configured on the email Worker.');

  const response = await fetch(`${FIREBASE_LOOKUP_URL}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token }),
  });
  const body = await response.json().catch(() => ({}));
  const user = body && Array.isArray(body.users) ? body.users[0] : null;

  if (!response.ok || !user || !user.email) {
    throw new Error('Your Firebase session is invalid or expired. Sign in again.');
  }
  return {
    email: String(user.email).trim().toLowerCase(),
    uid: String(user.localId || ''),
    displayName: String(user.displayName || ''),
    emailVerified: user.emailVerified !== false,
  };
}

async function sendBrevoMessage(env, { recipient, subject, htmlContent, textContent, headers }) {
  const config = await getBrevoConfig(env);
  const apiKey = config.apiKey;
  const fromEmail = config.fromEmail;
  const fromName = config.fromName;

  if (!apiKey || !fromEmail) {
    throw new Error('Brevo is not configured on the Cloudflare Worker.');
  }
  const normalizedRecipient = String(recipient || '').trim().toLowerCase();
  if (!isEmail(normalizedRecipient)) {
    throw new Error('A valid recipient email address is required.');
  }

  const response = await fetch(BREVO_EMAIL_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'api-key': apiKey,
    },
    body: JSON.stringify({
      sender: { name: fromName, email: fromEmail },
      to: [{ email: normalizedRecipient }],
      subject,
      htmlContent,
      textContent,
      ...(headers && Object.keys(headers).length ? { headers } : {}),
    }),
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = body && body.message ? ` ${body.message}` : '';
    throw new Error(`Brevo rejected the email.${detail}`);
  }
  if (!body || !body.messageId) {
    throw new Error('Brevo accepted the request without returning a message ID. Check the Brevo activity log.');
  }
  return {
    messageId: String(body.messageId),
    recipient: normalizedRecipient,
    sender: fromEmail,
  };
}

function escapeEmailHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

function emailShell(preheader, content, unsubscribeUrl) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3f4f8;font-family:Arial,Helvetica,sans-serif;color:#1f2437">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escapeEmailHtml(preheader)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f3f4f8;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;background:#ffffff;border:1px solid #e5e7ef;border-radius:18px;overflow:hidden">
<tr><td style="padding:24px 32px;background:#25235b;color:#ffffff">
<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
<td align="center" width="38" height="38" style="width:38px;height:38px;border-radius:12px;background:#7770f2;color:#ffffff;font-size:17px;font-weight:700">S</td>
<td style="padding-left:12px;font-size:19px;font-weight:700;letter-spacing:.2px">SmartQuiz</td>
</tr></table></td></tr>
<tr><td style="padding:32px">${content}</td></tr>
<tr><td style="padding:20px 32px;border-top:1px solid #eceef4;background:#fafaff;color:#70758a;font-size:12px;line-height:1.7">
<p style="margin:0 0 8px">You received this email because you used SmartQuiz.</p>
<a href="${unsubscribeUrl}" style="color:#5953c9;text-decoration:underline">Unsubscribe from optional product updates</a>
<span style="color:#70758a">. Account and security emails, such as verification codes, may still be sent when needed.</span>
</td></tr></table>
<p style="margin:18px 0 0;color:#8b8fa0;font-size:11px;line-height:1.6">SmartQuiz · Learn, practise, and create with confidence</p>
</td></tr></table></body></html>`;
}

function otpEmailContent({ code, intro, unsubscribeUrl }) {
  const html = emailShell(
    'Your SmartQuiz verification code is ready.',
    `<p style="margin:0 0 8px;color:#6b6f82;font-size:13px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase">Security check</p>
<h1 style="margin:0 0 14px;color:#20233a;font-size:26px;line-height:1.25">Your verification code</h1>
<p style="margin:0 0 24px;color:#62677c;font-size:15px;line-height:1.7">${intro}</p>
<div style="margin:0 0 22px;padding:20px 12px;border:1px solid #e4e5f6;border-radius:14px;background:#f6f6ff;text-align:center">
<span style="color:#38358d;font-family:Arial,Helvetica,sans-serif;font-size:34px;font-weight:700;letter-spacing:10px">${escapeEmailHtml(code)}</span>
</div>
<p style="margin:0 0 8px;color:#62677c;font-size:14px;line-height:1.7">This code expires in <strong style="color:#292d43">10 minutes</strong>. For your security, never share it with anyone.</p>
<p style="margin:0;color:#8a8ea0;font-size:13px;line-height:1.7">If you didn’t request this code, you can safely ignore this email.</p>`,
    unsubscribeUrl,
  );
  return {
    html,
    text: `${intro}\n\nYour SmartQuiz verification code is ${code}. It expires in 10 minutes. Never share this code. If you did not request it, ignore this email.\n\nUnsubscribe from optional product updates: ${unsubscribeUrl}\nAccount and security emails may still be sent when needed.`,
  };
}

function welcomeEmailContent({ name, unsubscribeUrl }) {
  const safeName = escapeEmailHtml(name || 'there');
  const loginUrl = `${SMARTQUIZ_BASE_URL}/login.html`;
  const quizUrl = `${SMARTQUIZ_BASE_URL}/quiz-setup.html`;
  const studyUrl = `${SMARTQUIZ_BASE_URL}/studyhub-dashboard.html`;
  const tutorUrl = `${SMARTQUIZ_BASE_URL}/ai-teacher.html`;
  const libraryUrl = `${SMARTQUIZ_BASE_URL}/library.html`;
  const docsUrl = `${SMARTQUIZ_BASE_URL}/docs-gen.html`;
  const html = emailShell(
    'Welcome to SmartQuiz. Here is how to get started.',
    `<p style="margin:0 0 8px;color:#6b6f82;font-size:13px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase">Your learning workspace is ready</p>
<h1 style="margin:0 0 14px;color:#20233a;font-size:27px;line-height:1.25">Welcome to SmartQuiz, ${safeName}</h1>
<p style="margin:0 0 22px;color:#62677c;font-size:15px;line-height:1.7">Your account has been created. Use SmartQuiz to turn what you’re learning into practice, clearer explanations, and a study routine that works for you.</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 22px">
<tr><td style="padding:13px 0;border-bottom:1px solid #eceef4"><a href="${quizUrl}" style="color:#38358d;font-size:15px;font-weight:700;text-decoration:none">Create an AI quiz</a><p style="margin:5px 0 0;color:#70758a;font-size:13px;line-height:1.6">Enter a topic or use your study material, then review and share your quiz.</p></td></tr>
<tr><td style="padding:13px 0;border-bottom:1px solid #eceef4"><a href="${studyUrl}" style="color:#38358d;font-size:15px;font-weight:700;text-decoration:none">Build a study routine</a><p style="margin:5px 0 0;color:#70758a;font-size:13px;line-height:1.6">Use study notes, flashcards, a Pomodoro timer, and mock exams in the Study Hub.</p></td></tr>
<tr><td style="padding:13px 0;border-bottom:1px solid #eceef4"><a href="${tutorUrl}" style="color:#38358d;font-size:15px;font-weight:700;text-decoration:none">Ask the AI Teacher</a><p style="margin:5px 0 0;color:#70758a;font-size:13px;line-height:1.6">Get explanations, ask follow-up questions, and work through difficult topics.</p></td></tr>
<tr><td style="padding:13px 0;border-bottom:1px solid #eceef4"><a href="${docsUrl}" style="color:#38358d;font-size:15px;font-weight:700;text-decoration:none">Turn documents into study resources</a><p style="margin:5px 0 0;color:#70758a;font-size:13px;line-height:1.6">Upload a PDF or Word document to create summaries, study guides, FAQs, and key points.</p></td></tr>
<tr><td style="padding:13px 0"><a href="${libraryUrl}" style="color:#38358d;font-size:15px;font-weight:700;text-decoration:none">Explore the learning library</a><p style="margin:5px 0 0;color:#70758a;font-size:13px;line-height:1.6">Browse learning resources and keep useful materials close to your studies.</p></td></tr>
</table>
<p style="margin:0 0 12px;color:#20233a;font-size:15px;font-weight:700">Getting started</p>
<ol style="margin:0 0 24px;padding-left:20px;color:#62677c;font-size:14px;line-height:1.8">
<li>Sign in with the email and password you just created.</li>
<li>Choose a quiz, the Study Hub, or the AI Teacher from the app navigation.</li>
<li>Start with a topic you’re studying, then save or share what you make.</li>
</ol>
<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" style="border-radius:10px;background:#514bd0">
<a href="${loginUrl}" style="display:inline-block;padding:13px 22px;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none">Sign in to SmartQuiz</a>
</td></tr></table>
<p style="margin:22px 0 0;color:#85899a;font-size:12px;line-height:1.6">You can return to your account setup any time if you haven’t finished your learning profile yet.</p>`,
    unsubscribeUrl,
  );
  return {
    html,
    text: `Welcome to SmartQuiz, ${name || 'there'}!\n\nYour account has been created. Here are some ways to get started:\n\n• Create AI quizzes from a topic or study material, then review and share them: ${quizUrl}\n• Use study notes, flashcards, a Pomodoro timer, and mock exams in the Study Hub: ${studyUrl}\n• Ask the AI Teacher for explanations and help with difficult topics: ${tutorUrl}\n• Turn PDF and Word files into summaries, study guides, FAQs, and key points: ${docsUrl}\n• Browse study resources in the learning library: ${libraryUrl}\n\nSign in with your new email and password: ${loginUrl}\n\nUnsubscribe from optional product updates: ${unsubscribeUrl}\nAccount and security emails may still be sent when needed.`,
  };
}

async function emailUnsubscribeUrl(env, email) {
  if (!env.EMAIL_CONFIG) throw new Error('Email preference storage is not configured on the Cloudflare Worker.');
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!isEmail(normalizedEmail)) throw new Error('A valid recipient email address is required.');
  const preferenceKey = `${EMAIL_PREFERENCES_PREFIX}${await digestHex(normalizedEmail)}`;
  const preferences = await env.EMAIL_CONFIG.get(preferenceKey, 'json') || {
    email: normalizedEmail,
    productUpdatesOptOut: false,
  };
  let token = String(preferences.unsubscribeToken || '');
  if (!token) {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    token = Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join('');
    preferences.unsubscribeToken = token;
    await env.EMAIL_CONFIG.put(preferenceKey, JSON.stringify(preferences));
    await env.EMAIL_CONFIG.put(
      `${EMAIL_UNSUBSCRIBE_PREFIX}${await digestHex(token)}`,
      JSON.stringify({ preferenceKey }),
    );
  }
  return `${EMAIL_PREFERENCES_URL}?token=${encodeURIComponent(token)}`;
}

async function unsubscribeFromProductUpdates(env, tokenValue) {
  const token = String(tokenValue || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw registrationError('This unsubscribe link is invalid or incomplete.', 400);
  }
  if (!env.EMAIL_CONFIG) throw new Error('Email preference storage is not configured on the Cloudflare Worker.');
  const tokenRecord = await env.EMAIL_CONFIG.get(
    `${EMAIL_UNSUBSCRIBE_PREFIX}${await digestHex(token)}`,
    'json',
  );
  if (!tokenRecord || !tokenRecord.preferenceKey) {
    throw registrationError('This unsubscribe link is invalid or has expired.', 404);
  }
  const preferences = await env.EMAIL_CONFIG.get(tokenRecord.preferenceKey, 'json');
  if (!preferences) throw registrationError('This unsubscribe link is invalid or has expired.', 404);
  await env.EMAIL_CONFIG.put(tokenRecord.preferenceKey, JSON.stringify({
    ...preferences,
    productUpdatesOptOut: true,
    productUpdatesUnsubscribedAt: Date.now(),
  }));
  return { unsubscribed: true };
}

async function sendWelcomeEmail(env, user) {
  const uid = String(user && user.uid || '').trim();
  const email = String(user && user.email || '').trim().toLowerCase();
  if (!uid || !isEmail(email)) throw new Error('A valid account is required to send the welcome email.');
  if (!env.EMAIL_CONFIG) throw new Error('Email preference storage is not configured on the Cloudflare Worker.');

  const id = await digestHex(uid);
  const sentKey = `${WELCOME_SENT_PREFIX}${id}`;
  if (await env.EMAIL_CONFIG.get(sentKey)) return { sent: true, alreadySent: true };
  const lockKey = `${WELCOME_LOCK_PREFIX}${id}`;
  if (await env.EMAIL_CONFIG.get(lockKey)) return { sent: false, inProgress: true };
  const claimId = crypto.randomUUID();
  await env.EMAIL_CONFIG.put(lockKey, claimId, { expirationTtl: 120 });

  try {
    const unsubscribeUrl = await emailUnsubscribeUrl(env, email);
    const name = String(user.name || user.displayName || email.split('@')[0]).trim();
    const content = welcomeEmailContent({ name, unsubscribeUrl });
    const result = await sendBrevoMessage(env, {
      recipient: email,
      subject: 'Welcome to SmartQuiz — let’s get started',
      htmlContent: content.html,
      textContent: content.text,
      headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>` },
    });
    await env.EMAIL_CONFIG.put(sentKey, JSON.stringify({
      email,
      messageId: result.messageId,
      sentAt: Date.now(),
    }));
    await env.EMAIL_CONFIG.delete(lockKey);
    return { sent: true, accepted: true, ...result };
  } catch (error) {
    const activeClaim = await env.EMAIL_CONFIG.get(lockKey);
    if (activeClaim === claimId) await env.EMAIL_CONFIG.delete(lockKey);
    throw error;
  }
}

async function getBrevoConfig(env) {
  let stored = {};
  if (env.EMAIL_CONFIG) {
    stored = await env.EMAIL_CONFIG.get(BREVO_CONFIG_KEY, 'json').catch(() => ({})) || {};
  }
  return {
    apiKey: String(stored.apiKey || env.BREVO_API_KEY || '').trim(),
    fromEmail: String(stored.fromEmail || env.BREVO_FROM_EMAIL || '').trim(),
    fromName: String(stored.fromName || env.BREVO_FROM_NAME || 'SmartQuiz').trim(),
  };
}

async function saveBrevoConfig(env, payload) {
  if (!env.EMAIL_CONFIG) {
    throw new Error('Admin-managed email storage is not configured on the Cloudflare Worker.');
  }
  const apiKey = String(payload && payload.apiKey || '').trim();
  const fromEmail = String(payload && payload.fromEmail || '').trim();
  const fromName = String(payload && payload.fromName || 'SmartQuiz').trim();
  if (!apiKey) throw new Error('Add a Brevo API key in Admin Settings first.');
  if (!isEmail(fromEmail)) throw new Error('Add a valid verified sender email in Admin Settings first.');
  await env.EMAIL_CONFIG.put(BREVO_CONFIG_KEY, JSON.stringify({ apiKey, fromEmail, fromName }));
  return { saved: true, configured: true, sender: fromEmail };
}


function base64UrlEncodeBytes(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlEncodeText(value) {
  return base64UrlEncodeBytes(new TextEncoder().encode(String(value)));
}

function pemToBase64(pem) {
  return String(pem)
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
}

async function createGoogleAccessToken(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    throw new Error('Firebase service account is not configured on the Cloudflare Worker.');
  }

  let account;
  try {
    account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  } catch (_) {
    throw new Error('The Firebase service account secret is invalid JSON.');
  }

  const clientEmail = String(account.client_email || '').trim();
  const privateKeyPem = String(account.private_key || '').trim();

  if (!clientEmail || !privateKeyPem) {
    throw new Error('The Firebase service account is missing client_email or private_key.');
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncodeText(JSON.stringify({
    alg: 'RS256',
    typ: 'JWT',
  }));

  const claim = base64UrlEncodeText(JSON.stringify({
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));

  const unsignedToken = `${header}.${claim}`;

  const binaryKey = Uint8Array.from(
    atob(pemToBase64(privateKeyPem)),
    character => character.charCodeAt(0),
  );

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    binaryKey.buffer,
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256',
    },
    false,
    ['sign'],
  );

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(unsignedToken),
  );

  const assertion = `${unsignedToken}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  const body = await response.json().catch(() => ({}));

  if (!response.ok || !body.access_token) {
    throw new Error(
      `Google authentication failed.${body.error_description ? ` ${body.error_description}` : ''}`,
    );
  }

  return String(body.access_token);
}

async function firebaseAdminDeleteAuthUser(env, uid) {
  const accessToken = await createGoogleAccessToken(env);
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();

  if (!projectId) {
    throw new Error('Firebase project ID is not configured on the Cloudflare Worker.');
  }

  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:delete`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        localId: uid,
      }),
    },
  );

  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    const detail =
      body && body.error && body.error.message
        ? ` ${body.error.message}`
        : '';

    if (
      body &&
      body.error &&
      String(body.error.message || '').includes('USER_NOT_FOUND')
    ) {
      return { deleted: false, alreadyMissing: true };
    }

    throw new Error(`Firebase Authentication deletion failed.${detail}`);
  }

  return { deleted: true };
}

async function firebaseAdminIdentityRequest(env, action, payload) {
  const accessToken = await createGoogleAccessToken(env);
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  if (!projectId) {
    throw new Error('Firebase project ID is not configured on the Cloudflare Worker.');
  }

  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/${action}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload || {}),
    },
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Firebase Authentication ${action} failed.`);
  }
  return body;
}

async function firebaseAdminFindUserByEmail(env, email) {
  const result = await firebaseAdminIdentityRequest(env, 'accounts:lookup', {
    email: [String(email || '').trim().toLowerCase()],
  });
  const users = Array.isArray(result.users) ? result.users : [];
  return users.find(user => String(user.email || '').trim().toLowerCase() === String(email || '').trim().toLowerCase()) || null;
}

async function firebaseAdminSetEmailVerified(env, uid) {
  await firebaseAdminIdentityRequest(env, 'accounts:update', {
    localId: String(uid || ''),
    emailVerified: true,
  });
}

async function firestoreDeleteDocument(env, documentPath, accessToken) {
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();

  const response = await fetch(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${documentPath}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  );

  if (response.ok || response.status === 404) {
    return true;
  }

  const body = await response.json().catch(() => ({}));
  const detail =
    body && body.error && body.error.message
      ? ` ${body.error.message}`
      : '';

  throw new Error(`Firestore deletion failed.${detail}`);
}

async function firestoreGetDocument(env, documentPath, accessToken) {
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();

  const response = await fetch(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${documentPath}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  );

  if (response.status === 404) return null;

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const detail =
      body && body.error && body.error.message
        ? ` ${body.error.message}`
        : '';
    throw new Error(`Firestore read failed.${detail}`);
  }

  return response.json();
}

async function deleteAdminUserData(env, uid, actorUid) {
  const cleanUid = String(uid || '').trim();

  if (!cleanUid || cleanUid.length > 128) {
    throw new Error('A valid user ID is required.');
  }

  if (cleanUid === String(actorUid || '').trim()) {
    throw new Error('The administrator account cannot be deleted from this panel.');
  }

  const accessToken = await createGoogleAccessToken(env);

  const userDoc = await firestoreGetDocument(
    env,
    `users/${encodeURIComponent(cleanUid)}`,
    accessToken,
  );

  const socialDoc = await firestoreGetDocument(
    env,
    `social_profiles/${encodeURIComponent(cleanUid)}`,
    accessToken,
  );

  const userFields = userDoc && userDoc.fields ? userDoc.fields : {};
  const socialFields = socialDoc && socialDoc.fields ? socialDoc.fields : {};

  const targetEmail =
    (userFields.email && userFields.email.stringValue) ||
    (socialFields.email && socialFields.email.stringValue) ||
    '';

  const adminEmail = String(
    env.ADMIN_EMAIL || 'daramolapeter98@gmail.com',
  ).trim().toLowerCase();

  if (String(targetEmail).trim().toLowerCase() === adminEmail) {
    throw new Error('The administrator account cannot be deleted from this panel.');
  }

  const deletionResults = await Promise.all([
    firestoreDeleteDocument(env, `users/${encodeURIComponent(cleanUid)}`, accessToken),
    firestoreDeleteDocument(env, `social_profiles/${encodeURIComponent(cleanUid)}`, accessToken),
    firestoreDeleteDocument(env, `studyco_presence/${encodeURIComponent(cleanUid)}`, accessToken),
    firestoreDeleteDocument(env, `social_user_blocks/${encodeURIComponent(cleanUid)}`, accessToken),
  ]);

  const authResult = await firebaseAdminDeleteAuthUser(env, cleanUid);

  return {
    deleted: true,
    deletedAuthenticationAccount: !!authResult.deleted,
    alreadyMissingAuthenticationAccount: !!authResult.alreadyMissing,
    deletedUserDocuments: deletionResults.filter(Boolean).length,
    uid: cleanUid,
  };
}

async function handleEmail(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response('', { status: 204, headers: corsHeaders(request, env) });
  }
  if (request.method !== 'POST') {
    return json(request, env, { error: 'Use POST for email actions.' }, 405);
  }

  try {
    const payload = await request.json().catch(() => ({}));
    const kind = String(payload && payload.kind || '');
    if (kind === 'unsubscribe') {
      return json(request, env, await unsubscribeFromProductUpdates(env, payload.token));
    }
    if (kind === 'registration_otp_send') {
      return json(request, env, await sendRegistrationOtp(env, payload));
    }
    if (kind === 'registration_otp_verify') {
      return json(request, env, await verifyRegistrationOtp(env, payload));
    }
    if (kind === 'registration_create') {
      return json(request, env, await createRegistrationAccount(env, payload));
    }

    const user = await verifyFirebaseUser(request, env);
    const adminEmail = String(env.ADMIN_EMAIL || 'daramolapeter98@gmail.com').trim().toLowerCase();

    if (kind === 'admin_delete_user') {
      if (user.email !== adminEmail) {
        return json(request, env, { error: 'Admin access required.' }, 403);
      }

      const uid = String(payload && payload.uid || '').trim();

      if (!uid || uid.length > 128) {
        return json(request, env, { error: 'A valid user ID is required.' }, 400);
      }

      const result = await deleteAdminUserData(env, uid, user.uid);

      return json(request, env, result);
    }

    if (kind === 'welcome') {
      return json(request, env, await sendWelcomeEmail(env, user));
    }

    if (kind === 'config') {
      if (user.email !== adminEmail) {
        return json(request, env, { error: 'Admin access required.' }, 403);
      }
      const result = await saveBrevoConfig(env, payload);
      return json(request, env, result);
    }

    if (kind === 'test') {
      if (user.email !== adminEmail) {
        return json(request, env, { error: 'Admin access required.' }, 403);
      }
      const recipient = String(payload && payload.recipient || user.email).trim().toLowerCase();
      if (!isEmail(recipient)) {
        return json(request, env, { error: 'Enter a valid test recipient email.' }, 400);
      }
      const result = await sendBrevoMessage(env, {
        recipient,
        subject: 'SmartQuiz Brevo test email',
        htmlContent: '<div style="font-family:Arial,sans-serif;line-height:1.6"><h2>Brevo is connected</h2><p>Your SmartQuiz email configuration is working correctly.</p></div>',
        textContent: 'Brevo is connected. Your SmartQuiz email configuration is working correctly.',
      });
      return json(request, env, { sent: true, accepted: true, ...result });
    }

    if (kind === 'otp') {
      const code = String(payload && payload.code || '').replace(/\D/g, '');
      if (code.length !== 6) {
        return json(request, env, { error: 'A valid six-digit OTP is required.' }, 400);
      }
      const passwordChange = String(payload && payload.purpose || '') === 'password_change';
      const subject = passwordChange ? 'Your SmartQuiz password change code' : 'Your SmartQuiz verification code';
      const intro = passwordChange
        ? 'Enter this code to continue changing your SmartQuiz password:'
        : 'Enter this code to finish verifying your SmartQuiz account:';
      const unsubscribeUrl = await emailUnsubscribeUrl(env, user.email);
      const content = otpEmailContent({ code, intro, unsubscribeUrl });
      const result = await sendBrevoMessage(env, {
        recipient: user.email,
        subject,
        htmlContent: content.html,
        textContent: content.text,
        headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>` },
      });
      return json(request, env, { sent: true, accepted: true, ...result });
    }

    return json(request, env, { error: 'Unknown email action.' }, 400);
  } catch (error) {
    console.error('Cloudflare Brevo Worker error:', error);
    return json(request, env, { error: error.message || 'Email service is unavailable.' }, Number(error && error.httpStatus) || 502);
  }
}


const SOCIAL_COURSES = [
 ['Agricultural Science','Explain crop rotation, soil fertility, and how legumes enrich soil through nitrogen fixation. Give a Nigerian farming example.'],
 ['Meteorology and Climate Science','Teach how cumulus, stratus, and cirrus clouds form, and what weather they may signal.'],
 ['Computer Science','Explain binary search and why its complexity is O(log n).'], ['Medicine','Explain how vaccines train immune memory.'],
 ['Civil Engineering','Explain concrete compression strength and steel tensile strength.'], ['Economics','Explain inflation and purchasing power.'],
 ['Law','Explain the difference between constitution, statute, and regulation in Nigeria.'], ['Physics','Explain energy conservation using a pendulum.'],
 ['Biochemistry','Explain enzyme specificity and the effect of temperature and pH.'], ['Electrical Engineering','Explain Ohm’s law with a simple circuit.'],
];
const SOCIAL_NEWS_SOURCES = [
 ['NELFUND','https://nelf.gov.ng/'],['NASS','https://nass.gov.ng/'],['Punch Nigeria','https://punchng.com/'],['Guardian Nigeria','https://guardian.ng/'],
 ['BBC Sport Football','https://www.bbc.com/sport/football'],['ESPN Football','https://www.espn.com/soccer/'],['WWE','https://www.wwe.com/news'],['Olympics','https://olympics.com/en/news']
];
function fsValue(v){if(v===null||v===undefined)return{nullValue:null};if(typeof v==='boolean')return{booleanValue:v};if(typeof v==='number')return{integerValue:String(v)};if(Array.isArray(v))return{arrayValue:{values:v.map(fsValue)}};if(typeof v==='object')return{mapValue:{fields:Object.fromEntries(Object.entries(v).map(([k,x])=>[k,fsValue(x)]))}};return{stringValue:String(v)}}
function fsDecode(v){if(!v)return null;if('stringValue'in v)return v.stringValue;if('integerValue'in v)return Number(v.integerValue);if('booleanValue'in v)return v.booleanValue;if('arrayValue'in v)return(v.arrayValue.values||[]).map(fsDecode);if('mapValue'in v)return Object.fromEntries(Object.entries(v.mapValue.fields||{}).map(([k,x])=>[k,fsDecode(x)]));return null}
function fsFields(x){return Object.fromEntries(Object.entries(x).map(([k,v])=>[k,fsValue(v)]))}
async function socialPatch(env,path,fields,token){const project=String(env.FIREBASE_PROJECT_ID||'').trim(),base=`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/(default)/documents/${path}`,mask=Object.keys(fields).map(k=>`updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');const r=await fetch(`${base}?${mask}`,{method:'PATCH',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({fields:fsFields(fields)})});if(!r.ok)throw new Error(`Firestore automation settings write failed (${r.status}).`);return r.json()}
async function socialCreate(env,collection,fields,token){const project=String(env.FIREBASE_PROJECT_ID||'').trim(),r=await fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/(default)/documents/${collection}`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({fields:fsFields(fields)})});if(!r.ok)throw new Error(`Dara Social post write failed (${r.status}).`);return r.json()}
async function socialText(env,prompt,keys){const messages=[{role:'system',content:'Write accurate, valuable educational content in 100-150 words. Never invent current news.'},{role:'user',content:prompt}];const configured=await runConfiguredAI(env,'darasocial',messages,{maxTokens:380,temperature:.4});if(configured&&configured.result){const text=String(configured.result.choices?.[0]?.message?.content||'').trim();if(text)return text}for(const key of keys.filter(k=>typeof k==='string'&&k.length>20)){try{const r=await fetch('https://api.groq.com/openai/v1/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify({model:'openai/gpt-oss-20b',messages,temperature:.4,max_tokens:380})});if(r.ok){const text=(await r.json()).choices?.[0]?.message?.content?.trim();if(text)return text}}catch(_){}}return''}
async function socialImage(env,prompt,token){try{const bucket=String(env.FIREBASE_STORAGE_BUCKET||'').trim();if(!bucket||!env.AI)return'';const out=await env.AI.run(env.CF_IMAGE_MODEL||'@cf/black-forest-labs/flux-1-schnell',{prompt:`Educational social media illustration, square composition, clear subject, no text: ${prompt}`});if(!out?.image)return'';const bytes=new Uint8Array(out.image),objectName=`darasocial/automated/${Date.now()}-${crypto.randomUUID()}.png`,downloadToken=crypto.randomUUID(),boundary=`sq-${crypto.randomUUID()}`,metadata={name:objectName,contentType:'image/png',metadata:{firebaseStorageDownloadTokens:downloadToken}},body=new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: image/png\r\n\r\n`,bytes,`\r\n--${boundary}--`]);const response=await fetch(`https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=multipart`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':`multipart/related; boundary=${boundary}`},body});if(!response.ok)return'';return`https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectName)}?alt=media&token=${downloadToken}`}catch(_){return''}}
async function runSocialAutomation(env,cron){const token=await createGoogleAccessToken(env),[pd,md]=await Promise.all([firestoreGetDocument(env,'settings/private',token),firestoreGetDocument(env,'settings/main',token)]),priv=Object.fromEntries(Object.entries(pd?.fields||{}).map(([k,v])=>[k,fsDecode(v)])),main=Object.fromEntries(Object.entries(md?.fields||{}).map(([k,v])=>[k,fsDecode(v)])),now=Date.now();const courseDue=cron==='*/30 * * * *'&&priv.darasocial_course_enabled!==false&&now-(Date.parse(priv.darasocial_course_last_post_at)||0)>=Math.max(30,Number(priv.darasocial_course_interval_minutes)||30)*60000,newsDue=cron==='0 */5 * * *'&&priv.darasocial_news_enabled!==false&&now-(Date.parse(priv.darasocial_news_last_post_at)||0)>=Math.max(1,Number(priv.darasocial_news_interval_hours)||5)*3600000;if(!courseDue&&!newsDue)return;const keys=[...(Array.isArray(priv.darasocial_post_slot)?priv.darasocial_post_slot:[]),...(Array.isArray(main.groq_keys)?main.groq_keys:[]),...(Array.isArray(main.mistral_keys)?main.mistral_keys:[])];
 if(courseDue){const ix=(Number(priv.darasocial_course_index)||0)%SOCIAL_COURSES.length,[course,brief]=SOCIAL_COURSES[ix],content=await socialText(env,`Course: ${course}. Explain: ${brief} Include broad, useful, correct learning content.`,keys);if(content){const imageUrl=await socialImage(env,`${course}: ${brief}`,token),stamp=new Date().toISOString();await socialCreate(env,'studyco_posts',{userId:'system_darasocial',content:`📘 ${course}

${content}

#DaraSocial #LearnEveryDay`,imageUrl,bgTemplateId:'',fileUrl:'',fileName:'',linkUrl:'',status:'published',likeCount:0,commentCount:0,createdAt:stamp,updatedAt:stamp,automated:true,automationType:'course'},token);await socialPatch(env,'settings/private',{darasocial_course_last_post_at:stamp,darasocial_course_index:(ix+1)%SOCIAL_COURSES.length},token)}}
 if(newsDue){const ix=(Number(priv.darasocial_news_index)||0)%SOCIAL_NEWS_SOURCES.length,[source,url]=SOCIAL_NEWS_SOURCES[ix];let excerpt='';try{const r=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0 SmartQuizEducationBot/1.0'}});if(r.ok)excerpt=(await r.text()).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&nbsp;|&#160;/g,' ').replace(/\s+/g,' ').slice(0,8000)}catch(_){}const content=await socialText(env,`Source ${source}: ${url}. Page text: ${excerpt||'No current page excerpt available.'}. Write a cautious news/sports explainer. Only state facts present in the excerpt. If no story is clear, say this is background, not breaking news.`,keys);if(content){const stamp=new Date().toISOString();await socialCreate(env,'studyco_posts',{userId:'system_darasocial',content:`📰 ${source}

${content}

Source: ${url}
#DaraSocial #Nigeria`,imageUrl:'',bgTemplateId:'',fileUrl:'',fileName:'',linkUrl:url,status:'published',likeCount:0,commentCount:0,createdAt:stamp,updatedAt:stamp,automated:true,automationType:'news'},token);await socialPatch(env,'settings/private',{darasocial_news_last_post_at:stamp,darasocial_news_index:(ix+1)%SOCIAL_NEWS_SOURCES.length},token)}}
}


  /* ── Web search proxy: server-side DuckDuckGo lite scrape, CORS-open ── */
  async function handleWebSearch(request, env) {
    const url = new URL(request.url);
    const q = (url.searchParams.get('q') || '').trim();
    if (!q) return new Response(JSON.stringify({ error: 'missing q' }), { status: 400, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    /* Serve a fresh cached result when we already searched this query (30 min TTL) */
    const CACHE_KEY = 'websearch:' + q.toLowerCase();
    try {
      if (env.EMAIL_CONFIG) {
        const cached = await env.EMAIL_CONFIG.get(CACHE_KEY);
        if (cached) return new Response(cached, { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      }
    } catch (_) {}
    const UAS = [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
      'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36'
    ];
    const ENDPOINTS = [
      (qq) => 'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(qq),
      (qq) => 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(qq),
      (qq) => 'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(qq)
    ];
    let html = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(ENDPOINTS[attempt](q), {
        headers: { 'User-Agent': UAS[attempt % UAS.length], 'Accept-Language': 'en-US,en;q=0.9', 'Accept': 'text/html' },
      });
      if (!res.ok) { await new Promise(r => setTimeout(r, 700 * (attempt + 1))); continue; }
      html = await res.text();
      if (html && html.indexOf('uddg=') !== -1) break;
      html = '';
      await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
    }
    if (!html) {
      /* DDG blocked: fall back to Google News RSS (any query, rarely blocked) */
      try {
        const rssRes = await fetch('https://news.google.com/rss/search?q=' + encodeURIComponent(q) + '&hl=en-US&gl=US&ceid=US:en', { headers: { 'User-Agent': UAS[0] } });
        if (rssRes.ok) {
          const rss = await rssRes.text();
          const items = [...rss.matchAll(/<item>[\s\S]*?<\/item>/g)].slice(0, 12);
          const results = items.map(it => ({
            title: ((it[0].match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || '').trim(),
            link: ((it[0].match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '').trim(),
            snippet: ((it[0].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '').trim()
          })).filter(r => r.title && r.link);
          if (results.length) {
            const ok = JSON.stringify({ query: q, results, source: 'google-news-rss' });
            if (env.EMAIL_CONFIG) { try { await env.EMAIL_CONFIG.put(CACHE_KEY, ok, { expirationTtl: 1800 }); } catch (_) {} }
            return new Response(ok, { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
          }
        }
      } catch (_) {}
      return new Response(JSON.stringify({ query: q, results: [], note: 'search engine temporarily rate-limited, try again shortly' }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    try {
      const results = [];
      const linkRe = /<a[^>]+href="(?:https?:)?\/\/duckduckgo\.com\/l\/\?uddg=([^"&]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
      let m;
      while ((m = linkRe.exec(html)) && results.length < 12) {
        const link = decodeURIComponent(m[1]);
        const title = m[2].replace(/<[^>]+>/g, '').trim();
        if (!title || !/^https?:\/\//.test(link)) continue;
        if (results.some(r => r.link === link)) continue;
        results.push({ title, link });
      }
      /* snippets follow links in order in the lite layout */
      const snipRe = /class="result(?:__|-)snippet[^"]*">([\s\S]*?)<\/(?:td|a)>/g;
      let si = 0, sn;
      while ((sn = snipRe.exec(html)) && si < results.length) {
        const txt = sn[1].replace(/<[^>]+>/g, ' ').replace(/\s{2,}/g, ' ').trim();
        if (txt) results[si].snippet = txt;
        si++;
      }
      const ok = JSON.stringify({ query: q, results });
      if (results.length && env.EMAIL_CONFIG) { try { await env.EMAIL_CONFIG.put(CACHE_KEY, ok, { expirationTtl: 1800 }); } catch (_) {} }
      return new Response(ok, { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e) }), { status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
  }


  /* ── Webpage scraper proxy: returns clean text + extracted emails/phones ── */
  async function handleWebPageScrape(request) {
    const url = new URL(request.url);
    const target = (url.searchParams.get('url') || '').trim();
    if (!/^https?:\/\//.test(target)) return new Response(JSON.stringify({ error: 'bad url' }), { status: 400, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    try {
      const res = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' }, redirect: 'follow' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const html = await res.text();
      const emails = Array.from(new Set((html.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || []).filter(e => !/\.(png|jpg|jpeg|gif|webp|svg)$/i.test(e)))).slice(0, 15);
      const phones = Array.from(new Set((html.match(/\+?\d[\d\s().-]{8,16}\d/g) || []).map(p => p.trim()))).slice(0, 10);
      const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
        .replace(/\s{2,}/g, ' ').trim().slice(0, 6000);
      return new Response(JSON.stringify({ url: target, title: (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [,''])[1].replace(/<[^>]+>/g,'').trim(), emails, phones, text }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e) }), { status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
  }


async function verifyFirebaseAIUser(request, env) {
  const token = bearerToken(request);
  if (!token) throw registrationError('Sign in to use AI generation.', 401);
  const apiKey = String(env.FIREBASE_WEB_API_KEY || '').trim();
  if (!apiKey) throw registrationError('Firebase authentication is not configured on the AI Worker.', 503);
  const response = await fetch(`${FIREBASE_LOOKUP_URL}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token }),
  });
  const body = await response.json().catch(() => ({}));
  const user = body && Array.isArray(body.users) ? body.users[0] : null;
  if (!response.ok || !user || !user.localId) {
    throw registrationError('Your Firebase session is invalid or expired. Sign in again.', 401);
  }
  return { uid: String(user.localId), email: String(user.email || '').trim().toLowerCase() };
}


async function getGroqAIConfig(env) {
  if (!env.EMAIL_CONFIG) return { keys: [], model: '' };
  const stored = await env.EMAIL_CONFIG.get(GROQ_AI_CONFIG_KEY, 'json').catch(() => ({})) || {};
  return {
    keys: Array.isArray(stored.keys) ? stored.keys.filter((key) => typeof key === 'string' && key.startsWith('gsk_') && key.length > 20).slice(0, 20) : [],
    model: String(stored.model || '').trim(),
  };
}

async function handleAIConfig(request, env) {
  if (request.method === 'OPTIONS') {
    if (request.headers.get('Origin') && allowedOrigin(request, env) === 'null') return json(request, env, { error: 'Origin is not allowed.' }, 403);
    return new Response('', { status: 204, headers: corsHeaders(request, env) });
  }
  if (request.method !== 'POST') return json(request, env, { error: 'Use POST to sync AI settings.' }, 405);
  if (request.headers.get('Origin') && allowedOrigin(request, env) === 'null') return json(request, env, { error: 'Origin is not allowed.' }, 403);
  try {
    const user = await verifyFirebaseAIUser(request, env);
    const adminEmail = String(env.ADMIN_EMAIL || 'daramolapeter98@gmail.com').trim().toLowerCase();
    if (user.email !== adminEmail) return json(request, env, { error: 'Admin access required.' }, 403);
    if (!env.EMAIL_CONFIG) return json(request, env, { error: 'Cloudflare KV storage is not configured.' }, 503);
    const payload = await request.json().catch(() => ({}));
    const allowedProviders = new Set(['openai', 'gemini', 'claude', 'deepseek', 'groq', 'mistral', 'huggingface']);
    const normalized = {};
    const source = payload && payload.ai_provider_config && typeof payload.ai_provider_config === 'object'
      ? payload.ai_provider_config : null;
    if (source) {
      for (const [featureId, raw] of Object.entries(source).slice(0, 30)) {
        const id = String(featureId || '').toLowerCase();
        if (!/^[a-z0-9_-]{1,32}$/.test(id) || !raw || typeof raw !== 'object') continue;
        const provider = (value) => allowedProviders.has(String(value || '').toLowerCase()) ? String(value).toLowerCase() : '';
        const keys = {};
        const rawPools = raw.keys && typeof raw.keys === 'object' ? raw.keys : {};
        const cleanPool = (values) => (Array.isArray(values) ? values : [])
          .map((value) => String(value || '').trim())
          .filter((value) => value.length >= 10 && value.length <= 512 && !/[\r\n]/.test(value))
          .slice(0, 50);
        // New format stores independent 50-slot pools per role AND provider.
        // Convert older provider-key maps and the temporary role-array format safely.
        if (rawPools.primary && typeof rawPools.primary === 'object' && !Array.isArray(rawPools.primary)) {
          keys.primary = Object.fromEntries([...allowedProviders].map((provider) => [provider, cleanPool(rawPools.primary[provider])]));
          keys.fallback = Object.fromEntries([...allowedProviders].map((provider) => [provider, cleanPool(rawPools.fallback && rawPools.fallback[provider])]));
        } else if (Array.isArray(rawPools.primary) || Array.isArray(rawPools.fallback)) {
          const primaryProvider = provider(raw.primary) || 'groq';
          const fallbackProvider = provider(raw.fallback);
          keys.primary = Object.fromEntries([...allowedProviders].map((id) => [id, id === primaryProvider ? cleanPool(rawPools.primary) : []]));
          keys.fallback = Object.fromEntries([...allowedProviders].map((id) => [id === fallbackProvider ? cleanPool(rawPools.fallback) : []]));
        } else {
          const legacyPrimary = provider(raw.primary) || 'groq';
          const legacyFallback = provider(raw.fallback);
          keys.primary = Object.fromEntries([...allowedProviders].map((id) => [id, id === legacyPrimary ? cleanPool(rawPools[id]) : []]));
          keys.fallback = Object.fromEntries([...allowedProviders].map((id) => [id, legacyFallback && legacyFallback !== legacyPrimary && id === legacyFallback ? cleanPool(rawPools[id]) : []]));
        }
        normalized[id] = {
          primary: provider(raw.primary) || 'groq',
          model: String(raw.model || '').trim().slice(0, 120),
          fallback: provider(raw.fallback),
          fallbackModel: String(raw.fallbackModel || '').trim().slice(0, 120),
          keys,
          updatedAt: Date.now()
        };
      }
      await env.EMAIL_CONFIG.put('ai-provider-config', JSON.stringify({
        features: normalized,
        updatedAt: Date.now(),
        updatedBy: user.email
      }));
    }

    const special = payload && payload.ai_special_services && typeof payload.ai_special_services === 'object'
      ? payload.ai_special_services : null;
    if (special) {
      const cleanPool = (value, max) => Array.isArray(value)
        ? value.map((key) => String(key || '').trim())
          .filter((key) => key.length >= 10 && key.length <= 512 && !/[\r\n]/.test(key))
          .slice(0, max) : [];
      const creatorImage = special.creatorImage && typeof special.creatorImage === 'object' ? special.creatorImage : {};
      const geminiTTS = special.geminiTTS && typeof special.geminiTTS === 'object' ? special.geminiTTS : {};
      const elevenLabs = special.elevenLabs && typeof special.elevenLabs === 'object' ? special.elevenLabs : {};
      const normalizedSpecial = {
        creatorImage: { keys: cleanPool(creatorImage.keys, 10), model: String(creatorImage.model || 'gemini-3.1-flash-image').trim().slice(0, 120) },
        geminiTTS: { keys: cleanPool(geminiTTS.keys, 5), model: String(geminiTTS.model || 'gemini-2.5-flash-preview-tts').trim().slice(0, 120) },
        elevenLabs: { keys: cleanPool(elevenLabs.keys, 5), model: String(elevenLabs.model || 'eleven_multilingual_v2').trim().slice(0, 120), voiceId: String(elevenLabs.voiceId || '21m00Tcm4TlvDq8ikWAM').trim().slice(0, 80) },
        updatedAt: Date.now(), updatedBy: user.email
      };
      await env.EMAIL_CONFIG.put(AI_SPECIAL_CONFIG_KEY, JSON.stringify(normalizedSpecial));
    }

    // Keep the established Groq sync contract working for older admin pages.
    if (Array.isArray(payload.groq_keys) || Object.prototype.hasOwnProperty.call(payload, 'groq_model')) {
      const rawKeys = Array.isArray(payload.groq_keys) ? payload.groq_keys : [];
      const keys = rawKeys.map((key) => String(key || '').trim()).filter((key) => key.startsWith('gsk_') && key.length > 20).slice(0, 20);
      if (rawKeys.length && !keys.length) return json(request, env, { error: 'No valid Groq API keys were supplied. Check the Groq keys in Admin Settings.' }, 400);
      const model = String(payload.groq_model || '').trim().slice(0, 100);
      await env.EMAIL_CONFIG.put(GROQ_AI_CONFIG_KEY, JSON.stringify({ keys, model, updatedAt: Date.now(), updatedBy: user.email }));
    }
    const featureCount = Object.keys(normalized).length;
    const keyCount = Object.values(normalized).reduce((sum, feature) =>
      sum + ['primary', 'fallback'].reduce((routeTotal, role) =>
        routeTotal + Object.values(feature.keys[role] || {}).reduce((count, keys) => count + (Array.isArray(keys) ? keys.length : 0), 0), 0), 0);
    return json(request, env, { saved: true, featureCount, keyCount });
  } catch (error) {
    return json(request, env, { error: error && error.message ? error.message : 'Could not sync AI settings.' }, Number(error && error.httpStatus) || 500);
  }
}

async function recordAIProviderHealth(env, provider, result) {
  if (!env.EMAIL_CONFIG || !provider) return;
  const safe = {
    provider,
    ok: result.ok === true,
    status: Number(result.status) || 0,
    ms: Number(result.ms) || 0,
    message: String(result.msg || '').replace(/[\r\n\t]/g, ' ').slice(0, 160),
    testedAt: Date.now()
  };
  await env.EMAIL_CONFIG.put('ai-provider-health:' + provider, JSON.stringify(safe));
}

async function handleAIKeyTest(request, env) {
  if (request.method === 'OPTIONS') {
    if (request.headers.get('Origin') && allowedOrigin(request, env) === 'null') return json(request, env, { error: 'Origin is not allowed.' }, 403);
    return new Response('', { status: 204, headers: corsHeaders(request, env) });
  }
  if (request.method !== 'POST') return json(request, env, { error: 'Use POST to test an AI key.' }, 405);
  if (request.headers.get('Origin') && allowedOrigin(request, env) === 'null') return json(request, env, { error: 'Origin is not allowed.' }, 403);
  try {
    const user = await verifyFirebaseAIUser(request, env);
    const adminEmail = String(env.ADMIN_EMAIL || 'daramolapeter98@gmail.com').trim().toLowerCase();
    if (user.email !== adminEmail) return json(request, env, { error: 'Admin access required.' }, 403);
    const payload = await request.json().catch(() => ({}));
    const provider = String(payload.provider || '').trim().toLowerCase();
    const key = String(payload.key || '').trim();
    const supported = ['openai', 'gemini', 'claude', 'deepseek', 'groq', 'mistral', 'huggingface'];
    if (!supported.includes(provider)) return json(request, env, { error: 'Unsupported AI provider.' }, 400);
    if (key.length < 10 || key.length > 512 || /[\r\n]/.test(key)) return json(request, env, { error: 'Enter a valid API key.' }, 400);
    const defaults = {
      openai: 'gpt-4.1-mini', gemini: 'gemini-2.5-flash', claude: 'claude-haiku-4-5',
      deepseek: 'deepseek-chat', groq: 'openai/gpt-oss-20b',
      mistral: 'mistral-small-latest', huggingface: 'openai/gpt-oss-20b'
    };
    const model = String(payload.model || defaults[provider]).trim().slice(0, 120) || defaults[provider];
    let endpoint, headers = { 'Content-Type': 'application/json' }, body;
    if (provider === 'gemini') {
      endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key);
      body = { contents: [{ parts: [{ text: 'Reply with OK.' }] }], generationConfig: { maxOutputTokens: 4 } };
    } else if (provider === 'claude') {
      endpoint = 'https://api.anthropic.com/v1/messages';
      headers['x-api-key'] = key; headers['anthropic-version'] = '2023-06-01';
      body = { model, max_tokens: 4, messages: [{ role: 'user', content: 'Reply with OK.' }] };
    } else {
      const endpoints = {
        openai: 'https://api.openai.com/v1/chat/completions',
        deepseek: 'https://api.deepseek.com/chat/completions',
        groq: 'https://api.groq.com/openai/v1/chat/completions',
        mistral: 'https://api.mistral.ai/v1/chat/completions',
        huggingface: 'https://router.huggingface.co/v1/chat/completions'
      };
      endpoint = endpoints[provider];
      headers.Authorization = 'Bearer ' + key;
      body = { model, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 4, temperature: 0 };
    }
    const started = Date.now();
    let upstream;
    try {
      upstream = await fetch(endpoint, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(18000)
      });
    } catch (networkError) {
      const timedOut = networkError && (networkError.name === 'TimeoutError' || networkError.name === 'AbortError');
      const health = { ok: false, status: 0, ms: Date.now() - started, msg: timedOut ? 'Provider request timed out.' : 'Cloudflare could not reach the provider.' };
      await recordAIProviderHealth(env, provider, health);
      return json(request, env, health);
    }
    const ms = Date.now() - started;
    const responseBody = await upstream.json().catch(() => ({}));
    if (upstream.ok) {
      const health = { ok: true, status: upstream.status, ms, msg: 'Key is active.' };
      await recordAIProviderHealth(env, provider, health);
      return json(request, env, health);
    }
    const rawMessage = String(responseBody && responseBody.error && (responseBody.error.message || responseBody.error) || responseBody && responseBody.message || responseBody && responseBody.detail || 'Provider rejected the request.').replace(/[\r\n\t]/g, ' ').slice(0, 140);
    const label = upstream.status === 401 || upstream.status === 403 ? 'Invalid or unauthorized key' : upstream.status === 429 ? 'Rate limited or quota exhausted' : 'Provider returned an error';
    const health = { ok: false, status: upstream.status, ms, msg: label + ' · ' + rawMessage };
    await recordAIProviderHealth(env, provider, health);
    return json(request, env, health);
  } catch (error) {
    const status = Number(error && error.httpStatus) || 500;
    return json(request, env, { error: error && error.message ? error.message : 'AI key test failed.' }, status);
  }
}


const AI_PROVIDER_CONFIG_KEY = 'ai-provider-config';
const AI_SPECIAL_CONFIG_KEY = 'ai-special-services';

async function callConfiguredAIProvider(provider, model, apiKey, messages, options) {
  const maxTokens = options.maxTokens;
  const temperature = options.temperature;
  let endpoint = '';
  let headers = { 'Content-Type': 'application/json' };
  let body = {};
  if (provider === 'gemini') {
    endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey);
    const contents = messages.filter((item) => item.role !== 'system').map((item) => ({
      role: item.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: item.content }]
    }));
    const system = messages.filter((item) => item.role === 'system').map((item) => item.content).join('\n\n');
    body = { contents, generationConfig: { maxOutputTokens: maxTokens, temperature }, ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}) };
  } else if (provider === 'claude') {
    endpoint = 'https://api.anthropic.com/v1/messages';
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model, max_tokens: maxTokens, temperature,
      system: messages.filter((item) => item.role === 'system').map((item) => item.content).join('\n\n'),
      messages: messages.filter((item) => item.role !== 'system')
    };
  } else {
    const endpoints = {
      openai: 'https://api.openai.com/v1/chat/completions',
      deepseek: 'https://api.deepseek.com/chat/completions',
      groq: 'https://api.groq.com/openai/v1/chat/completions',
      mistral: 'https://api.mistral.ai/v1/chat/completions',
      huggingface: 'https://router.huggingface.co/v1/chat/completions'
    };
    endpoint = endpoints[provider];
    headers.Authorization = 'Bearer ' + apiKey;
    body = { model, messages, max_tokens: maxTokens, temperature };
  }
  const nativeStream = options.stream === true && provider !== 'gemini' && provider !== 'claude';
  if (nativeStream && provider !== 'gemini' && provider !== 'claude') body.stream = true;
  const response = await fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(45000)
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const error = new Error(String(result && result.error && (result.error.message || result.error) || result && result.message || 'AI provider request failed.').slice(0, 300));
    error.status = response.status;
    throw error;
  }
  if (nativeStream) return response;
  const result = await response.json().catch(() => ({}));
  if (provider === 'gemini') {
    const text = (result.candidates && result.candidates[0] && result.candidates[0].content && result.candidates[0].content.parts || []).map((part) => part.text || '').join('');
    return { id: 'gemini-' + Date.now(), object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] };
  }
  if (provider === 'claude') {
    const text = (result.content || []).filter((part) => part.type === 'text').map((part) => part.text || '').join('');
    return { id: result.id || 'claude-' + Date.now(), object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: result.stop_reason || 'stop' }] };
  }
  return result;
}

async function runConfiguredAI(env, featureId, messages, options) {
  if (!env.EMAIL_CONFIG) return null;
  const stored = await env.EMAIL_CONFIG.get(AI_PROVIDER_CONFIG_KEY, 'json').catch(() => null);
  const featureConfigs = stored && stored.features && typeof stored.features === 'object' ? stored.features : {};
  const mainConfig = featureConfigs.main || null;
  const featureConfig = featureConfigs[featureId] || null;
  const providerDefaults = {
    openai: 'gpt-4.1-mini', gemini: 'gemini-2.5-flash', claude: 'claude-haiku-4-5',
    deepseek: 'deepseek-chat', groq: 'openai/gpt-oss-20b',
    mistral: 'mistral-small-latest', huggingface: 'openai/gpt-oss-20b'
  };

  // Each feature gets first priority for its own primary and fallback routes.
  // The central "main" configuration is then the shared safety net for every
  // feature, in the same primary -> fallback order.
  const routeConfigs = featureId === 'main'
    ? [{ id: 'main', config: mainConfig }]
    : [{ id: featureId, config: featureConfig }, { id: 'main', config: mainConfig }];
  const attempts = [];
  const seenRoutes = new Set();

  for (const route of routeConfigs) {
    const config = route.config;
    if (!config) continue;
    for (const role of ['primary', 'fallback']) {
      const provider = String(role === 'primary' ? config.primary : config.fallback || '').toLowerCase();
      if (!providerDefaults[provider]) continue;
      const modelValue = role === 'primary' ? config.model : config.fallbackModel;
      const model = String(modelValue || '').trim() || providerDefaults[provider];
      const rolePools = config.keys && config.keys[role];
      const keys = rolePools && !Array.isArray(rolePools) && Array.isArray(rolePools[provider])
        ? rolePools[provider].slice(0, 50)
        : (Array.isArray(rolePools) ? rolePools.slice(0, 50) : []);
      const uniqueKeys = keys.map((key, index) => ({ key, slot: index + 1 }))
        .filter((entry) => typeof entry.key === 'string' && entry.key.trim());
      for (const entry of uniqueKeys) {
        const key = entry.key;
        const routeKey = [provider, model, key].join('|');
        if (seenRoutes.has(routeKey)) continue;
        seenRoutes.add(routeKey);
        attempts.push({ role, provider, model, key, slot: entry.slot, source: route.id });
      }
    }
  }

  let lastError = null;
  for (const attempt of attempts) {
    try {
      const result = await callConfiguredAIProvider(attempt.provider, attempt.model, attempt.key, messages, options);
      return { result, provider: attempt.provider, model: attempt.model, route: attempt.source, role: attempt.role };
    } catch (error) {
      lastError = error;
      error.aiAttempt = {
        provider: attempt.provider,
        model: attempt.model,
        route: attempt.source,
        role: attempt.role,
        slot: attempt.slot,
        status: Number(error.status) || 0
      };
      // Subscription-required (402), invalid credentials, rate limits and
      // provider/server failures should continue through configured fallbacks.
      // Only malformed/non-retryable client requests stop the route chain.
      if (![400, 401, 402, 403, 404, 408, 409, 429].includes(Number(error.status)) && Number(error.status) < 500) break;
    }
  }

  if (lastError) {
    const failed = lastError.aiAttempt || {};
    const providerName = String(failed.provider || 'unknown').toUpperCase();
    const routeName = String(failed.route || featureId || 'main');
    const roleName = String(failed.role || 'route');
    const slotName = failed.slot ? ' key slot ' + failed.slot : '';
    const statusName = failed.status ? ' (HTTP ' + failed.status + ')' : '';
    const error = new Error(
      'Feature and main AI routes are unavailable. Last failed route: ' +
      routeName + ' ' + roleName + ' — ' + providerName +
      (failed.model ? ' / ' + failed.model : '') + slotName + statusName +
      ': ' + lastError.message
    );
    error.httpStatus = Number(lastError.status) || 502;
    throw error;
  }
  return null;
}

async function handleAIStatus(request, env) {
  if (request.method === 'OPTIONS') {
    if (request.headers.get('Origin') && allowedOrigin(request, env) === 'null') return json(request, env, { error: 'Origin is not allowed.' }, 403);
    return new Response('', { status: 204, headers: corsHeaders(request, env) });
  }
  if (request.method !== 'POST') return json(request, env, { error: 'Use POST to read AI runtime status.' }, 405);
  if (request.headers.get('Origin') && allowedOrigin(request, env) === 'null') return json(request, env, { error: 'Origin is not allowed.' }, 403);
  try {
    const user = await verifyFirebaseAIUser(request, env);
    const adminEmail = String(env.ADMIN_EMAIL || 'daramolapeter98@gmail.com').trim().toLowerCase();
    if (user.email !== adminEmail) return json(request, env, { error: 'Admin access required.' }, 403);
    const stored = env.EMAIL_CONFIG ? await env.EMAIL_CONFIG.get(AI_PROVIDER_CONFIG_KEY, 'json').catch(() => null) : null;
    const health = {};
    for (const provider of ['openai', 'gemini', 'claude', 'deepseek', 'groq', 'mistral', 'huggingface']) {
      health[provider] = env.EMAIL_CONFIG
        ? await env.EMAIL_CONFIG.get('ai-provider-health:' + provider, 'json').catch(() => null)
        : null;
    }
    const special = env.EMAIL_CONFIG ? await env.EMAIL_CONFIG.get(AI_SPECIAL_CONFIG_KEY, 'json').catch(() => null) : null;
    const specialServices = {
      creatorImage: { configuredKeys: Array.isArray(special && special.creatorImage && special.creatorImage.keys) ? special.creatorImage.keys.length : 0, model: String(special && special.creatorImage && special.creatorImage.model || ''), health: env.EMAIL_CONFIG ? await env.EMAIL_CONFIG.get('ai-special-health:creator_image', 'json').catch(() => null) : null },
      geminiTTS: { configuredKeys: Array.isArray(special && special.geminiTTS && special.geminiTTS.keys) ? special.geminiTTS.keys.length : 0, model: String(special && special.geminiTTS && special.geminiTTS.model || ''), health: env.EMAIL_CONFIG ? await env.EMAIL_CONFIG.get('ai-special-health:gemini_tts', 'json').catch(() => null) : null },
      elevenLabs: { configuredKeys: Array.isArray(special && special.elevenLabs && special.elevenLabs.keys) ? special.elevenLabs.keys.length : 0, model: String(special && special.elevenLabs && special.elevenLabs.model || ''), health: env.EMAIL_CONFIG ? await env.EMAIL_CONFIG.get('ai-special-health:elevenlabs', 'json').catch(() => null) : null }
    };
    const features = Object.entries(stored && stored.features || {}).map(([id, feature]) => ({
      id,
      primary: feature.primary || '',
      fallback: feature.fallback || '',
      keyCounts: {
        primary: feature.keys && feature.keys.primary ? Object.values(feature.keys.primary).reduce((sum, keys) => sum + (Array.isArray(keys) ? keys.length : 0), 0) : 0,
        fallback: feature.keys && feature.keys.fallback ? Object.values(feature.keys.fallback).reduce((sum, keys) => sum + (Array.isArray(keys) ? keys.length : 0), 0) : 0,
        total: ['primary','fallback'].reduce((sum, role) => sum + (feature.keys && feature.keys[role] ? Object.values(feature.keys[role]).reduce((n, keys) => n + (Array.isArray(keys) ? keys.length : 0), 0) : 0), 0)
      }
    }));
    return json(request, env, {
      features,
      health,
      specialServices,
      rateLimit: { perUserPerMinute: 12, enforcement: 'active' },
      checkedAt: Date.now()
    });
  } catch (error) {
    return json(request, env, { error: error && error.message ? error.message : 'Could not read AI runtime status.' }, Number(error && error.httpStatus) || 500);
  }
}

async function readSpecialAIConfig(env) {
  if (!env.EMAIL_CONFIG) return {};
  return await env.EMAIL_CONFIG.get(AI_SPECIAL_CONFIG_KEY, 'json').catch(() => ({})) || {};
}

async function enforceTTSRateLimit(env, uid) {
  if (!env.EMAIL_CONFIG) return;
  const minute = Math.floor(Date.now() / 60000);
  const key = 'ai-tts-rate:' + uid + ':' + minute;
  const count = Number(await env.EMAIL_CONFIG.get(key)) || 0;
  if (count >= 30) throw registrationError('TTS request limit reached. Please wait a minute and try again.', 429);
  await env.EMAIL_CONFIG.put(key, String(count + 1), { expirationTtl: 120 });
}

async function handleTTSStatus(request, env) {
  if (request.method === 'OPTIONS') return new Response('', { status: 204, headers: corsHeaders(request, env) });
  if (request.method !== 'POST') return json(request, env, { error: 'Use POST.' }, 405);
  try {
    await verifyFirebaseAIUser(request, env);
    const config = await readSpecialAIConfig(env);
    return json(request, env, {
      geminiTTS: { configured: Array.isArray(config.geminiTTS && config.geminiTTS.keys) && config.geminiTTS.keys.length > 0 },
      elevenLabs: { configured: Array.isArray(config.elevenLabs && config.elevenLabs.keys) && config.elevenLabs.keys.length > 0 }
    });
  } catch (error) {
    return json(request, env, { error: error.message || 'TTS status unavailable.' }, Number(error.httpStatus) || 500);
  }
}

async function handleGeminiTTS(request, env) {
  if (request.method === 'OPTIONS') return new Response('', { status: 204, headers: corsHeaders(request, env) });
  if (request.method !== 'POST') return json(request, env, { error: 'Use POST for speech synthesis.' }, 405);
  try {
    const user = await verifyFirebaseAIUser(request, env);
    const payload = await request.json().catch(() => ({}));
    const text = String(payload.text || '').trim();
    const voiceName = String(payload.voiceName || 'Kore').trim();
    const style = String(payload.style || '').trim().slice(0, 300);
    if (!text || text.length > 4000) return json(request, env, { error: 'Text must contain 1–4,000 characters.' }, 400);
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(voiceName)) return json(request, env, { error: 'Invalid voice selection.' }, 400);
    await enforceTTSRateLimit(env, user.uid);
    const config = await readSpecialAIConfig(env);
    const service = config.geminiTTS || {};
    const keys = Array.isArray(service.keys) ? service.keys.filter((key) => typeof key === 'string' && key.length > 20).slice(0, 5) : [];
    if (!keys.length) return json(request, env, { error: 'Gemini TTS is not configured. Please use the browser voice.' }, 503);
    const models = [String(service.model || 'gemini-2.5-flash-preview-tts'), 'gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'].filter((model, index, list) => model && list.indexOf(model) === index);
    let lastStatus = 502, lastMessage = 'Gemini TTS is temporarily unavailable.';
    const rotationKey = 'ai-tts-rotation:gemini';
    const rotationStart = Number(await env.EMAIL_CONFIG.get(rotationKey)) || 0;
    const orderedKeys = keys.map((_, index) => keys[(rotationStart + index) % keys.length]);
    await env.EMAIL_CONFIG.put(rotationKey, String((rotationStart + 1) % keys.length), { expirationTtl: 86400 });
    for (const key of orderedKeys) {
      for (const model of models) {
        const prompt = style ? style + ': ' + text : text;
        let upstream;
        try {
          upstream = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key), {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } }
            }),
            signal: AbortSignal.timeout(45000)
          });
        } catch (error) { lastMessage = error.message || lastMessage; continue; }
        if (!upstream.ok) {
          lastStatus = upstream.status;
          const body = await upstream.json().catch(() => ({}));
          lastMessage = String(body.error && body.error.message || 'Gemini TTS request failed.').slice(0, 180);
          if (upstream.status === 404 || upstream.status === 400) continue;
          if ([401, 403, 429].includes(upstream.status)) break;
          continue;
        }
        const data = await upstream.json().catch(() => ({}));
        const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
        const part = Array.isArray(parts) ? parts.find((item) => item.inlineData || item.inline_data) : null;
        const audio = part && (part.inlineData || part.inline_data);
        if (audio && audio.data) return json(request, env, { audioBase64: audio.data, mimeType: audio.mimeType || audio.mime_type || 'audio/L16;rate=24000', model });
        lastMessage = 'Gemini returned no audio data.';
      }
    }
    return json(request, env, { error: lastMessage, status: lastStatus }, lastStatus >= 400 ? lastStatus : 502);
  } catch (error) {
    return json(request, env, { error: error.message || 'Gemini TTS failed.' }, Number(error.httpStatus) || 500);
  }
}

async function handleSpecialAIKeyTest(request, env) {
  if (request.method === 'OPTIONS') return new Response('', { status: 204, headers: corsHeaders(request, env) });
  if (request.method !== 'POST') return json(request, env, { error: 'Use POST.' }, 405);
  try {
    const user = await verifyFirebaseAIUser(request, env);
    const adminEmail = String(env.ADMIN_EMAIL || 'daramolapeter98@gmail.com').trim().toLowerCase();
    if (user.email !== adminEmail) return json(request, env, { error: 'Admin access required.' }, 403);
    const payload = await request.json().catch(() => ({}));
    const service = String(payload.service || '').toLowerCase();
    const key = String(payload.key || '').trim();
    if (!['gemini_tts', 'elevenlabs', 'creator_image'].includes(service) || key.length < 10 || key.length > 512 || /[\r\n]/.test(key)) {
      return json(request, env, { error: 'A supported service and valid API key are required.' }, 400);
    }
    const started = Date.now();
    let response;
    if (service === 'gemini_tts') {
      response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=' + encodeURIComponent(key), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'Say OK.' }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } } } }),
        signal: AbortSignal.timeout(25000)
      });
    } else if (service === 'elevenlabs') {
      response = await fetch('https://api.elevenlabs.io/v1/user', { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(15000) });
    } else {
      response = await fetch('https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(key) + '&pageSize=1', {
        method: 'GET', signal: AbortSignal.timeout(15000)
      });
    }
    const elapsed = Date.now() - started;
    const body = await response.json().catch(() => ({}));
    const ok = response.ok;
    const result = { ok, status: response.status, ms: elapsed, msg: ok ? 'Key is active.' : String(body.error && body.error.message || 'Provider rejected this key.').slice(0, 180) };
    await env.EMAIL_CONFIG?.put('ai-special-health:' + service, JSON.stringify({ ...result, testedAt: Date.now() }));
    return json(request, env, result);
  } catch (error) {
    return json(request, env, { error: error.message || 'Special AI key test failed.' }, Number(error.httpStatus) || 500);
  }
}

async function handleAI(request, env) {
  if (request.method === 'OPTIONS') {
    if (request.headers.get('Origin') && allowedOrigin(request, env) === 'null') {
      return json(request, env, { error: 'Origin is not allowed.' }, 403);
    }
    return new Response('', { status: 204, headers: corsHeaders(request, env) });
  }
  if (request.method !== 'POST') return json(request, env, { error: 'Use POST for AI generation.' }, 405);
  if (request.headers.get('Origin') && allowedOrigin(request, env) === 'null') {
    return json(request, env, { error: 'Origin is not allowed.' }, 403);
  }

  try {
    const user = await verifyFirebaseAIUser(request, env);
    const payload = await request.json().catch(() => null);
    if (!payload || !Array.isArray(payload.messages) || !payload.messages.length || payload.messages.length > 20) {
      return json(request, env, { error: 'A valid messages array is required (maximum 20 messages).' }, 400);
    }
    const allowedModels = new Set([
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b'
    ]);
    /* Groq retired the llama 3.x models; old settings and old pages are mapped to the current ones. */
    const requestedModel = groqModelFor(String(payload.model || env.GROQ_MODEL || '').trim());
    const model = allowedModels.has(requestedModel) ? requestedModel : 'openai/gpt-oss-20b';
    const messages = [];
    let totalChars = 0;
    for (const item of payload.messages) {
      const role = String(item && item.role || '');
      const content = String(item && item.content || '');
      if (!['system', 'user', 'assistant'].includes(role) || !content.trim() || content.length > 12000) {
        return json(request, env, { error: 'Each message must have a supported role and non-empty text under 12,000 characters.' }, 400);
      }
      totalChars += content.length;
      messages.push({ role, content });
    }
    if (totalChars > 30000) return json(request, env, { error: 'The AI prompt is too large. Shorten the material and try again.' }, 413);

    if (env.EMAIL_CONFIG) {
      const minute = Math.floor(Date.now() / 60000);
      const rateKey = `ai-rate:${user.uid}:${minute}`;
      const used = Number(await env.EMAIL_CONFIG.get(rateKey) || 0);
      if (used >= 12) return json(request, env, { error: 'You have reached the AI request limit. Please wait one minute and try again.' }, 429);
      await env.EMAIL_CONFIG.put(rateKey, String(used + 1), { expirationTtl: 120 });
    }

    const featureId = String(payload.feature || 'main').toLowerCase();
    if (!/^[a-z0-9_-]{1,32}$/.test(featureId)) return json(request, env, { error: 'Invalid AI feature identifier.' }, 400);
    const configured = await runConfiguredAI(env, featureId, messages, {
      maxTokens: Math.max(64, Math.min(6000, Number(payload.max_tokens) || 1200)),
      temperature: Math.max(0, Math.min(1.5, Number(payload.temperature) || 0.7)),
      stream: payload.stream === true
    });
    if (configured) {
      if (payload.stream === true) {
        if (configured.result instanceof Response) {
          return new Response(configured.result.body, {
            status: configured.result.status,
            headers: {
              ...corsHeaders(request, env),
              'Content-Type': configured.result.headers.get('Content-Type') || 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              'X-Accel-Buffering': 'no'
            }
          });
        }
        const content = String(configured.result && configured.result.choices && configured.result.choices[0] && configured.result.choices[0].message && configured.result.choices[0].message.content || '');
        const packet = { id: configured.result.id || 'smartquiz-stream', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content }, finish_reason: null }] };
        return new Response('data: ' + JSON.stringify(packet) + '\\n\\ndata: [DONE]\\n\\n', {
          status: 200,
          headers: { ...corsHeaders(request, env), 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }
        });
      }
      return json(request, env, configured.result);
    }

    const aiConfig = await getGroqAIConfig(env);
    const keys = aiConfig.keys.slice();
    const fallbackSecret = String(env.GROQ_API_KEY || '').trim();
    if (fallbackSecret && !keys.includes(fallbackSecret)) keys.push(fallbackSecret);
    if (!keys.length) return json(request, env, { error: 'No Groq API keys are configured. Add a key in SmartQuiz Admin Settings and save the settings.' }, 503);
    const configuredModel = aiConfig.model;
    const mappedConfigured = groqModelFor(configuredModel);
    const effectiveModel = configuredModel && allowedModels.has(mappedConfigured) ? mappedConfigured : model;
    const maxTokens = Math.max(64, Math.min(1800, Number(payload.max_tokens) || 1200));
    const temperature = Math.max(0, Math.min(1.5, Number(payload.temperature) || 0.7));
    let upstream = null;
    let result = {};
    for (const apiKey of keys) {
      upstream = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({ model: effectiveModel, messages, max_tokens: maxTokens, temperature, ...(payload.stream === true ? { stream: true } : {}) }),
      });
      if (upstream.ok && payload.stream === true) break;
      result = await upstream.json().catch(() => ({}));
      if (upstream.ok) break;
      if (![401, 403, 429].includes(upstream.status)) break;
    }
    if (!upstream.ok) {
      const detail = result && result.error && result.error.message ? String(result.error.message).slice(0, 300) : 'The AI provider rejected the request.';
      const retryAfter = upstream.headers.get('Retry-After');
      return new Response(JSON.stringify({ error: { message: upstream.status === 429 ? 'The AI provider is busy. Please wait briefly and try again.' : detail } }), {
        status: upstream.status,
        headers: { ...corsHeaders(request, env), 'Content-Type': 'application/json; charset=utf-8', ...(retryAfter ? { 'Retry-After': retryAfter } : {}) },
      });
    }
    if (payload.stream === true) {
      return new Response(upstream.body, {
        status: upstream.status,
        headers: { ...corsHeaders(request, env), 'Content-Type': upstream.headers.get('Content-Type') || 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }
      });
    }
    return json(request, env, result);
  } catch (error) {
    const status = Number(error && error.httpStatus) || 500;
    return json(request, env, { error: error && error.message ? error.message : 'AI request failed.' }, status);
  }
}


async function handleAITranscribe(request, env) {
  if (request.method === 'OPTIONS') {
    if (request.headers.get('Origin') && allowedOrigin(request, env) === 'null') return json(request, env, { error: 'Origin is not allowed.' }, 403);
    return new Response('', { status: 204, headers: corsHeaders(request, env) });
  }
  if (request.method !== 'POST') return json(request, env, { error: 'Use POST for audio transcription.' }, 405);
  if (request.headers.get('Origin') && allowedOrigin(request, env) === 'null') return json(request, env, { error: 'Origin is not allowed.' }, 403);
  try {
    const user = await verifyFirebaseAIUser(request, env);
    const incoming = await request.formData();
    const file = incoming.get('file');
    if (!file || typeof file.arrayBuffer !== 'function' || !file.size) return json(request, env, { error: 'An audio recording is required.' }, 400);
    if (file.size > 20 * 1024 * 1024) return json(request, env, { error: 'Audio recording must be 20 MB or smaller.' }, 413);
    if (env.EMAIL_CONFIG) {
      const minute = Math.floor(Date.now() / 60000);
      const rateKey = `ai-rate:${user.uid}:${minute}`;
      const used = Number(await env.EMAIL_CONFIG.get(rateKey) || 0);
      if (used >= 12) return json(request, env, { error: 'You have reached the AI request limit. Please wait one minute and try again.' }, 429);
      await env.EMAIL_CONFIG.put(rateKey, String(used + 1), { expirationTtl: 120 });
    }

    // Audio transcription currently uses Groq Whisper. Read its credentials
    // from the same central feature/main pools used by the text router.
    const stored = env.EMAIL_CONFIG
      ? await env.EMAIL_CONFIG.get(AI_PROVIDER_CONFIG_KEY, 'json').catch(() => null)
      : null;
    const features = stored && stored.features && typeof stored.features === 'object' ? stored.features : {};
    const keys = [];
    const addGroqKeys = (config) => {
      if (!config || typeof config !== 'object') return;
      for (const role of ['primary', 'fallback']) {
        // Whisper is Groq-only, so read the explicitly stored Groq key pool
        // even if the text-generation provider selected for this route differs.
        const pool = config.keys && config.keys[role];
        const values = pool && !Array.isArray(pool) ? pool.groq : (Array.isArray(pool) ? pool : []);
        if (Array.isArray(values)) {
          for (const value of values) {
            const key = String(value || '').trim();
            if (key.startsWith('gsk_') && key.length > 20 && !keys.includes(key)) keys.push(key);
          }
        }
      }
    };
    addGroqKeys(features.studyhub);
    addGroqKeys(features.main);

    // Keep old Groq settings and the Worker secret as last-resort migration paths.
    const legacy = await getGroqAIConfig(env);
    for (const key of legacy.keys) if (!keys.includes(key)) keys.push(key);
    const envKey = String(env.GROQ_API_KEY || '').trim();
    if (envKey.startsWith('gsk_') && envKey.length > 20 && !keys.includes(envKey)) keys.push(envKey);
    if (!keys.length) return json(request, env, { error: 'No Groq key is configured in StudyHub AI or Main AI. Select Groq for a primary/fallback route and save a key.' }, 503);

    let upstream = null;
    let result = {};
    for (const apiKey of keys.slice(0, 100)) {
      const form = new FormData();
      form.append('file', file, file.name || 'recording.webm');
      form.append('model', 'whisper-large-v3-turbo');
      form.append('response_format', 'json');
      upstream = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey },
        body: form,
      });
      result = await upstream.json().catch(() => ({}));
      if (upstream.ok) return json(request, env, result);
      if (![401, 403, 429].includes(upstream.status)) break;
    }
    const message = upstream && upstream.status === 429
      ? 'Audio transcription is busy right now. Please wait and try again.'
      : String(result && result.error && result.error.message || 'Audio transcription failed.').slice(0, 300);
    return json(request, env, { error: message }, upstream ? upstream.status : 502);
  } catch (error) {
    return json(request, env, { error: error && error.message ? error.message : 'Audio transcription failed.' }, Number(error && error.httpStatus) || 500);
  }
}

export default {
  async scheduled(controller, env, ctx) { ctx.waitUntil(runSocialAutomation(env, controller.cron || '*/30 * * * *')); },
  async fetch(request, env) {
    const url = new URL(request.url);
    /*
     * Keep the current route plus the legacy function-shaped routes. This
     * prevents cached/older SmartQuiz admin pages from turning a valid Worker
     * deployment into a misleading 404 while they refresh.
     */
    if (url.pathname === '/api/ai/config' || url.pathname === '/api/ai/config/') {
      return handleAIConfig(request, env);
    }
    if (url.pathname === '/api/ai/test' || url.pathname === '/api/ai/test/') {
      return handleAIKeyTest(request, env);
    }
    if (url.pathname === '/api/ai/test-special' || url.pathname === '/api/ai/test-special/') {
      return handleSpecialAIKeyTest(request, env);
    }
    if (url.pathname === '/api/tts/status' || url.pathname === '/api/tts/status/') {
      return handleTTSStatus(request, env);
    }
    if (url.pathname === '/api/tts/gemini' || url.pathname === '/api/tts/gemini/') {
      return handleGeminiTTS(request, env);
    }
    if (url.pathname === '/api/ai/status' || url.pathname === '/api/ai/status/') {
      return handleAIStatus(request, env);
    }
    if (url.pathname === '/api/ai/transcribe' || url.pathname === '/api/ai/transcribe/') {
      return handleAITranscribe(request, env);
    }
    if (url.pathname === '/api/ai' || url.pathname === '/api/ai/') {
      return handleAI(request, env);
    }
    if (
      url.pathname === '/api/email'
      || url.pathname === '/api/email/'
      || url.pathname === '/brevoEmail'
      || url.pathname === '/brevoEmail/'
    ) {
      return handleEmail(request, env);
    }
    if (url.pathname === '/api/multiplayer' || url.pathname === '/api/multiplayer/') {
      return handleMultiplayer(request, env, { json, corsHeaders, getAccessToken: createGoogleAccessToken,
        runConfiguredAI: (featureId, messages, options) => runConfiguredAI(env, featureId, messages, options),
        getGroqConfig: async (e) => {
          const cfg = await getGroqAIConfig(e);
          const secret = String(e.GROQ_API_KEY || '').trim();
          const keys = cfg.keys.slice();
          if (secret && !keys.includes(secret)) keys.push(secret);
          return { keys, model: cfg.model || String(e.GROQ_MODEL || '') };
        } });
    }
    if (
      url.pathname === '/websearch'
      || url.pathname === '/websearch/'
      || url.pathname === '/api/websearch'
    ) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } });
      }
      return handleWebSearch(request, env);
    }
    if (
      url.pathname === '/webpage'
      || url.pathname === '/api/webpage'
    ) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } });
      }
      return handleWebPageScrape(request);
    }
    if (url.pathname === '/edit' || url.pathname === '/edit/') {
      return handleImageEdit(request, env);
    }
    if (
      url.pathname === '/generate'
      || url.pathname === '/generate/'
      || url.pathname === '/api/image'
      || url.pathname === '/api/image/'
      || url.pathname === '/image'
      || url.pathname === '/image/'
    ) {
      return handleImage(request, env);
    }
    return new Response('Not found', { status: 404 });
  },
};