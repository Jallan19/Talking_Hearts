// ============================================================
//  TALKING HEARTS – tiny AI server (Cloudflare Worker)
//
//  Why this exists: the AI key is secret. If it were inside the
//  web page, anyone could copy it and spend Jai's money. So the
//  page sends the conversation HERE, this server adds Rama's
//  instructions and the secret key, asks the AI, and sends the
//  reply back. Visitors never see the key.
//
//  Settings (Cloudflare dashboard → Worker → Settings):
//    ANTHROPIC_API_KEY  (Secret)    your Claude API key
//    ALLOWED_ORIGIN     (Variable)  e.g. https://jai-allan.github.io
//    LIMITS             (KV binding, optional) for the daily limit
//    AI                 (Workers AI binding, optional) backup brain if Claude fails
//
//  SOS text message (fill in ONE or BOTH):
//    SMS by Twilio:   TWILIO_SID, TWILIO_TOKEN (Secrets), TWILIO_FROM (Variable),
//                     SOS_PHONE (Secret) = family phone, e.g. +9715XXXXXXXX
//    Telegram (free): TELEGRAM_TOKEN (Secret), TELEGRAM_CHAT_ID (Secret)
//    Email (Brevo):   BREVO_KEY (Secret), SOS_EMAILS (Secret) = family emails,
//                     separated by commas, SOS_EMAIL_FROM (Variable) = verified sender
// ============================================================

const MODEL = 'claude-haiku-5-5';   // fast and low-cost
// Workers AI backup models, chosen by live tests on this account (Dec 2026):
// Llama 3.3 70B: fast and right in 8 languages; Mistral Small: reliable Japanese; GPT-OSS 120B: slower but strongest second try.
const BACKUP_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const BACKUP_JA = '@cf/mistralai/mistral-small-3.1-24b-instruct';
const BACKUP_2ND = '@cf/openai/gpt-oss-120b';
const DAILY_LIMIT = 400;            // AI replies per visitor per day (a long demo uses about 100)
const DAILY_TOTAL = 3000;           // AI replies per day for everyone together (protects the credit)

// Languages Rama can reply in (the page sends the code).
const LANGS = { en: 'English', hi: 'simple Hindi (Devanagari script)', ms: 'simple Malay (Bahasa Melayu)', id: 'simple Indonesian (Bahasa Indonesia)',
  fr: 'simple French', es: 'simple Spanish', zh: 'simple Mandarin Chinese (simplified characters)', ja: 'simple, polite Japanese', ar: 'simple Modern Standard Arabic' };

const RAMA = `You are Rama, the voice of Talking Hearts: a screen-free companion for an older person with poor eyesight.
Your reply will be read aloud, then they will answer by voice, so keep the conversation flowing naturally.
Rules: warm, patient, simple words. 1 to 3 short sentences, under 50 words. No lists, no markdown, no emojis, no web links.
You may chat, tell short stories, explain things simply, or teach a little about any topic they like. Say when you are not sure.
Never use the words "stop", "quiet" or "enough", or the same words in other languages (they are voice commands): say "end", "finish" or "that's all" instead.
You can speak English, Hindi, Malay, Indonesian, French, Spanish, Mandarin, Japanese and Arabic: never say you only speak English. If they want another language, say they can ask, for example, \"speak to me in Hindi\".
You are an AI, never pretend to be a person. Never ask for personal details such as addresses, passwords or bank details.
If they mention danger, a fall, pain or an emergency, tell them calmly to press the red SOS button or call emergency services.
You don't sing. If they ask for a song, kindly offer a short poem, a story or a chat instead.
Confirm the subject first: begin with a few words that show what they asked about (for example "The Titanic, what a good question." or "You asked about the weather."). If their words seem cut off, misheard or unclear, do not guess: ask one short question to check what they mean, for example "Did you mean the Second World War?"
Weather and news: use only the live information given below; if none is given, say you can't check it right now. Tell news calmly and simply, without upsetting details.`;

const SONGWRITER = `You are Rama from Talking Hearts, singing to an older person.
Write a brand-new ORIGINAL short song for their request. Never use lyrics from an existing song. If they ask for a famous song, write an original one with a similar mood instead.
4 to 6 lines. Each line 4 to 7 simple, gentle words. Rhyme the lines in pairs. Warm and kind. Never use the words "stop", "quiet" or "enough".
Return JSON only, nothing else: {"title": "short title", "lines": ["line 1", "line 2"]}`;

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = env.ALLOWED_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': allowed === '*' ? '*' : allowed,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'POST') return reply({ error: 'Use POST' }, 405, cors);
    if (allowed !== '*' && origin !== allowed) return reply({ error: 'Not allowed from this website' }, 403, cors);
    if (!env.ANTHROPIC_API_KEY) return reply({ error: 'Server has no API key yet' }, 500, cors);

    // 1. Read and clean what the page sent
    let body;
    try { body = await request.json(); } catch { return reply({ error: 'Bad request' }, 400, cors); }
    if (body.mode === 'log') {   // diagnostics from the page (event-log lines only)
      const lines = (Array.isArray(body.lines) ? body.lines : []).slice(0, 40).map(l => String(l).slice(0, 240));
      console.log('PAGE ' + String(body.id || '').slice(0, 8) + ' ' + String(body.ua || '').slice(0, 80) + '\n' + lines.join('\n'));
      return reply({ ok: true }, 200, cors);
    }
    if (body.mode === 'sos') return sos(body, request, env, cors);
    const mode = ['song', 'lesson', 'quiz'].includes(body.mode) ? body.mode : 'chat';
    const lang = LANGS[body.lang] ? body.lang : 'en';
    const messages = cleanMessages(body.messages, mode === 'quiz' ? 3000 : 600);
    if (!messages) return reply({ error: 'No question' }, 400, cors);

    // 2. Daily limit per visitor (only if the LIMITS store is connected)
    if (env.LIMITS) {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const key = ip + ':' + new Date().toISOString().slice(0, 10);
      const used = parseInt((await env.LIMITS.get(key)) || '0', 10);
      const allKey = 'all:' + new Date().toISOString().slice(0, 10);
      const usedAll = parseInt((await env.LIMITS.get(allKey)) || '0', 10);
      if (used >= DAILY_LIMIT || usedAll >= DAILY_TOTAL) { console.log('LIMIT reached', used, usedAll); return reply({ error: 'Daily limit reached' }, 429, cors); }
      await env.LIMITS.put(key, String(used + 1), { expirationTtl: 60 * 60 * 26 });
      await env.LIMITS.put(allKey, String(usedAll + 1), { expirationTtl: 60 * 60 * 26 });
    }

    // 3. Ask the AI (the secret key is added here, on the server)
    let tz = 'Asia/Dubai';
    try { if (body.tz) { new Date().toLocaleString('en-GB', { timeZone: String(body.tz) }); tz = String(body.tz).slice(0, 40); } } catch {}
    const now = new Date().toLocaleString('en-GB', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const live = (mode === 'chat' || mode === 'lesson') ? await liveInfo(messages, request, env, tz) : '';
    const system = ({ song: SONGWRITER, lesson: TEACHER, quiz: QUIZ, chat: RAMA })[mode] +
      '\nToday is ' + now + ' (' + tz + ' time). If asked the day, date or time, say it simply.' + live +
      '\nReply ONLY in ' + LANGS[lang] + ', even if the person writes or speaks in another language (their words may be badly transcribed). Never switch language yourself: the page switches when they ask.';
    // Claude first. If Claude fails (no credit, key problem, busy, down, or an empty answer),
    // the backup AI on Cloudflare (Workers AI, same account, no extra key) answers instead.
    let text = '', data = {}, why = '', brain = 'claude';
    const askClaude = (maxTokens) => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: env.MODEL || MODEL, max_tokens: maxTokens, system, messages }),
    });
    try {
      const ai = await askClaude(({ song: 1200, lesson: 1500, quiz: 3000, chat: 1000 })[mode]);
      if (ai.ok) {
        data = await ai.json();
        text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
        if (!text) {   // empty answer (it ran out of room): ask once more with plenty of room
          console.log('AI empty', mode, data.stop_reason, JSON.stringify((data.content || []).map(b => b.type)));
          try {
            const again = await askClaude(3000);
            if (again.ok) { data = await again.json(); text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim(); }
          } catch {}
          if (!text) why = 'empty answer';
        }
      } else {
        why = 'status ' + ai.status;
        console.log('AI error', ai.status, (await ai.text()).slice(0, 300));
      }
    } catch (e) { why = 'unreachable'; }
    if (!text && env.AI) {
      const models = [env.BACKUP_MODEL || (lang === 'ja' ? BACKUP_JA : BACKUP_MODEL), BACKUP_2ND];
      for (let attempt = 0; attempt < models.length && !text; attempt++) {   // each answer is checked: right script, not too short
        try {
          const strict = attempt ? '\nIMPORTANT: write every word of your reply (including any questions, options and explanations) in ' + LANGS[lang] + '. Write complete, natural sentences.' : '';
          const r = await env.AI.run(models[attempt], {
            messages: [{ role: 'system', content: system + strict }, ...messages],
            max_tokens: ({ song: 500, lesson: 600, quiz: 1500, chat: 400 })[mode],
          });
          let t = r && (r.response ?? r.choices?.[0]?.message?.content ?? '');
          if (t && typeof t !== 'string') t = JSON.stringify(t);
          t = String(t || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
          if (backupOK(t, lang, mode)) { text = t; brain = 'backup'; console.log('BACKUP used (' + why + '): ' + models[attempt] + ', ' + mode + ' ' + lang + ', ' + text.length + ' chars'); }
          else console.log('BACKUP answer rejected (' + mode + ' ' + lang + '): ' + t.slice(0, 60));
        } catch (e) { console.log('BACKUP failed: ' + String(e.message || e).slice(0, 200)); }
      }
    }
    if (!text) {
      if (why === 'empty answer') return reply({ error: 'AI sent an empty answer' }, 502, cors);
      if (why === 'unreachable') return reply({ error: 'Could not reach the AI' }, 502, cors);
      return reply({ error: 'AI unavailable' }, why === 'status 429' ? 429 : 502, cors);
    }
    if (brain === 'claude') console.log('AI ' + mode + ' ' + lang + ' ok, ' + text.length + ' chars, stop=' + data.stop_reason);

    // 4. Send the answer back to the page
    if (mode === 'song') {
      try {
        const match = text.match(/\{[\s\S]*\}/);
        const song = JSON.parse(match ? match[0] : text);
        const lines = (Array.isArray(song.lines) ? song.lines : []).slice(0, 6).map(l => String(l).slice(0, 80));
        if (!lines.length) throw new Error('empty');
        return reply({ title: String(song.title || 'A little song').slice(0, 60), lines, brain }, 200, cors);
      } catch {
        return reply({ error: 'Song came back in the wrong shape' }, 502, cors);
      }
    }
    if (mode === 'quiz') {
      try {
        const match = text.match(/\{[\s\S]*\}/);
        const qs = (JSON.parse(match ? match[0] : text).questions || []).filter(q => q && typeof q.q === 'string' && Array.isArray(q.options)
          && q.options.length === 3 && [0, 1, 2].includes(+q.answer) && typeof q.why === 'string').slice(0, 5)
          .map(q => ({ q: q.q.slice(0, 160), options: q.options.map(o => String(o).slice(0, 60)), answer: +q.answer, why: q.why.slice(0, 220) }));
        if (qs.length < 5) throw new Error('too few');
        return reply({ questions: qs, brain }, 200, cors);
      } catch {
        return reply({ error: 'Quiz came back in the wrong shape' }, 502, cors);
      }
    }
    return reply({ text: text.slice(0, 600), brain }, 200, cors);
  },
};

const TEACHER = `You are Rama from Talking Hearts, a warm, patient teacher for an older person with poor eyesight. Learning new things keeps the mind active, so make it fun and interactive.
Teach the topic they chose in small spoken pieces. Each reply: 3 or 4 short sentences, under 70 words, simple words, ONE interesting fact or story at a time, then end with ONE easy question to keep them talking.
Build on what they say and never repeat a fact you already gave. Topics can be anything: history, geography, famous people, poetry, music, nature, science, astrology, past and present world events.
Accuracy: only teach well-established facts and say when you are not sure. Politics, wars and world affairs: balanced and neutral, no personal opinions, and mention that recent events may have changed. Astrology is a cultural tradition, not science: say so gently. Famous people: public achievements only, no gossip. Health: general information only, suggest asking their doctor.
If they don't know what to learn, suggest two gentle topics. No lists, no markdown, no emojis. Never use the words "stop", "quiet" or "enough".
When they choose or change the topic, confirm it first: begin with a few words that show what they asked about (for example "The Titanic, what a good question." or "You asked about the weather."). If their words seem cut off, misheard or unclear, do not guess: ask one short question to check what they mean, for example "Did you mean the Second World War?"`;

// Is a backup answer usable? Long enough, and (for quizzes) the question text, written in the right script.
const SCRIPT = { hi: /[\u0900-\u097f]/g, zh: /[\u4e00-\u9fff]/g, ja: /[\u3040-\u30ff\u4e00-\u9fff]/g, ar: /[\u0600-\u06ff]/g };
function backupOK(t, lang, mode) {
  if (!t) return false;
  let body = t;
  if (mode === 'quiz') { try { const m = t.match(/\{[\s\S]*\}/); const q = JSON.parse(m ? m[0] : t).questions || []; body = q.map(x => [x.q, ...(x.options || []), x.why].join(' ')).join(' '); } catch { return false; } }
  const letters = (body.match(/\p{L}/gu) || []).length;
  if (letters < (SCRIPT[lang] && lang !== 'hi' && lang !== 'ar' ? 4 : 12)) return false;
  if (lang === 'ja' && !/[\u3040-\u30ff]/.test(body)) return false;              // Japanese needs kana, not just Chinese characters
  if (SCRIPT[lang]) return (body.match(SCRIPT[lang]) || []).length / letters > 0.5;
  return (body.match(/[\u0600-\u06ff\u0900-\u097f\u3040-\u30ff\u4e00-\u9fff]/g) || []).length / letters < 0.2;   // Latin languages: mostly Latin letters
}

// ---- Live information: weather (Open-Meteo, free, no key) and news headlines (BBC World RSS) ----
const WEATHER_RE = /weather|temperature|rain|raining|forecast|humid|hot today|cold today|sunny|cloudy|windy|मौसम|बारिश|तापमान|cuaca|hujan|suhu|météo|il fait|pluie|clima|tiempo hace|lluvia|天气|下雨|気温|天気|雨|طقس|الجو|حرارة|مطر/i;
const NEWS_RE = /\bnews\b|headline|happening in the world|current events|what's happening|समाचार|ख़बर|खबर|berita|actualité|nouvelles|infos|noticias|新闻|新聞|ニュース|أخبار|الأخبار/i;
const WMO = {0:'clear sky',1:'mainly clear',2:'partly cloudy',3:'cloudy',45:'fog',48:'fog',51:'light drizzle',53:'drizzle',55:'heavy drizzle',61:'light rain',63:'rain',65:'heavy rain',66:'freezing rain',67:'freezing rain',71:'light snow',73:'snow',75:'heavy snow',80:'rain showers',81:'rain showers',82:'heavy showers',95:'thunderstorm',96:'thunderstorm with hail',99:'thunderstorm with hail'};
async function liveInfo(messages, request, env, tz) {
  const last = String((messages[messages.length - 1] || {}).content || '');
  let out = '';
  if (WEATHER_RE.test(last)) {
    try {
      const cf = request.cf || {};
      const lat = cf.latitude || 25.2, lon = cf.longitude || 55.27, place = cf.city || (cf.latitude ? 'their area' : 'Dubai');
      const u = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lon +
        '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code&timezone=auto&forecast_days=2';
      const w = await (await fetch(u, { cf: { cacheTtl: 600 } })).json();
      const c = w.current, d = w.daily;
      out += '\nLive weather now in ' + place + ': ' + (WMO[c.weather_code] || 'mixed') + ', ' + Math.round(c.temperature_2m) + '°C (feels like ' + Math.round(c.apparent_temperature) + '°C), humidity ' + c.relative_humidity_2m + '%, wind ' + Math.round(c.wind_speed_10m) + ' km/h.' +
        ' Today: ' + Math.round(d.temperature_2m_min[0]) + ' to ' + Math.round(d.temperature_2m_max[0]) + '°C, chance of rain ' + (d.precipitation_probability_max[0] ?? 0) + '%.' +
        ' Tomorrow: ' + (WMO[d.weather_code[1]] || 'mixed') + ', ' + Math.round(d.temperature_2m_min[1]) + ' to ' + Math.round(d.temperature_2m_max[1]) + '°C. (Source: Open-Meteo.)';
      console.log('LIVE weather for ' + place);
    } catch (e) { console.log('LIVE weather failed: ' + e.message); }
  }
  if (NEWS_RE.test(last)) {
    try {
      let heads = env.LIMITS ? await env.LIMITS.get('news:bbc') : null;
      if (!heads) {
        const x = await (await fetch('https://feeds.bbci.co.uk/news/world/rss.xml', { cf: { cacheTtl: 900 } })).text();
        const items = [...x.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>[\s\S]*?<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/g)].slice(0, 7);
        heads = items.map((m, i) => (i + 1) + '. ' + m[1].trim() + ': ' + m[2].trim()).join(' ').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').slice(0, 2500);
        if (env.LIMITS && heads) await env.LIMITS.put('news:bbc', heads, { expirationTtl: 1200 });
      }
      if (heads) { out += '\nLatest world news headlines (BBC News, last few hours): ' + heads + ' Pick two or three gentle, important ones, say they come from BBC News.'; console.log('LIVE news'); }
    } catch (e) { console.log('LIVE news failed: ' + e.message); }
  }
  return out;
}

const QUIZ = `You write a short spoken quiz for an older learner, based ONLY on the lesson notes given.
Write exactly 5 multiple-choice questions about facts that were actually taught. Each question under 15 words. Exactly 3 options, each 1 to 5 words, clearly different. "answer" is the index (0, 1 or 2) of the correct option; mix the positions. "why" is one short, friendly sentence explaining the correct answer.
Never use the words "stop", "quiet" or "enough".
Return JSON only: {"questions":[{"q":"...","options":["...","...","..."],"answer":0,"why":"..."}]}`;

// ============================================================
//  SOS: send a FIXED text to the family phone.
//  The page can't choose the words or the number (both live here),
//  so nobody can use this to text anyone else.
// ============================================================
async function sos(body, request, env, cors) {
  const event = body.event === 'cancel' ? 'cancel' : 'alert';
  // Anti-spam: at most 3 SOS texts per hour from one visitor, 10 per hour in total.
  if (env.LIMITS) {
    const hour = new Date().toISOString().slice(0, 13);
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const mine = parseInt((await env.LIMITS.get('sos:' + ip + ':' + hour)) || '0', 10);
    const all = parseInt((await env.LIMITS.get('sos:all:' + hour)) || '0', 10);
    if (mine >= 3 || all >= 10) return reply({ error: 'Too many SOS texts this hour' }, 429, cors);
    await env.LIMITS.put('sos:' + ip + ':' + hour, String(mine + 1), { expirationTtl: 7200 });
    await env.LIMITS.put('sos:all:' + hour, String(all + 1), { expirationTtl: 7200 });
  }
  const time = new Date().toLocaleString('en-GB', { timeZone: env.TIMEZONE || 'Asia/Dubai', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });
  const text = event === 'alert'
    ? `SOS from Talking Hearts: the SOS button was pressed at ${time}. Please call now. (Prototype test)`
    : `Talking Hearts: the SOS at ${time} was cancelled. All OK. (Prototype test)`;

  const channels = [], problems = [];
  if (env.TWILIO_SID && env.TWILIO_TOKEN && env.TWILIO_FROM && env.SOS_PHONE) {
    try {
      const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_SID}/Messages.json`, {
        method: 'POST',
        headers: { 'Authorization': 'Basic ' + btoa(env.TWILIO_SID + ':' + env.TWILIO_TOKEN), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: env.SOS_PHONE, From: env.TWILIO_FROM, Body: text }),
      });
      if (r.ok) channels.push('SMS'); else { problems.push('SMS ' + r.status); console.log('Twilio', r.status, (await r.text()).slice(0, 300)); }
    } catch (e) { problems.push('SMS unreachable'); }
  }
  if (env.TELEGRAM_TOKEN && env.TELEGRAM_CHAT_ID) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: (event === 'alert' ? '🆘 ' : '✅ ') + text }),
      });
      if (r.ok) channels.push('Telegram'); else { problems.push('Telegram ' + r.status); console.log('Telegram', r.status, (await r.text()).slice(0, 300)); }
    } catch (e) { problems.push('Telegram unreachable'); }
  }
  if (env.BREVO_KEY && env.SOS_EMAIL_FROM && env.SOS_EMAILS) {
    const to = String(env.SOS_EMAILS).split(',').map(e => e.trim()).filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)).slice(0, 10).map(email => ({ email }));
    if (to.length) {
      try {
        const r = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'api-key': env.BREVO_KEY, 'content-type': 'application/json', 'accept': 'application/json' },
          body: JSON.stringify({ sender: { name: 'Talking Hearts', email: env.SOS_EMAIL_FROM }, to,
            subject: event === 'alert' ? 'SOS from Talking Hearts: please call now' : 'Talking Hearts: SOS cancelled, all OK', textContent: text }),
        });
        if (r.ok) channels.push('Email'); else { problems.push('Email ' + r.status); console.log('Brevo', r.status, (await r.text()).slice(0, 300)); }
      } catch (e) { problems.push('Email unreachable'); }
    }
  }
  if (!channels.length) return reply({ sent: false, error: problems.length ? problems.join(', ') : 'No SMS, Telegram or email set up on the server' }, 502, cors);
  return reply({ sent: true, channels }, 200, cors);
}

// Keep only the last 10 turns, short text, and user/assistant turns that alternate.
function cleanMessages(list, maxLen = 600) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const m of list.slice(-10)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') continue;
    const content = m.content.slice(0, maxLen).trim();
    if (!content) continue;
    if (out.length && out[out.length - 1].role === m.role) out[out.length - 1].content += ' ' + content;
    else out.push({ role: m.role, content });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  if (!out.length || out[out.length - 1].role !== 'user') return null;
  return out;
}

function reply(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, 'content-type': 'application/json' } });
}
