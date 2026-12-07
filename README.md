# Talking Hearts: public version setup

This puts Talking Hearts on a normal website, so anyone can press the heart, talk, and hear Rama reply on their own device.

There are two files:

| File | What it is | Where it goes |
|---|---|---|
| `index.html` | The Talking Hearts page (device, voice, sounds, tests) | **GitHub Pages** (free website) |
| `worker.js` | A tiny server that keeps the AI key secret | **Cloudflare Workers** (free) |

```
Visitor's browser ──(their words)──▶ Cloudflare Worker ──(+ secret key)──▶ Claude API
        ▲                                                                      │
        └──────────────────────────(Rama's reply)──────────────────────────────┘
```

**Why the Worker?** The AI key is like a credit card. If it sat inside `index.html`, anyone could copy it. The Worker holds the key, adds Rama's instructions (for chatting, teaching, quizzes and songs), limits each visitor to 60 AI replies a day, and only accepts requests from Jai's website.

> **A parent must create the Claude API account** (Anthropic requires users to be 18 or over) and should own the billing and the secret key.

---

## Step 1: Claude API key (parent, about 10 minutes)

1. Go to **console.anthropic.com** and sign up.
2. Add a small amount of credit under **Billing**.
3. Under **Limits**, set a **monthly spend limit** (for example $5). This is the safety net if the site gets busy.
4. Go to **API Keys → Create Key**, name it `talking-hearts`, and copy it somewhere safe. **Never paste it into `index.html` or send it in a message.**

## Step 2: The Worker (about 10 minutes)

1. Go to **dash.cloudflare.com**, sign up, then open **Workers & Pages → Create → Create Worker**.
2. Name it `talking-hearts` and press **Deploy**.
3. Press **Edit code**, delete everything, paste all of `worker.js`, and press **Deploy**.
4. Copy the Worker's address, which looks like `https://talking-hearts.YOUR-NAME.workers.dev`.
5. Open the Worker's **Settings → Variables and Secrets** and add:
   - **Secret** `ANTHROPIC_API_KEY` = the key from Step 1
   - **Variable** `ALLOWED_ORIGIN` = your GitHub Pages address **without the folder**, for example `https://jai-allan.github.io` (fill this in after Step 3)
6. Daily limit (recommended): go to **Storage & Databases → KV → Create** and name it `talking-hearts-limits`. Then in the Worker's **Settings → Bindings → Add → KV namespace**, set the variable name to `LIMITS` and choose `talking-hearts-limits`.
7. Press **Deploy** again after changing settings.

## Step 3: The website (about 10 minutes)

1. Open `index.html` in a text editor and find this line near the start of the script:
   ```js
   const WORKER_URL = '';
   ```
   Put the Worker address from Step 2 between the quotes:
   ```js
   const WORKER_URL = 'https://talking-hearts.YOUR-NAME.workers.dev';
   ```
2. Go to **github.com**, create a **public** repository called `talking-hearts`, then **Add file → Upload files** and upload `index.html`.
3. Go to **Settings → Pages → Source: Deploy from a branch**, choose `main` and `/ (root)`, then **Save**.
4. After about a minute, the site is live at `https://YOUR-NAME.github.io/talking-hearts/`.
5. Go back to Step 2.5 and set `ALLOWED_ORIGIN` to `https://YOUR-NAME.github.io`, then **Deploy**.

## Step 4: SOS text to your phone (about 10 minutes)

When SOS is pressed, the page waits **4 seconds** (so an accidental press can be cancelled with STOP), then the Worker sends a fixed message to your phone:

> SOS from Talking Hearts: the SOS button was pressed at 3 Dec, 19:54. Please call now. (Prototype test)

If STOP is pressed after the text has gone, a second text says the SOS was cancelled. Your number and the message text live **only in the Worker's secret settings**, so visitors can't see your number or make it text anyone else. There's also a limit of 3 SOS texts per visitor per hour and 10 in total.

Choose **one or more** (each one you set up is used):

### Option A: Telegram (free, recommended for testing)
1. In Telegram, message **@BotFather**, send `/newbot`, and follow the steps. Copy the **token** it gives you.
2. Send any message (for example "hi") to your new bot.
3. In a browser, open `https://api.telegram.org/botYOUR_TOKEN/getUpdates` and find `"chat":{"id": 123456789`. That number is your **chat ID**.
4. In the Worker's **Settings → Variables and Secrets**, add the Secrets `TELEGRAM_TOKEN` and `TELEGRAM_CHAT_ID`, then **Deploy**.

### Option B: real SMS text message (Twilio, paid per message)
1. Sign up at **twilio.com** (a parent's account) and get a phone number that can send SMS.
2. Note that trial accounts can usually only text **verified** numbers, so verify your mobile first. Some countries, including the UAE, have extra rules for SMS senders, so send a test before relying on it.
3. In the Worker, add the Secrets `TWILIO_SID`, `TWILIO_TOKEN` and `SOS_PHONE` (your mobile in full international format, for example `+9715XXXXXXXX`) and the Variable `TWILIO_FROM` (your Twilio number). Then **Deploy**.

### Option C: email to family (free with Brevo)
1. Sign up at **brevo.com** (free plan, with a daily sending allowance).
2. Under **Senders**, add the email address the alert should come **from** and confirm it from your inbox.
3. Under **SMTP & API → API Keys**, create a key and copy it.
4. In the Worker, add the Secrets `BREVO_KEY` (the key) and `SOS_EMAILS` (family emails, separated by commas, up to 10, for example `mum@example.com, dad@example.com`) and the Variable `SOS_EMAIL_FROM` (the confirmed sender). Then **Deploy**.
5. Send a test SOS and **check the spam folder** the first time; mark it "not spam" so later alerts land in the inbox.

The family's email addresses stay in the Worker's secret settings, never in the web page.

> ⚠️ **This is a prototype, not an emergency service.** Texts can be delayed or fail (no signal, limits reached, service down). The page says so and shows **call 999** if a text fails. Never rely on it for a real person's safety.

---

## Check it works

Open the site, and look under the status box:

| Label | Should say |
|---|---|
| Hearing | **Browser speech** |
| Thinking | **AI (live)** |
| Voice | **Browser voice** |

Then press the heart once, say "Good morning", and have a short conversation. Say "stop" or press STOP to end.

Test LEARN: press the green LEARN bar, say a topic (for example "the Taj Mahal"), chat for three replies, say "yes" to the quiz, and answer five questions by saying A, B, C or the answer. Then test SOS twice: press SOS and then STOP within 4 seconds (**no text should arrive**), and press SOS and wait (**the text should arrive**, followed by a "cancelled" text when you press STOP).

**Devices that work:** Chrome or Edge (laptop, Android), and Safari (Mac, iPhone, iPad, with Siri / Dictation turned on). **Firefox** cannot listen to speech.

## If something goes wrong

| What you see | Fix |
|---|---|
| "AI not connected yet" | `WORKER_URL` is still empty in `index.html`. Fill it in and upload again. |
| Rama gives simple "can't reach my thinking brain" answers | Open the Worker's **Logs**. A 403 means `ALLOWED_ORIGIN` doesn't exactly match the site address. A 500 means the API key secret is missing. |
| "Microphone is blocked" | Click the microphone icon in the address bar and allow it. |
| "I need a little rest" | The daily limit (30 replies) or the spend limit was reached. |
| "The text could not be sent" | Check the Telegram or Twilio secrets in the Worker, then look at the Worker's **Logs** for the exact error. |
| The AI model name stops working | In the Worker's settings, add a Variable `MODEL` with a current model name from docs.claude.com. |

## Privacy (also shown on the page)

- The visitor's **browser** turns speech into text (Chrome uses Google, Safari uses Apple).
- Only the **words** go to the Worker and then to the Claude API to write Rama's reply.
- Talking Hearts **does not store** conversations. The Worker keeps only a daily count per visitor for the limit, which expires after a day.
- Rama is told never to ask for personal details.

## Tested before release

- **SOS texts:** a 4-second cancel window, the alert, the "cancelled" follow-up, fixed number and words, and the anti-spam limit all passed.
- **LEARN:** a lesson on any topic, a quiz offered after 3 parts, "quiz me" any time, right/wrong/"don't know"/unclear/"repeat" answers, tapping answers on screen, the final score, an offline Moon lesson if the AI is down, and STOP during the quiz.
- **Languages:** English, Hindi, Bahasa Melayu, Bahasa Indonesia, French, Spanish, Mandarin, Japanese and Arabic, for chat, LEARN and the quiz.
- **Page:** all automated tests passed in Chrome, using simulated speech and the real Worker code: one press for a whole conversation, the echo guard, STOP in every stage (1 to 2 ms), SOS, singing, the clock-face volume knob, Hindi, and the mic switching off after 30 seconds of silence.
- **Worker:** 22 of 22 checks passed, including the teacher and quiz modes: replies, songs, Hindi, other websites blocked, fake instructions removed, long messages cut, only the last 10 turns sent, and the daily limit.
- **Still to do by hand:** a real conversation on a real phone and laptop, and the test with Grandma.
