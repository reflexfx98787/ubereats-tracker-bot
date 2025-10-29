
import 'dotenv/config';
import { Client, GatewayIntentBits, Partials, Events } from 'discord.js';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

puppeteer.use(StealthPlugin());

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const UE_LOGIN_METHOD = process.env.UE_LOGIN_METHOD || 'phone';
const UE_PHONE = process.env.UE_PHONE || '';
const OTP_WAIT_MS = parseInt(process.env.OTP_WAIT_MS || '90000', 10);
const HEADLESS = (process.env.HEADLESS || 'true').toLowerCase() === 'true';
const POLL_SECONDS = parseInt(process.env.POLL_SECONDS || '60', 10);

if (!BOT_TOKEN || !CHANNEL_ID) {
  console.error('Missing BOT_TOKEN or CHANNEL_ID in .env');
  process.exit(1);
}
if (UE_LOGIN_METHOD !== 'phone') {
  console.error('Only phone login is implemented in this template');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel]
});

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);
});

client.on(Events.MessageCreate, async (message) => {
  try {
    if (!message.guild || message.author.bot) return;

    const content = message.content.trim();
    if (!content.startsWith('!track')) return;

    const parts = content.split(/\\s+/);
    if (parts.length < 2) {
      await message.reply('Usage: !track <order_status_url>');
      return;
    }

    const orderUrl = parts[1];
    await message.reply('Starting tracker. I will post updates here.');

    const channel = await client.channels.fetch(CHANNEL_ID);
    if (!channel?.isTextBased()) {
      await message.reply('Configured channel is not a text channel.');
      return;
    }

    const { browser, page } = await launchAndLogin();
    try {
      await channel.send(`Tracker started for: ${orderUrl}`);
      await trackOrder(page, orderUrl, async (update) => {
        await channel.send(update);
      });
    } finally {
      await browser.close();
    }
  } catch (err) {
    console.error(err);
  }
});

await client.login(BOT_TOKEN);

async function launchAndLogin() {
  const browser = await puppeteer.launch({
    headless: HEADLESS ? 'new' : false,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled'
    ]
  });
  const page = await browser.newPage();
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  );

  await page.goto('https://www.ubereats.com', { waitUntil: 'domcontentloaded' });
  await clickFirst(page, [
    'a[href*="sign-in" i]',
    'button:has-text("Sign in")',
    'button[aria-label*="Sign in" i]'
  ]);
  await clickFirst(page, [
    'button:has-text("Continue with phone")',
    'button:has-text("Phone")'
  ]).catch(() => {});
  await typeFirst(page, [
    'input[type="tel"]',
    'input[name*="phone" i]'
  ], UE_PHONE);
  await clickFirst(page, [
    'button:has-text("Next")',
    'button[type="submit"]'
  ]);
  const code = await waitForOtpFromSource(OTP_WAIT_MS);
  await typeOtp(page, code);
  await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  const loggedIn = await hasAny(page, [
    '[data-test="account-menu"]',
    'img[alt*="account" i]',
    'button[aria-label*="account" i]'
  ]);
  if (!loggedIn) throw new Error('Login did not complete');
  return { browser, page };
}

async function trackOrder(page, orderUrl, notify) {
  await page.goto(orderUrl, { waitUntil: 'domcontentloaded' });

  let lastStatus = '';
  let delivered = false;
  let canceled = false;

  while (!delivered && !canceled) {
    const status = await readStatus(page);
    const eta = await readEta(page);
    const loc = await readCourierLocationHint(page);

    const statusLine = [
      `Status: ${status || 'Unknown'}`,
      eta ? `ETA: ${eta}` : null,
      loc ? `Courier: ${loc}` : null
    ].filter(Boolean).join(' | ');

    if (status && status !== lastStatus) {
      await notify(statusLine);
      lastStatus = status;
    }

    delivered = /delivered/i.test(status);
    canceled = /cancelled|canceled/i.test(status);

    if (delivered) {
      await notify('Order is delivered. Tracker stopped.');
      break;
    }
    if (canceled) {
      await notify('Order was canceled. Tracker stopped.');
      break;
    }

    await sleep(POLL_SECONDS * 1000);
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
}

async function readStatus(page) {
  const selectors = [
    '[data-test*="status" i]',
    '[data-testid*="status" i]',
    'h1, h2, h3'
  ];
  for (const sel of selectors) {
    const txt = await page.$eval(sel, el => el.textContent.trim()).catch(() => null);
    if (txt && /preparing|on the way|picked up|arriving|arrived|delivered|canceled|cancelled/i.test(txt)) {
      return normalizeWhitespace(txt);
    }
  }
  const bodyText = await page.evaluate(() => document.body.innerText);
  const match = bodyText.match(/Preparing|On the way|Picked up|Arriving|Arrived|Delivered|Canceled|Cancelled/i);
  return match ? match[0] : '';
}

async function readEta(page) {
  const candidates = [
    '[data-test*="eta" i]',
    '[data-testid*="eta" i]',
    'time',
    'span:has-text("min")',
    'div:has-text("min")'
  ];
  for (const sel of candidates) {
    const txt = await page.$eval(sel, el => el.textContent.trim()).catch(() => null);
    if (txt && /(min|\\d{1,2}:\\d{2})/i.test(txt)) return normalizeWhitespace(txt);
  }
  return '';
}

async function readCourierLocationHint(page) {
  const bodyText = await page.evaluate(() => document.body.innerText);
  const m = bodyText.match(/near\\s+[A-Z0-9 ,.-]{3,40}/i);
  return m ? m[0] : '';
}

async function typeOtp(page, code) {
  const digits = code.trim().replace(/\\D/g, '');
  const multiInputs = await page.$$('input[autocomplete="one-time-code"], input[aria-label*="code" i], input[name*="code" i]');
  if (multiInputs.length >= 4 && multiInputs.length <= 8) {
    for (let i = 0; i < digits.length && i < multiInputs.length; i++) {
      await multiInputs[i].focus();
      await page.keyboard.type(digits[i]);
    }
    return;
  }
  await typeFirst(page, [
    'input[autocomplete="one-time-code"]',
    'input[type="tel"]',
    'input[name*="code" i]'
  ], digits);
  await clickFirst(page, [
    'button:has-text("Next")',
    'button[type="submit"]'
  ]).catch(() => {});
}

function normalizeWhitespace(s) {
  return s.replace(/\\s+/g, ' ').trim();
}

async function clickFirst(page, selectors) {
  for (const sel of selectors) {
    const el = await page.$(sel);
    if (el) { await el.click(); return; }
  }
  throw new Error('Clickable selector not found');
}

async function typeFirst(page, selectors, text) {
  for (const sel of selectors) {
    const el = await page.$(sel);
    if (el) { await el.click({ clickCount: 3 }); await el.type(text, { delay: 20 }); return; }
  }
  throw new Error('Input selector not found');
}

async function hasAny(page, selectors) {
  for (const sel of selectors) {
    if (await page.$(sel)) return true;
  }
  return false;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitForOtpFromSource(timeoutMs) {
  console.log('Waiting for OTP from your source...');
  const code = await promptFromStdin('Enter OTP: ', timeoutMs);
  if (!/\\d{4,8}/.test(code)) throw new Error('Invalid OTP format');
  return code;
}

async function promptFromStdin(prompt, timeoutMs) {
  process.stdout.write(prompt);
  return await new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('OTP wait timeout'));
    }, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', (data) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(String(data).trim());
    });
  });
}
