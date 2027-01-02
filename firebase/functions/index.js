/* BLR Metro server code (runs on Google's side, region asia-south1). */
const { onDocumentCreated, onDocumentUpdated, onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');

initializeApp();
const REGION = 'asia-south1';
const HIDE_AFTER = 3; // different people reporting the same profile
const db = () => getFirestore();

async function nameOf(uid) {
  try { const p = await db().doc(`profiles/${uid}`).get(); return (p.exists && p.get('n')) || 'Someone'; } catch (e) { return 'Someone'; }
}

// Send a phone notification to this person, if they haven't switched that kind off (removes dead tokens).
// kinds: like, match, msg, shot, ref, unlock, photo, hops, nudge, call
async function pushTo(uid, title, body, kind, open) {
  const ref = db().doc(`tokens/${uid}`);
  const snap = await ref.get();
  const lang = snap.exists && snap.get('lang') === 'kn' ? 'kn' : 'en';
  const pick = (x) => (x && typeof x === 'object' ? (x[lang] || x.en) : x);
  title = pick(title); body = pick(body);
  const tokens = (snap.exists && snap.get('t')) || [];
  if (!tokens.length) return;
  const prefs = (snap.exists && snap.get('prefs')) || {};
  if (kind && prefs[kind] === false) return;
  const res = await getMessaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
    data: { open: open || 'buddy' },
    android: { priority: 'high', notification: { channelId: 'blr_default', tag: 'lom' } },
  });
  const dead = [];
  res.responses.forEach((r, i) => {
    const c = r.error && r.error.code;
    if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token') dead.push(tokens[i]);
  });
  if (dead.length) await ref.set({ t: tokens.filter((t) => !dead.includes(t)) }, { merge: true });
}

// When a profile is reported by 3 different people, hide it until the admin reviews it.
exports.autoHideOnReports = onDocumentCreated({ document: 'reports/{id}', region: REGION }, async (event) => {
  const r = event.data && event.data.data();
  if (!r || !r.about) return;
  const snap = await db().collection('reports').where('about', '==', r.about).get();
  const people = new Set(snap.docs.map((d) => d.get('by')));
  if (people.size >= HIDE_AFTER) {
    const now = Date.now();
    await db().doc(`profiles/${r.about}`).set({ hidden: true, hiddenAt: now, at: now }, { merge: true });
  }
});

// Rewards for inviting friends: 5 hops a day, +2 for each of the first 5 friends (15), Missed Stop at 7,
// 20 a day at 12; badges at 10 (silver), 20 (gold), 30 (diamond), 50 (platinum).
const DAY = 24 * 60 * 60 * 1000;
const hopLimit = (refs) => { const r = Math.max(0, refs | 0); return r >= 12 ? 20 : 5 + 2 * Math.min(r, 5); };
const badgeOf = (refs) => (refs >= 50 ? 'platinum' : refs >= 30 ? 'diamond' : refs >= 20 ? 'gold' : refs >= 10 ? 'silver' : '');
const BADGE_TXT = { silver: 'Silver 🥈', gold: 'Gold 🥇', diamond: 'Diamond 💎', platinum: 'Platinum 🏆' };
const BADGE_KN = { silver: 'ಸಿಲ್ವರ್ 🥈', gold: 'ಗೋಲ್ಡ್ 🥇', diamond: 'ಡೈಮಂಡ್ 💎', platinum: 'ಪ್ಲಾಟಿನಂ 🏆' };

// Every hop: check the limit (liking back is free), credit the friend who invited this rider on their first hop,
// and tell the other person someone liked them.
exports.notifyLike = onDocumentCreated({ document: 'likes/{id}', region: REGION }, async (event) => {
  const l = event.data && event.data.data();
  if (!l || !l.to || !l.from) return;
  const fs = db();
  const likedBack = (await fs.doc(`likes/${l.to}_${l.from}`).get()).exists;
  const qRef = fs.doc(`quota/${l.from}`);
  let allowed = true, firstHop = false;
  await fs.runTransaction(async (tx) => {
    const q = (await tx.get(qRef)).data() || {};
    const now = Date.now();
    let used = q.used || 0, lockUntil = q.lockUntil || 0;
    if (lockUntil && now >= lockUntil) { used = 0; lockUntil = 0; }
    else if (!lockUntil && q.lastHop && now - q.lastHop >= DAY) used = 0;
    firstHop = !q.firstHop;
    const upd = { firstHop: q.firstHop || now };
    if (!likedBack) {
      if (lockUntil && now < lockUntil) allowed = false;
      else {
        used += 1; upd.used = used; upd.lastHop = now;
        if (used >= hopLimit(q.refs)) upd.lockUntil = now + DAY; else upd.lockUntil = 0;
      }
    }
    tx.set(qRef, upd, { merge: true });
  });
  if (!allowed) { await event.data.ref.delete(); return; }

  // first hop of someone who joined with an invite code: thank the friend who invited them
  if (firstHop) {
    const refDoc = await fs.doc(`refs/${l.from}`).get();
    if (refDoc.exists && !refDoc.get('credited')) {
      const by = refDoc.get('by');
      await refDoc.ref.set({ credited: Date.now() }, { merge: true });
      const byRef = fs.doc(`quota/${by}`);
      let refs = 0;
      await fs.runTransaction(async (tx) => {
        const q = (await tx.get(byRef)).data() || {};
        refs = (q.refs || 0) + 1;
        // a bigger limit takes effect straight away
        const upd = { refs };
        if (q.lockUntil && (q.used || 0) < hopLimit(refs)) upd.lockUntil = 0;
        tx.set(byRef, upd, { merge: true });
      });
      const n = await nameOf(l.from);
      let extra = `you now get ${hopLimit(refs)} hops a day.`, extraKn = `ಈಗ ನಿಮಗೆ ದಿನಕ್ಕೆ ${hopLimit(refs)} ಹಾಪ್ಸ್.`;
      if (refs === 7) { extra = 'you’ve unlocked ⏮ Missed Stop – bring back profiles you skipped.'; extraKn = 'ನೀವು ⏮ ಮಿಸ್ಡ್ ಸ್ಟಾಪ್ ಅನ್‌ಲಾಕ್ ಮಾಡಿದ್ದೀರಿ – ಬಿಟ್ಟ ಪ್ರೊಫೈಲ್‌ಗಳನ್ನು ಮರಳಿ ತನ್ನಿ.'; }
      if (refs === 12) { extra = 'you now get 20 hops a day!'; extraKn = 'ಈಗ ನಿಮಗೆ ದಿನಕ್ಕೆ 20 ಹಾಪ್ಸ್!'; }
      await pushTo(by, { en: 'Your invite worked! 🎟', kn: 'ನಿಮ್ಮ ಆಹ್ವಾನ ಯಶಸ್ವಿ! 🎟' }, { en: `${n} joined with your code – ${extra}`, kn: `${n} ನಿಮ್ಮ ಕೋಡ್‌ನೊಂದಿಗೆ ಸೇರಿದರು – ${extraKn}` }, 'ref');
      const badge = badgeOf(refs);
      if (badge && badge !== badgeOf(refs - 1)) {
        await fs.doc(`profiles/${by}`).set({ badge, at: Date.now() }, { merge: true });
        await pushTo(by, { en: `You’re now a ${BADGE_TXT[badge]} Rider!`, kn: `ನೀವು ಈಗ ${BADGE_KN[badge]} ರೈಡರ್!` }, { en: `Thanks for bringing ${refs} riders to Life on a Metro. Your badge now shows on your profile.`, kn: `Life on a Metro ಗೆ ${refs} ಪ್ರಯಾಣಿಕರನ್ನು ಕರೆತಂದಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದ. ನಿಮ್ಮ ಬ್ಯಾಡ್ಜ್ ಈಗ ಪ್ರೊಫೈಲ್‌ನಲ್ಲಿ ಕಾಣುತ್ತದೆ.` }, 'ref');
      }
    }
  }
  if (!likedBack) await pushTo(l.to, { en: 'Someone liked you 💜', kn: 'ಯಾರೋ ನಿಮ್ಮನ್ನು ಇಷ್ಟಪಟ್ಟಿದ್ದಾರೆ 💜' }, { en: 'Open Life on a Metro to see who’s riding near you.', kn: 'ನಿಮ್ಮ ಹತ್ತಿರ ಯಾರು ಪ್ರಯಾಣಿಸುತ್ತಿದ್ದಾರೆ ನೋಡಲು Life on a Metro ತೆರೆಯಿರಿ.' }, 'like');
});

// Same coach (both hopped on): tell both people.
exports.notifyMatch = onDocumentCreated({ document: 'matches/{mid}', region: REGION }, async (event) => {
  const m = event.data && event.data.data();
  if (!m || !Array.isArray(m.u) || m.u.length !== 2) return;
  const [a, b] = m.u;
  const [na, nb] = await Promise.all([nameOf(a), nameOf(b)]);
  await Promise.all([
    pushTo(a, { en: 'Same coach! 🎉', kn: 'ಒಂದೇ ಕೋಚ್! 🎉' }, { en: `You and ${nb} both hopped on. Say hi!`, kn: `ನೀವು ಮತ್ತು ${nb} ಇಬ್ಬರೂ ಹಾಪ್ ಆನ್ ಮಾಡಿದ್ದೀರಿ. ಹಾಯ್ ಹೇಳಿ!` }, 'match'),
    pushTo(b, { en: 'Same coach! 🎉', kn: 'ಒಂದೇ ಕೋಚ್! 🎉' }, { en: `You and ${na} both hopped on. Say hi!`, kn: `ನೀವು ಮತ್ತು ${na} ಇಬ್ಬರೂ ಹಾಪ್ ಆನ್ ಮಾಡಿದ್ದೀರಿ. ಹಾಯ್ ಹೇಳಿ!` }, 'match'),
  ]);
});

// New chat message, or a screenshot of the chat.
exports.notifyMessage = onDocumentCreated({ document: 'matches/{mid}/msgs/{id}', region: REGION }, async (event) => {
  const q = event.data && event.data.data();
  if (!q || !q.by) return;
  // remember who has spoken: until both have, the first message is the only one allowed (see the rules)
  if (!q.sys) { try { await db().doc(`matches/${event.params.mid}`).set({ said: { [q.by]: true } }, { merge: true }); } catch (e) { logger.warn('said', e.message || e); } }
  const m = await db().doc(`matches/${event.params.mid}`).get();
  const u = (m.exists && m.get('u')) || [];
  const other = u.find((x) => x !== q.by);
  if (!other || m.get('closed')) return;
  const n = await nameOf(q.by);
  if (q.sys === 'shot') return pushTo(other, { en: '📸 Screenshot taken', kn: '📸 ಸ್ಕ್ರೀನ್‌ಶಾಟ್ ತೆಗೆಯಲಾಗಿದೆ' }, { en: `${n} took a screenshot of your chat.`, kn: `${n} ನಿಮ್ಮ ಚಾಟ್‌ನ ಸ್ಕ್ರೀನ್‌ಶಾಟ್ ತೆಗೆದಿದ್ದಾರೆ.` }, 'shot');
  if (q.sys === 'pshot') return pushTo(other, { en: '📸 Screenshot taken', kn: '📸 ಸ್ಕ್ರೀನ್‌ಶಾಟ್ ತೆಗೆಯಲಾಗಿದೆ' }, { en: `${n} took a screenshot of your profile photo.`, kn: `${n} ನಿಮ್ಮ ಪ್ರೊಫೈಲ್ ಫೋಟೋದ ಸ್ಕ್ರೀನ್‌ಶಾಟ್ ತೆಗೆದಿದ್ದಾರೆ.` }, 'shot');
  const text = String(q.tx || '');
  await pushTo(other, `💬 ${n}`, q.once ? { en: 'Sent you a message that disappears after you read it.', kn: 'ಓದಿದ ನಂತರ ಮಾಯವಾಗುವ ಸಂದೇಶ ಕಳುಹಿಸಿದ್ದಾರೆ.' } : (text.length > 120 ? text.slice(0, 117) + '…' : text), 'msg');
});

// Someone took a screenshot of your profile.
exports.notifyProfileShot = onDocumentCreated({ document: 'shots/{id}', region: REGION }, async (event) => {
  const s = event.data && event.data.data();
  if (!s || !s.about || !s.by) return;
  const n = await nameOf(s.by);
  await pushTo(s.about, { en: '📸 Screenshot taken', kn: '📸 ಸ್ಕ್ರೀನ್‌ಶಾಟ್ ತೆಗೆಯಲಾಗಿದೆ' }, { en: `${n} took a screenshot of your profile.`, kn: `${n} ನಿಮ್ಮ ಪ್ರೊಫೈಲ್‌ನ ಸ್ಕ್ರೀನ್‌ಶಾಟ್ ತೆಗೆದಿದ್ದಾರೆ.` }, 'shot');
});

// Chat unlocked (both within 25 km) and "photo shown to you".
exports.notifyMatchChange = onDocumentUpdated({ document: 'matches/{mid}', region: REGION }, async (event) => {
  const b = event.data.before.data() || {}, a = event.data.after.data() || {};
  const u = a.u || [];
  if (u.length !== 2 || a.closed) return;
  const jobs = [];
  if (a.unlocked && !b.unlocked) {
    const [n0, n1] = await Promise.all([nameOf(u[0]), nameOf(u[1])]);
    jobs.push(pushTo(u[0], { en: 'Your chat is open! 🔓', kn: 'ನಿಮ್ಮ ಚಾಟ್ ತೆರೆದಿದೆ! 🔓' }, { en: `You and ${n1} are within 25 km – say hi!`, kn: `ನೀವು ಮತ್ತು ${n1} 25 ಕಿ.ಮೀ ಒಳಗಿದ್ದೀರಿ – ಹಾಯ್ ಹೇಳಿ!` }, 'unlock'));
    jobs.push(pushTo(u[1], { en: 'Your chat is open! 🔓', kn: 'ನಿಮ್ಮ ಚಾಟ್ ತೆರೆದಿದೆ! 🔓' }, { en: `You and ${n0} are within 25 km – say hi!`, kn: `ನೀವು ಮತ್ತು ${n0} 25 ಕಿ.ಮೀ ಒಳಗಿದ್ದೀರಿ – ಹಾಯ್ ಹೇಳಿ!` }, 'unlock'));
  }
  const ra = a.reveal || {}, rb = b.reveal || {};
  for (const who of u) {
    if (ra[who] === true && rb[who] !== true) {
      const other = u.find((x) => x !== who);
      const n = await nameOf(who);
      jobs.push(pushTo(other, { en: `${n} is showing you their photo 🔓`, kn: `${n} ತಮ್ಮ ಫೋಟೋ ತೋರಿಸುತ್ತಿದ್ದಾರೆ 🔓` }, { en: 'Open your chat and tap their name to see it.', kn: 'ನಿಮ್ಮ ಚಾಟ್ ತೆರೆದು ಅವರ ಹೆಸರು ಒತ್ತಿ ನೋಡಿ.' }, 'photo'));
    }
  }
  await Promise.all(jobs);
});

// One hourly job (Bengaluru time): hops refilled, quiet-chat nudges (7 pm), morning news digest (8 am),
// weekend events (Friday 6 pm).
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function parseDay(str) { // "13 Dec 2026" or "13–14 Dec 2026" -> first day, IST midnight (ms)
  const m = /(\d{1,2})(?:\s*[–-]\s*\d{1,2})?\s+([A-Za-z]{3})[a-z]*\s+(\d{4})/.exec(String(str || ''));
  if (!m || MONTHS[m[2].toLowerCase()] == null) return null;
  return Date.UTC(+m[3], MONTHS[m[2].toLowerCase()], +m[1]) - 5.5 * 3600e3;
}
async function sendTopic(topic, title, body) {
  await getMessaging().send({ topic, notification: { title, body }, data: { open: topic },
    android: { priority: 'high', notification: { channelId: 'blr_default', tag: topic } } });
}
// riders who switched on a news alert (Notification settings) get it in their own language
async function pushAllWho(kind, title, body) {
  const q = await db().collection('tokens').where(`prefs.${kind}`, '==', true).get();
  for (const d of q.docs) { try { await pushTo(d.id, title, body, kind, kind); } catch (e) { logger.warn('news alert', d.id, e.message || e); } }
}
exports.hourly = onSchedule({ schedule: 'every 60 minutes', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const fs = db(), now = Date.now();
  // one-time: record who has already spoken in chats that existed before the "one message until they reply" rule
  try { const mg = fs.doc('site/migSaid'); if (!(await mg.get()).exists) { const ms = await fs.collection('matches').get();
    for (const m of ms.docs) { if (m.get('said')) continue; const said = {}; (await m.ref.collection('msgs').get()).docs.forEach((d) => { const x = d.data(); if (x.by && !x.sys) said[x.by] = true; }); if (Object.keys(said).length) await m.ref.set({ said }, { merge: true }); }
    await mg.set({ at: now }); } } catch (e) { logger.warn('migSaid', e.message || e); }
  // people who join after being added to someone's "hide me" list are hidden within the hour
  try { const hs = await fs.collection('hide').get(); for (const d of hs.docs) { try { await applyHide(d.id); } catch (e) {} } } catch (e) { logger.warn('hide sync', e.message || e); }
  // Game Zone: last week's winner, and unclaimed prizes passed on
  try { await gzWeekly(fs, now); } catch (e) { logger.warn('gz weekly', e.message || e); }
  const ist = new Date(now + 5.5 * 3600e3), hour = ist.getUTCHours(), dow = ist.getUTCDay();

  // clean-up: no face keys, photo scores or checked selfie photos are kept any more
  try {
    const fx = await fs.collection('faces').get();
    for (const d of fx.docs) { const F = d.data() || {}; if (F.d || F.ph || F.nm || (F.url && F.st !== 'pending')) { try { await faceGate(d.id); } catch (e) {} } }
  } catch (e) { logger.warn('face clean-up', e.message || e); }

  // hops are back
  const q = await fs.collection('quota').where('lockUntil', '<=', now).where('lockUntil', '>', now - 3 * 3600e3).get();
  for (const d of q.docs) {
    const lu = d.get('lockUntil');
    if (!lu || d.get('hopsNotified') === lu) continue;
    await d.ref.set({ hopsNotified: lu }, { merge: true });
    await pushTo(d.id, { en: 'Your hops are back 💜', kn: 'ನಿಮ್ಮ ಹಾಪ್ಸ್ ಮರಳಿ ಬಂದಿವೆ 💜' }, { en: `You have ${hopLimit(d.get('refs'))} hops today – see who’s riding near you.`, kn: `ಇಂದು ನಿಮಗೆ ${hopLimit(d.get('refs'))} ಹಾಪ್ಸ್ – ನಿಮ್ಮ ಹತ್ತಿರ ಯಾರು ಪ್ರಯಾಣಿಸುತ್ತಿದ್ದಾರೆ ನೋಡಿ.` }, 'hops');
  }

  // quiet chat nudge, once per match, at 7 pm
  if (hour === 19) {
    const m = await fs.collection('matches').where('last', '<', now - 3 * DAY).where('last', '>', now - 30 * DAY).get();
    for (const d of m.docs) {
      const x = d.data();
      if (x.closed || !(x.unlocked || x.opened) || x.nudgedAt || !Array.isArray(x.u)) continue;
      await d.ref.set({ nudgedAt: now }, { merge: true });
      const [n0, n1] = await Promise.all([nameOf(x.u[0]), nameOf(x.u[1])]);
      await pushTo(x.u[0], { en: 'Say hi again? 👋', kn: 'ಮತ್ತೆ ಹಾಯ್ ಹೇಳುವಿರಾ? 👋' }, { en: `You and ${n1} haven’t talked in a few days.`, kn: `ನೀವು ಮತ್ತು ${n1} ಕೆಲವು ದಿನಗಳಿಂದ ಮಾತಾಡಿಲ್ಲ.` }, 'nudge');
      await pushTo(x.u[1], { en: 'Say hi again? 👋', kn: 'ಮತ್ತೆ ಹಾಯ್ ಹೇಳುವಿರಾ? 👋' }, { en: `You and ${n0} haven’t talked in a few days.`, kn: `ನೀವು ಮತ್ತು ${n0} ಕೆಲವು ದಿನಗಳಿಂದ ಮಾತಾಡಿಲ್ಲ.` }, 'nudge');
    }
  }

  // news-based alerts read the same news file the app shows
  if (hour === 8 || (dow === 5 && hour === 18)) {
    let news = null;
    try { const r = await fetch('https://raw.githubusercontent.com/theblissfulgreen/blrmetro/main/news.json?t=' + now); news = await r.json(); } catch (e) { news = null; }
    if (news && hour === 8) {
      const sec = news.sec || {};
      const n = (k) => (Array.isArray(sec[k]) ? sec[k].length : 0);
      const N = n('blr') + n('india') + n('world');
      const cut = (x) => (x.length > 90 ? x.slice(0, 87) + '…' : x);
      const it = (news.items || [])[0] || {};
      const body = { en: it.en ? `${cut(it.en)} · ${N} stories today` : `${N} stories today`, kn: (it.kn || it.en) ? `${cut(it.kn || it.en)} · ಇಂದು ${N} ಸುದ್ದಿಗಳು` : `ಇಂದು ${N} ಸುದ್ದಿಗಳು` };
      await pushAllWho('digest', { en: '☀️ Good morning, Bengaluru', kn: '☀️ ಶುಭೋದಯ, ಬೆಂಗಳೂರು' }, body);
    }
    if (news && dow === 5 && hour === 18) {
      const sat = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1) - 5.5 * 3600e3;
      const ev = (news.events || []).filter((e) => { const t = parseDay(e.date); return t != null && t >= sat && t < sat + 2 * DAY; });
      if (ev.length) await pushAllWho('events', { en: `🎉 This weekend: ${ev.length} event${ev.length === 1 ? '' : 's'} in Bengaluru`, kn: `🎉 ಈ ವಾರಾಂತ್ಯ: ಬೆಂಗಳೂರಿನಲ್ಲಿ ${ev.length} ಕಾರ್ಯಕ್ರಮ${ev.length === 1 ? '' : 'ಗಳು'}` }, { en: ev.slice(0, 2).map((e) => e.title).join(' · '), kn: ev.slice(0, 2).map((e) => e.kn || e.title).join(' · ') });
    }
  }
});

// Incoming voice call: ring the other person's phone.
// Incoming call: a data message so the app can ring like a phone call, even on the lock screen.
async function callPush(uid, data) {
  const snap = await db().doc(`tokens/${uid}`).get();
  const tokens = (snap.exists && snap.get('t')) || [];
  if (!tokens.length) return;
  const prefs = (snap.exists && snap.get('prefs')) || {};
  if (data.type === 'call' && prefs.call === false) return;
  const res = await getMessaging().sendEachForMulticast({ tokens, data, android: { priority: 'high', ttl: 60000 } });
  const dead = [];
  res.responses.forEach((r, i) => { const c = r.error && r.error.code; if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token') dead.push(tokens[i]); });
  if (dead.length) await db().doc(`tokens/${uid}`).set({ t: tokens.filter((t) => !dead.includes(t)) }, { merge: true });
}
exports.notifyCall = onDocumentCreated({ document: 'calls/{id}', region: REGION }, async (event) => {
  const c = event.data && event.data.data();
  if (!c || !c.to || !c.from || c.status !== 'ringing') return;
  const n = await nameOf(c.from);
  await callPush(c.to, { type: 'call', cid: event.params.id, mid: String(c.mid || ''), name: String(n || '') });
});
// Call answered, declined, cancelled or missed: stop the ringing on the other phone.
exports.notifyCallEnd = onDocumentUpdated({ document: 'calls/{id}', region: REGION }, async (event) => {
  const b = event.data && event.data.before && event.data.before.data();
  const a = event.data && event.data.after && event.data.after.data();
  if (!b || !a || b.status !== 'ringing' || a.status === 'ringing') return;
  await callPush(a.to, { type: 'callend', cid: event.params.id });
});

// Short-lived passwords for the call relay (Cloudflare). The relay key stays on the server (GitHub secrets).
exports.turnCredentials = onDocumentWritten({ document: 'turnReq/{uid}', region: REGION }, async (event) => {
  const after = event.data && event.data.after && event.data.after.data();
  if (!after) return;
  const uid = event.params.uid;
  const stun = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  let ice = stun;
  const keyId = process.env.CF_TURN_KEY_ID, token = process.env.CF_TURN_API_TOKEN;
  if (keyId && token) {
    for (const path of ['generate-ice-servers', 'generate']) {
      try {
        const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/${path}`, {
          method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl: 86400 }),
        });
        if (!r.ok) continue;
        const j = await r.json();
        if (j && Array.isArray(j.iceServers) && j.iceServers.length) { ice = stun.concat(j.iceServers); break; }
        if (j && j.iceServers && j.iceServers.urls) { ice = stun.concat([j.iceServers]); break; }
      } catch (e) { console.warn('turn', e && e.message); }
    }
  }
  await db().doc(`turn/${uid}`).set({ ice, at: Date.now() });
});

// ---------- Address search (Google Places API New), with a hard daily cap (key: PLACES_KEY secret) ----------
const { onRequest } = require('firebase-functions/v2/https');
const { logger } = require('firebase-functions');
const { FieldValue } = require('firebase-admin/firestore');
const PLACES_DAILY_CAP = 300; // per kind (suggestions / picked places) per day – keeps within Google's free allowance
const BLR_BOX = { low: { latitude: 12.70, longitude: 77.30 }, high: { latitude: 13.25, longitude: 77.90 } };
const ORIGINS = ['https://ridevibe.live', 'https://www.ridevibe.live', 'http://localhost', 'https://localhost'];
async function underCap(kind) {
  const day = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // India date
  const ref = db().doc(`usage/places-${day}`), mref = db().doc(`usage/places-month-${day.slice(0, 7)}`);
  return db().runTransaction(async (tx) => {
    const s = await tx.get(ref), m = await tx.get(mref); const n = (s.exists && s.get(kind)) || 0, mn = (m.exists && m.get(kind)) || 0;
    if (n >= PLACES_DAILY_CAP || mn >= 4500) return false; // Google's free allowance is per month (5,000 for Pro): stop at 4,500
    tx.set(ref, { [kind]: FieldValue.increment(1), day }, { merge: true }); tx.set(mref, { [kind]: FieldValue.increment(1), month: day.slice(0, 7) }, { merge: true }); return true;
  });
}
exports.places = onRequest({ region: REGION, invoker: 'public', maxInstances: 3, timeoutSeconds: 15 }, async (req, res) => {
  const o = req.get('origin') || '';
  if (ORIGINS.includes(o)) res.set('Access-Control-Allow-Origin', o);
  res.set('Vary', 'Origin');
  if (req.method === 'OPTIONS') { res.set('Access-Control-Allow-Methods', 'GET'); res.status(204).send(''); return; }
  const key = process.env.PLACES_KEY;
  if (!key) { res.json({ off: true }); return; }
  const q = String(req.query.q || '').trim().slice(0, 120);
  const id = String(req.query.id || '').trim();
  const s = String(req.query.s || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
  const lang = req.query.l === 'kn' ? 'kn' : 'en';
  try {
    if (id) {
      if (!/^[A-Za-z0-9_-]{10,300}$/.test(id)) { res.status(400).json({ err: 'bad id' }); return; }
      if (!(await underCap('det'))) { res.json({ paused: true }); return; }
      const r = await fetch(`https://places.googleapis.com/v1/places/${id}?languageCode=${lang}${s ? `&sessionToken=${s}` : ''}`, {
        headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'id,displayName,formattedAddress,location' },
      });
      const d = await r.json();
      if (!r.ok || !d.location) { res.json({ err: 'not found' }); return; }
      const lat = d.location.latitude, lon = d.location.longitude;
      if (lat < BLR_BOX.low.latitude || lat > BLR_BOX.high.latitude || lon < BLR_BOX.low.longitude || lon > BLR_BOX.high.longitude) { res.json({ outside: true }); return; }
      res.set('Cache-Control', 'private, max-age=3600');
      res.json({ name: (d.displayName && d.displayName.text) || '', addr: d.formattedAddress || '', lat, lon });
      return;
    }
    if (q.length < 3) { res.json({ list: [] }); return; }
    if (!(await underCap('ac'))) { res.json({ paused: true }); return; }
    const r = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key },
      body: JSON.stringify({ input: q, sessionToken: s || undefined, languageCode: lang, includedRegionCodes: ['in'], locationRestriction: { rectangle: BLR_BOX } }),
    });
    const d = await r.json();
    if (!r.ok) { logger.warn('places autocomplete', r.status, JSON.stringify(d).slice(0, 300)); res.json({ err: 'search failed' }); return; }
    const list = (d.suggestions || []).filter((x) => x.placePrediction).slice(0, 5).map((x) => {
      const p = x.placePrediction; const f = p.structuredFormat || {};
      return { id: p.placeId, main: (f.mainText && f.mainText.text) || (p.text && p.text.text) || '', sec: (f.secondaryText && f.secondaryText.text) || '' };
    });
    res.json({ list });
  } catch (e) { logger.error('places', e); res.status(500).json({ err: 'server' }); }
});

// =====================================================================================
// Safety, legal records and account deletion
// - Reports made from a chat get a server-made copy of the recent messages (evidence), admin-only.
// - "Delete my data": the person disappears for everyone at once; a sealed record (identity, reports,
//   reported chats) is kept for 180 days as Indian IT Rules 2021 require, then removed automatically.
// - Rider lookup for the admin page (by phone, email or account ID), with a downloadable result.
// =====================================================================================
const { getAuth } = require('firebase-admin/auth');
const { getStorage } = require('firebase-admin/storage');
const KEEP_DAYS = 180;

async function lastMsgs(mid, n) {
  const s = await db().collection(`matches/${mid}/msgs`).orderBy('at', 'desc').limit(n).get();
  return s.docs.map((d) => ({ by: d.get('by') || '', tx: String(d.get('tx') || d.get('sys') || ''), at: d.get('at') || 0 })).reverse();
}
// The whole chat, oldest first: the 180-day safety copy (vault) plus anything still in the chat.
// Messages that riders no longer see (disappeared, deleted, chat ended or account deleted) are marked gone.
async function allMsgs(mid) {
  const live = await db().collection(`matches/${mid}/msgs`).get();
  const vault = await db().collection(`vault/${mid}/msgs`).get();
  const byId = new Map();
  const row = (d, gone) => ({ by: d.get('by') || '', tx: String(d.get('tx') || d.get('sys') || ''), at: d.get('at') || 0, ...(d.get('once') ? { once: true } : {}), ...(gone ? { gone: true } : {}) });
  const liveIds = new Set(live.docs.map((d) => d.id));
  for (const d of vault.docs) byId.set(d.id, row(d, !liveIds.has(d.id)));
  for (const d of live.docs) byId.set(d.id, row(d, false));
  return [...byId.values()].sort((a, b) => a.at - b.at);
}
// Save a long chat in parts of 300 messages (keeps each saved document well under Firestore's size limit).
async function saveChat(base, key, msgs, extra) {
  const parts = Math.max(1, Math.ceil(msgs.length / 300));
  for (let k = 0; k < parts; k++) await db().doc(`${base}/${key}_${String(k).padStart(3, '0')}`).set({ ...(extra || {}), part: k, parts, msgs: msgs.slice(k * 300, k * 300 + 300) });
  return parts;
}
async function authInfo(uid) {
  try {
    const u = await getAuth().getUser(uid);
    return { uid, email: u.email || '', phone: u.phoneNumber || '', name: u.displayName || '', providers: (u.providerData || []).map((p) => p.providerId),
      created: u.metadata.creationTime || '', lastSignIn: u.metadata.lastSignInTime || '', disabled: !!u.disabled };
  } catch (e) { return null; }
}

// Evidence: a copy of the WHOLE chat the report came from, kept with the report for 180 days.
exports.reportEvidence = onDocumentCreated({ document: 'reports/{id}', region: REGION }, async (event) => {
  const r = event.data && event.data.data();
  if (!r || !r.mid || !r.by || !r.about) return;
  const mid = String(r.mid);
  try {
    const m = await db().doc(`matches/${mid}`).get();
    const u = (m.exists && m.get('u')) || [];
    if (!u.includes(r.by) || !u.includes(r.about)) return; // only the reporter's own chat with that person
    const ev = await allMsgs(mid);
    await saveChat(`reports/${event.params.id}/ev`, 'chat', ev, { mid });
    await event.data.ref.set({ evidenceCount: ev.length, evidenceAt: Date.now(), keepUntil: Date.now() + KEEP_DAYS * DAY }, { merge: true });
  } catch (e) { logger.warn('evidence', e); }
});

// 180-day private safety copy of every chat message. Riders never see it; only the admin can read it,
// for safety reports and written legal requests. purgeOld deletes each message 180 days after it was sent.
exports.vaultCopy = onDocumentCreated({ document: 'matches/{mid}/msgs/{id}', region: REGION }, async (event) => {
  const q = event.data && event.data.data();
  if (!q || !q.by) return;
  const mid = event.params.mid;
  const at = Number(q.at) || Date.now();
  const keep = { by: String(q.by), at, savedAt: Date.now() };
  if (q.tx != null) keep.tx = String(q.tx).slice(0, 5000);
  if (q.sys) keep.sys = String(q.sys);
  if (q.once) keep.once = true;
  try {
    const m = await db().doc(`matches/${mid}`).get();
    const u = [...new Set([...((m.exists && m.get('u')) || []), String(q.by)])];
    await db().doc(`vault/${mid}/msgs/${event.params.id}`).set(keep);
    const v = db().doc(`vault/${mid}`);
    const cur = await v.get();
    const names = (cur.exists && cur.get('names')) || {};
    for (const x of u) if (!names[x] || names[x] === 'Someone') names[x] = await nameOf(x);
    await v.set({ u, names, last: at, first: cur.exists && cur.get('first') ? Math.min(cur.get('first'), at) : at }, { merge: true });
  } catch (e) { logger.warn('vault', e); }
});

async function delWhere(col, field, value) {
  const s = await db().collection(col).where(field, '==', value).get();
  for (const d of s.docs) await d.ref.delete();
  return s.size;
}
async function delColl(path) {
  const s = await db().collection(path).get();
  for (const d of s.docs) await d.ref.delete();
}

// "Hide me from people I know": the app keeps a private list in hide/{uid} (phone numbers / emails).
// The server finds those accounts and hides both people from each other with block records marked hide:true.
// Nobody is told, and the list is never shown to anyone (hideRes/{uid} is server-only).
const normHide = (x) => { x = String(x || '').trim().toLowerCase(); if (!x) return ''; if (x.includes('@')) return x; const d = x.replace(/\D/g, ''); return d.length >= 10 ? '+91' + d.slice(-10) : ''; };
async function applyHide(uid) {
  const h = await db().doc(`hide/${uid}`).get();
  const list = [...new Set(((h.exists && h.get('list')) || []).map(normHide).filter(Boolean))].slice(0, 200);
  const want = new Set();
  for (const k of list) {
    try { const u = k.includes('@') ? await getAuth().getUserByEmail(k) : await getAuth().getUserByPhoneNumber(k); if (u && u.uid !== uid) want.add(u.uid); } catch (e) { /* not on the app (yet) */ }
  }
  const resRef = db().doc(`hideRes/${uid}`), res = await resRef.get();
  const prev = new Set((res.exists && res.get('uids')) || []);
  const now = Date.now();
  for (const o of want) for (const [a, b] of [[uid, o], [o, uid]]) {
    const r = db().doc(`blocks/${a}_${b}`), d = await r.get();
    if (!d.exists) await r.set({ from: a, to: b, at: now, hide: true, hideBy: uid });
  }
  for (const o of prev) if (!want.has(o)) for (const id of [`${uid}_${o}`, `${o}_${uid}`]) {
    const r = db().doc(`blocks/${id}`), d = await r.get();
    if (d.exists && d.get('hide') && d.get('hideBy') === uid) await r.delete();
  }
  if (!list.length && !want.size) { try { await resRef.delete(); } catch (e) {} return; }
  await resRef.set({ uids: [...want], at: now });
}
exports.hideList = onDocumentWritten({ document: 'hide/{uid}', region: REGION }, async (event) => {
  try { await applyHide(event.params.uid); } catch (e) { logger.warn('hideList', e.message || e); }
});

// Coming back within 180 days of deleting an account: the same email AND the same phone number must be used,
// together; the name and gender stay as before, and the age group can be changed only if a change was left.
// Accounts removed after safety reports can't rejoin until their sealed record expires.
// The admin can let someone start fresh (e.g. lost SIM) by adding their email/phone to adminData/rejoin.
async function idStatus(uid) {
  const u = await getAuth().getUser(uid), em = String(u.email || '').toLowerCase(), ph = u.phoneNumber || '', now = Date.now();
  try { const rj = await db().doc('adminData/rejoin').get(); const L = ((rj.exists && rj.get('list')) || []).map((x) => String(x).toLowerCase()); if ((em && L.includes(em)) || (ph && L.includes(ph.toLowerCase()))) return { st: 'new' }; } catch (e) {}
  const live = (q) => q.docs.filter((d) => (d.get('purgeAt') || 0) > now && d.id !== uid);
  const byE = em ? live(await db().collection('sealed').where('email', '==', em).get()) : [];
  const byP = ph ? live(await db().collection('sealed').where('phone', '==', ph).get()) : [];
  if (!byE.length && !byP.length) return { st: 'new' };
  const rec = byE.find((d) => byP.some((x) => x.id === d.id));
  if (!rec) return { st: 'mismatch' };
  const P = rec.get('profile') || {}, until = rec.get('purgeAt') || 0;
  if (rec.get('removed') || P.hidden) return { st: 'blocked', until };
  return { st: 'back', n: P.n || '', g: P.g || '', a: P.a || '', ageEdits: P.ageEdits == null ? 1 : +P.ageEdits, until };
}
exports.idCheck = onDocumentWritten({ document: 'idReq/{uid}', region: REGION }, async (event) => {
  if (!event.data.after.exists) return;
  const uid = event.params.uid;
  let r = { st: 'new' };
  try { r = await idStatus(uid); } catch (e) { logger.warn('idCheck', e.message || e); }
  await db().doc(`idRes/${uid}`).set({ ...r, at: Date.now() });
  if (r.st === 'new') { try { await db().doc(`idLock/${uid}`).delete(); } catch (e) {} } else await db().doc(`idLock/${uid}`).set({ ...r, at: Date.now() });
});
// The server also enforces it whenever a profile is saved (even if the app's check was skipped)
exports.idGate = onDocumentWritten({ document: 'profiles/{uid}', region: REGION }, async (event) => {
  if (!event.data.after.exists) return;
  const uid = event.params.uid, P = event.data.after.data() || {};
  let L = await db().doc(`idLock/${uid}`).get();
  if (!L.exists && !event.data.before.exists) { try { const r = await idStatus(uid); if (r.st !== 'new') { await db().doc(`idLock/${uid}`).set({ ...r, at: Date.now() }); L = await db().doc(`idLock/${uid}`).get(); } } catch (e) {} }
  if (!L.exists) return;
  const r = L.data();
  if (r.st === 'mismatch' || r.st === 'blocked') { if (!P.hidden) await event.data.after.ref.set({ hidden: true, idBlock: r.st }, { merge: true }); return; }
  if (r.st === 'back') {
    const fix = {};
    if (r.n && P.n !== r.n) fix.n = r.n;
    if (r.g && P.g !== r.g) fix.g = r.g;
    if (Object.keys(fix).length) await event.data.after.ref.set(fix, { merge: true });
  }
});

// "Delete my data": the app writes delReq/{uid}; the server does the rest.
exports.deleteAccount = onDocumentCreated({ document: 'delReq/{uid}', region: REGION, timeoutSeconds: 300 }, async (event) => {
  const uid = event.params.uid;
  const now = Date.now();
  const who = (await authInfo(uid)) || { uid };
  const prof = await db().doc(`profiles/${uid}`).get();
  const P = prof.exists ? prof.data() : {};
  const reportsAbout = (await db().collection('reports').where('about', '==', uid).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  const reportsBy = (await db().collection('reports').where('by', '==', uid).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  const ms = await db().collection('matches').where('u', 'array-contains', uid).get();
  // chats with an open report are kept in the sealed record; other chats are deleted
  const reported = new Set([...reportsAbout, ...reportsBy].map((r) => r.mid).filter(Boolean));
  const chats = [];
  for (const m of ms.docs) if (reported.has(m.id)) chats.push({ mid: m.id, u: m.get('u'), n: (await saveChat(`sealed/${uid}/chats`, m.id, await allMsgs(m.id), { mid: m.id, u: m.get('u') })) });
  let ageEdits = null;
  try { const st = await db().doc(`users/${uid}`).get(); const j = st.exists ? JSON.parse(st.get('s') || '{}') : {}; const pr = (j && j.prof) || {}; if (pr.ageEdits != null) ageEdits = +pr.ageEdits || 0; } catch (e) {}
  await db().doc(`sealed/${uid}`).set({
    ...who, email: String(who.email || '').toLowerCase(),
    profile: { n: P.n || '', g: P.g || '', a: P.a || '', hidden: !!P.hidden, ageEdits }, removed: !!P.hidden, deletedAt: now, purgeAt: now + KEEP_DAYS * DAY,
    reportsAbout, reportsBy, chats,
  });
  // remove the person everywhere
  for (const m of ms.docs) { try { await delColl(`matches/${m.id}/msgs`); await m.ref.delete(); } catch (e) { logger.warn('del match', e); } }
  for (const [col, f] of [['likes', 'from'], ['likes', 'to'], ['blocks', 'from'], ['blocks', 'to'], ['shots', 'by'], ['codes', 'uid']]) { try { await delWhere(col, f, uid); } catch (e) {} }
  for (const p of [`idReq/${uid}`, `idRes/${uid}`, `idLock/${uid}`, `hide/${uid}`, `hideRes/${uid}`, `profiles/${uid}`, `tokens/${uid}`, `quota/${uid}`, `refs/${uid}`, `turn/${uid}`, `turnReq/${uid}`, `faces/${uid}`, `selfieReq/${uid}`]) { try { await db().doc(p).delete(); } catch (e) {} }
  try { await delWhere('photoReview', 'uid', uid); } catch (e) {}
  try { await db().recursiveDelete(db().doc(`users/${uid}`)); } catch (e) {}
  try { await getStorage().bucket().deleteFiles({ prefix: `photos/${uid}/` }); } catch (e) {}
  for (const pre of ['selfies', 'review']) { try { await getStorage().bucket().deleteFiles({ prefix: `${pre}/${uid}/` }); } catch (e) {} }
  try { await getAuth().deleteUser(uid); } catch (e) { logger.warn('auth delete', e.code || e); }
  try { await event.data.ref.delete(); } catch (e) {}
});

// After 180 days: remove sealed records and old reports.
exports.purgeOld = onSchedule({ schedule: 'every day 03:17', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const now = Date.now();
  // Game Zone players who haven't played for 12 months: name and points removed
  try { const old = await db().collection('gzp').where('seen', '<', now - 365 * 864e5).limit(400).get(); for (const d of old.docs) await d.ref.delete(); } catch (e) { logger.warn('gz purge', e.message || e); }
  const s = await db().collection('sealed').where('purgeAt', '<', now).get();
  for (const d of s.docs) await db().recursiveDelete(d.ref);
  const r = await db().collection('reports').where('at', '<', now - KEEP_DAYS * DAY).get();
  for (const d of r.docs) await db().recursiveDelete(d.ref);
  try { const rr = await db().collection('ridersRes').where('at', '<', now - DAY).get(); for (const d of rr.docs) { const ps = await d.ref.collection('parts').get(); for (const x of ps.docs) await x.ref.delete(); await d.ref.delete(); } } catch (e) { logger.warn('ridersRes cleanup', e.message); }
  const l = await db().collection('lookupRes').where('at', '<', now - 7 * DAY).get();
  for (const d of l.docs) await db().recursiveDelete(d.ref);
  // safety copy: delete each message 180 days after it was sent
  const cut = now - KEEP_DAYS * DAY;
  const vs = await db().collection('vault').where('first', '<', cut).get();
  for (const v of vs.docs) {
    const old = await db().collection(`vault/${v.id}/msgs`).where('at', '<', cut).get();
    for (const d of old.docs) await d.ref.delete();
    const rest = await db().collection(`vault/${v.id}/msgs`).orderBy('at', 'asc').limit(1).get();
    if (rest.empty) await v.ref.delete(); else await v.ref.set({ first: rest.docs[0].get('at') || now }, { merge: true });
  }
});

// Admin riders list: the admin page writes ridersReq/{id}; every account (sign-in details + Life on a Metro
// profile) is written to ridersRes/{id}/parts/{n} in chunks. The admin page deletes the result after reading it.
exports.ridersList = onDocumentCreated({ document: 'ridersReq/{id}', region: REGION, timeoutSeconds: 300, memory: '512MiB' }, async (event) => {
  const id = event.params.id, base = db().doc(`ridersRes/${id}`);
  try {
    const users = []; let tok;
    do { const r = await getAuth().listUsers(1000, tok); users.push(...r.users); tok = r.pageToken; } while (tok);
    const profs = new Map(); (await db().collection('profiles').get()).docs.forEach((d) => profs.set(d.id, d.data()));
    const apps = new Map(); (await db().collection('tokens').get()).docs.forEach((d) => { const a = d.get('app'); if (a) apps.set(d.id, a); });
    const faces = new Map(); (await db().collection('faces').get()).docs.forEach((d) => faces.set(d.id, d.get('st') || ''));
    const ids = new Set([...users.map((u) => u.uid), ...profs.keys()]);
    const byUid = new Map(users.map((u) => [u.uid, u]));
    const ans = (v) => { const o = {}; for (const [k, x] of Object.entries(v || {})) { if (k === 'st') continue; o[k] = Array.isArray(x) ? x.join(', ') : (x && typeof x === 'object' ? JSON.stringify(x) : String(x ?? '')); } return o; };
    const rows = [...ids].map((uid) => {
      const u = byUid.get(uid), p = profs.get(uid);
      return {
        uid, name: (p && p.n) || (u && u.displayName) || '', email: (u && u.email) || '', phone: (u && u.phoneNumber) || '',
        via: u ? (u.providerData || []).map((x) => x.providerId.replace('.com', '')).join(', ') : '',
        joined: u ? u.metadata.creationTime || '' : '', lastIn: u ? u.metadata.lastSignInTime || '' : '', lastAct: u ? (u.metadata.lastRefreshTime || u.metadata.lastSignInTime || '') : '', disabled: !!(u && u.disabled), noAccount: !u,
        lm: !!p, g: (p && p.g) || '', a: (p && p.a) || '', see: (p && p.see) || '', photos: p ? (p.photos || []).filter(Boolean).length : 0,
        selfie: !!(p && p.sv === true) || faces.get(uid) === 'ok', selfieSt: faces.get(uid) || '', plat: (apps.get(uid) || {}).plat || '', build: (apps.get(uid) || {}).build || '', hidden: !!(p && p.hidden), del: !!(p && p.del), paused: !!(p && p.paused),
        upd: (p && p.at) || 0, ans: p ? ans(p.v) : {},
      };
    }).sort((x, y) => String(y.joined).localeCompare(String(x.joined)) || (y.upd - x.upd));
    const PART = 300, parts = Math.ceil(rows.length / PART);
    for (let i = 0; i < parts; i++) await base.collection('parts').doc(String(i)).set(JSON.parse(JSON.stringify({ rows: rows.slice(i * PART, (i + 1) * PART) })));
    await base.set({ at: Date.now(), count: rows.length, parts });
  } catch (e) { await base.set({ at: Date.now(), error: String(e && e.message || e).slice(0, 200) }); }
});

// Admin rider lookup: the admin page writes lookupReq/{id} {q}; the answer appears in lookupRes/{id}.
exports.riderLookup = onDocumentCreated({ document: 'lookupReq/{id}', region: REGION, timeoutSeconds: 120 }, async (event) => {
  const q = String((event.data && event.data.get('q')) || '').trim();
  const out = { q, at: Date.now(), found: false };
  try {
    let uid = '';
    if (q.includes('@')) { try { uid = (await getAuth().getUserByEmail(q.toLowerCase())).uid; } catch (e) {} }
    else if (/^\+?[\d\s-]{8,}$/.test(q)) { const ph = q.replace(/[\s-]/g, ''); const e164 = ph.startsWith('+') ? ph : (ph.length === 10 ? '+91' + ph : '+' + ph); try { uid = (await getAuth().getUserByPhoneNumber(e164)).uid; } catch (e) {} }
    else uid = q;
    let sealed = null;
    if (!uid || !(await authInfo(uid))) {
      // maybe a deleted account: search sealed records
      const field = q.includes('@') ? 'email' : (/^\+?[\d\s-]{8,}$/.test(q) ? 'phone' : null);
      if (field) { const v = field === 'phone' ? (q.replace(/[\s-]/g, '').startsWith('+') ? q.replace(/[\s-]/g, '') : '+91' + q.replace(/[\s-]/g, '').slice(-10)) : q.toLowerCase();
        const s = await db().collection('sealed').where(field, '==', v).limit(1).get(); if (!s.empty) { sealed = s.docs[0].data(); uid = s.docs[0].id; } }
      else if (uid) { const s = await db().doc(`sealed/${uid}`).get(); if (s.exists) sealed = s.data(); }
    }
    if (!uid) { await db().doc(`lookupRes/${event.params.id}`).set(out); return; }
    out.uid = uid; out.found = true;
    out.account = (await authInfo(uid)) || null;
    out.sealed = sealed;
    const p = await db().doc(`profiles/${uid}`).get();
    out.profile = p.exists ? { n: p.get('n') || '', g: p.get('g') || '', a: p.get('a') || '', hidden: !!p.get('hidden'), del: !!p.get('del'), at: p.get('at') || 0, st: (p.get('v') || {}).st || '' } : null;
    out.reportsAbout = (await db().collection('reports').where('about', '==', uid).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
    out.reportsBy = (await db().collection('reports').where('by', '==', uid).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
    const ms = await db().collection('matches').where('u', 'array-contains', uid).get();
    const vs = await db().collection('vault').where('u', 'array-contains', uid).get();
    const seen = new Map();
    for (const m of ms.docs) seen.set(m.id, { u: m.get('u') || [], closed: !!m.get('closed'), live: true, names: {} });
    for (const v of vs.docs) { const c = seen.get(v.id); const names = v.get('names') || {}; if (c) c.names = names; else seen.set(v.id, { u: v.get('u') || [], closed: true, live: false, names }); }
    out.chats = [];
    for (const [mid, c] of seen) {
      const other = c.u.find((x) => x !== uid) || '';
      const all = await allMsgs(mid);
      let withName = await nameOf(other); if (withName === 'Someone' && c.names[other]) withName = c.names[other];
      const gone = all.filter((x) => x.gone).length;
      await saveChat(`lookupRes/${event.params.id}/chats`, mid, all, { mid, with: other, withName, closed: c.closed });
      out.chats.push({ mid, with: other, withName, closed: c.closed, removed: !c.live, count: all.length, gone });
    }
  } catch (e) { out.error = String(e && e.message || e).slice(0, 200); }
  await db().doc(`lookupRes/${event.params.id}`).set(JSON.parse(JSON.stringify(out)));
});

// ====================================================================================
// Live traffic for the Traffic page. The SERVER asks HERE and Google on a timer and saves one copy in
// site/traffic; riders only read that copy, so usage is the same for 10 or 10,000 riders.
//   HERE live incidents: every 15 min from 6 am to midnight, hourly from midnight to 6 am (key: HERE_KEY)
//   Google road board (20 home <-> tech-park stretches): every 30 min, 6 am to midnight (key: PLACES_KEY,
//   with "Routes API" enabled). Home -> office before 2 pm, office -> home after.
// Hard daily caps stop any surprise bill: HERE 120 calls/day, Google 900 calls/day. (keys added 16 Dec 2026)
// ====================================================================================
const HERE_CAP = 120, ROUTES_CAP = 140; // Google: 20 roads x 7 peak-hour runs = 140 a day (under 4,500 a month)
const BLR_BBOX = '77.45,12.82,77.80,13.15'; // west,south,east,north
const ROADS = [
  // [home area, [lat,lon], office area, [lat,lon], road]
  ['Silk Board', [12.91743, 77.62281], 'Marathahalli', [12.95652, 77.70111], 'Outer Ring Road'],
  ['Domlur', [12.96117, 77.63738], 'Marathahalli', [12.95652, 77.70111], 'Old Airport Road'],
  ['Indiranagar', [12.9719, 77.6412], 'Marathahalli', [12.95652, 77.70111], 'Old Airport Road'],
  ['Sarjapur Road', [12.911, 77.685], 'Marathahalli', [12.95652, 77.70111], 'Outer Ring Road'],
  ['Koramangala', [12.92496, 77.63453], 'Bellandur', [12.92316, 77.67035], 'Outer Ring Road'],
  ['HSR Layout', [12.90358, 77.64962], 'Bellandur', [12.92316, 77.67035], 'Outer Ring Road'],
  ['Marathahalli', [12.95652, 77.70111], 'ITPL', [12.986, 77.737], 'Whitefield Main Road'],
  ['KR Puram', [13.00012, 77.67688], 'ITPL', [12.986, 77.737], 'Old Madras Road'],
  ['Indiranagar', [12.9719, 77.6412], 'ITPL', [12.986, 77.737], 'Old Airport Road'],
  ['Silk Board', [12.91743, 77.62281], 'Electronic City', [12.84712, 77.67102], 'Hosur Road'],
  ['BTM Layout', [12.91674, 77.60977], 'Electronic City', [12.84712, 77.67102], 'Hosur Road'],
  ['JP Nagar', [12.91055, 77.58323], 'Electronic City', [12.84712, 77.67102], 'Hosur Road'],
  ['Hebbal', [13.04157, 77.59075], 'Manyata Tech Park', [13.045, 77.62], 'Outer Ring Road'],
  ['Malleshwaram', [13.00872, 77.56909], 'Manyata Tech Park', [13.045, 77.62], 'Bellary Road'],
  ['Kalyan Nagar', [13.028, 77.64], 'Manyata Tech Park', [13.045, 77.62], 'Outer Ring Road'],
  ['Yelahanka', [13.10337, 77.57687], 'Manyata Tech Park', [13.045, 77.62], 'Bellary Road'],
  ['Yeshwanthpur', [13.023, 77.55], 'Peenya', [13.01096, 77.50687], 'Tumakuru Road'],
  ['Rajajinagar', [12.98431, 77.55722], 'MG Road', [12.97551, 77.60658], 'West of Chord Road'],
  ['Hebbal', [13.04157, 77.59075], 'MG Road', [12.97551, 77.60658], 'Bellary Road'],
  ['Kengeri', [12.92355, 77.47292], 'MG Road', [12.97551, 77.60658], 'Mysuru Road'],
];
const istNow = () => new Date(Date.now() + 5.5 * 3600e3); // use getUTC* on this for India time

// Every paid map service has a FREE MONTHLY allowance (HERE: 5,000 per service; Google Routes Pro: 5,000).
// So besides the daily cap, each kind of call also stops at 4,500 a month, leaving a safety margin.
const MONTH_CAP = 4500;
// December 2026: the Google road board already used its free 5,000 before this limit existed, and HERE's
// traffic-aware routing had used 3,764. Count those as used so nothing more is spent this month.
const MONTH_SEED = { '2026-12': { routes: MONTH_CAP } };
async function takeQuota(kind, n, cap) {
  const iso = istNow().toISOString(), day = iso.slice(0, 10), mon = iso.slice(0, 7);
  const ref = db().doc(`usage/traffic-${day}`), mref = db().doc(`usage/traffic-month-${mon}`);
  return db().runTransaction(async (tx) => {
    const s = await tx.get(ref), m = await tx.get(mref);
    const used = (s.exists && s.get(kind)) || 0, mon0 = (m.exists && m.get(kind)) || 0;
    const monUsed = mon0 + (((MONTH_SEED[mon] || {})[kind]) || 0);
    if (used + n > cap || monUsed + n > MONTH_CAP) return false;
    tx.set(ref, { [kind]: used + n, day }, { merge: true });
    tx.set(mref, { [kind]: mon0 + n, mon }, { merge: true });
    return true;
  });
}

const HERE_CAT = (d) => {
  const ty = String(d.type || '').toLowerCase(), txt = ((d.description && d.description.value) || '') + ' ' + ((d.summary && d.summary.value) || '');
  if (d.roadClosed || ty.includes('closure')) return 'closure';
  if (ty.includes('accident')) return 'accident';
  if (ty.includes('congestion')) return 'jam';
  if (/metro/i.test(txt)) return 'metro';
  if (ty.includes('construction') || ty.includes('lane')) return 'works';
  if (ty.includes('plannedevent') || ty.includes('planned_event') || ty.includes('event')) return 'event';
  if (ty.includes('weather') || /flood|waterlog/i.test(txt)) return 'water';
  if (ty.includes('disabled') || ty.includes('hazard')) return 'hazard';
  return 'advisory';
};

async function fetchHere() {
  const key = process.env.HERE_KEY;
  if (!key) return null;
  if (!(await takeQuota('here', 1, HERE_CAP))) return null;
  const url = `https://data.traffic.hereapi.com/v7/incidents?in=bbox:${BLR_BBOX}&locationReferencing=shape&lang=en-US&apiKey=${encodeURIComponent(key)}`;
  const r = await fetch(url);
  if (!r.ok) { logger.warn('here', r.status, (await r.text()).slice(0, 300)); return null; }
  const j = await r.json();
  const out = [];
  for (const x of j.results || []) {
    const d = x.incidentDetails || {}, loc = x.location || {};
    const pts = ((loc.shape && loc.shape.links) || []).flatMap((l) => l.points || []);
    const mid = pts.length ? pts[Math.floor(pts.length / 2)] : null;
    if (!mid) continue;
    const crit = String(d.criticality || '').toLowerCase();
    if (crit === 'lowimpact' && !d.roadClosed) continue; // skip very small items
    const sh = pts.map((q) => [Math.round(q.lat * 1e5) / 1e5, Math.round(q.lng * 1e5) / 1e5]);
    out.push({
      _sh: sh, len: Math.round(loc.length || 0),
      id: String(d.id || d.originalId || ''),
      c: HERE_CAT(d),
      en: String((d.description && d.description.value) || (d.summary && d.summary.value) || '').slice(0, 220),
      road: String(loc.description || '').slice(0, 80),
      lat: Math.round(mid.lat * 1e4) / 1e4, lon: Math.round(mid.lng * 1e4) / 1e4,
      crit, closed: !!d.roadClosed,
      start: d.startTime || '', end: d.endTime || '',
    });
  }
  const rank = { critical: 0, major: 1, minor: 2, lowimpact: 3 };
  out.sort((a, b) => (rank[a.crit] ?? 2) - (rank[b.crit] ?? 2));
  const top = out.slice(0, 40);
  try { await addSpotDetails(top, key); } catch (e) { logger.warn('spots', e.message); }
  for (const x of top) delete x._sh;
  return top;
}

// ---- exact spot names + detours for each incident (HERE Geocoding & Routing, same key) ----
// Each incident is looked up ONCE and remembered in site/trafficSpots, so repeat runs cost nothing.
// HERE free allowance is per MONTH (5,000 for traffic-aware routing). departureTime=any makes each
// detour a plain car route (no live traffic), and 150 a day keeps a 31-day month under 5,000.
const GEO_CAP = 150, ROUTE_CAP = 150;
const DETOUR_FOR = new Set(['closure', 'event', 'vip', 'diversion']);
const mToDeg = (m) => m / 111320;
function offsetPt(from, toward, metres) { // a point `metres` beyond `from`, moving away from `toward`
  const [a, b] = from, [c, d] = toward, k = Math.cos(a * Math.PI / 180);
  const dy = a - c, dx = (b - d) * k, len = Math.hypot(dx, dy) || 1e-9;
  return [a + (dy / len) * mToDeg(metres), b + (dx / len) * mToDeg(metres) / k];
}
function avoidBoxes(sh) { // small boxes along the blocked stretch (HERE allows up to 20)
  const step = Math.max(1, Math.ceil(sh.length / 18)), pad = 0.0005, boxes = [];
  for (let i = 0; i < sh.length - 1; i += step) {
    const p = sh[i], q = sh[Math.min(i + step, sh.length - 1)];
    boxes.push(`bbox:${(Math.min(p[1], q[1]) - pad).toFixed(5)},${(Math.min(p[0], q[0]) - pad).toFixed(5)},${(Math.max(p[1], q[1]) + pad).toFixed(5)},${(Math.max(p[0], q[0]) + pad).toFixed(5)}`);
  }
  if (!boxes.length) { const p = sh[0]; boxes.push(`bbox:${(p[1] - pad).toFixed(5)},${(p[0] - pad).toFixed(5)},${(p[1] + pad).toFixed(5)},${(p[0] + pad).toFixed(5)}`); }
  return boxes.slice(0, 20).join('|');
}
async function hereStreet(lat, lon, key) {
  if (!(await takeQuota('geo', 1, GEO_CAP))) return null;
  const r = await fetch(`https://revgeocode.search.hereapi.com/v1/revgeocode?at=${lat},${lon}&lang=en-US&limit=1&apiKey=${encodeURIComponent(key)}`);
  if (!r.ok) { logger.warn('revgeo', r.status, (await r.text()).slice(0, 200)); return null; }
  const a = (((await r.json()).items || [])[0] || {}).address || {};
  // the locality as people say it: block or sector first, then the area ("4th Block, Bommanahalli")
  const sd = String(a.subdistrict || '').trim(), dd = String(a.district || '').trim();
  const ar = sd && dd ? (sd.toLowerCase().includes(dd.toLowerCase()) ? sd : dd.toLowerCase().includes(sd.toLowerCase()) ? dd : `${sd}, ${dd}`) : (sd || dd);
  return { st: String(a.street || '').slice(0, 60), ar: ar.slice(0, 60) };
}
// The street of an incident: try the middle of the stretch, then its start and end (some points sit on unnamed lanes).
async function findStreet(c, x, sh, key) {
  const pts = [[x.lat, x.lon]];
  if (sh.length >= 2) pts.push(sh[0], sh[sh.length - 1]);
  for (const [la, lo] of pts) {
    try {
      const g = await hereStreet(Math.round(la * 1e5) / 1e5, Math.round(lo * 1e5) / 1e5, key);
      if (!g) break; // daily cap reached or HERE refused: stop here
      if (g.ar && !c.ar) c.ar = g.ar;
      if (g.st) { c.st = g.st; return; }
    } catch (e) { return; }
  }
}
async function hereRoute(o, d, avoid, key) {
  if (!(await takeQuota('route', 1, ROUTE_CAP))) return null;
  let url = `https://router.hereapi.com/v8/routes?transportMode=car&origin=${o[0].toFixed(5)},${o[1].toFixed(5)}&destination=${d[0].toFixed(5)},${d[1].toFixed(5)}&departureTime=any&return=summary,polyline&spans=names,length&apiKey=${encodeURIComponent(key)}`;
  if (avoid) url += `&avoid[areas]=${encodeURIComponent(avoid)}`;
  const r = await fetch(url);
  if (!r.ok) { logger.warn('route', r.status, (await r.text()).slice(0, 200)); return null; }
  const rt = ((await r.json()).routes || [])[0];
  if (!rt) return null;
  let sec = 0, m = 0; const names = new Map();
  for (const s of rt.sections || []) {
    sec += (s.summary && s.summary.duration) || 0; m += (s.summary && s.summary.length) || 0;
    for (const sp of s.spans || []) { const n = ((sp.names || []).find((x) => /^en/i.test(x.language || '')) || (sp.names || [])[0] || {}).value; if (n) names.set(n, (names.get(n) || 0) + (sp.length || 0)); }
  }
  return { min: Math.max(1, Math.round(sec / 60)), km: Math.round(m / 100) / 10, names };
}
async function addSpotDetails(list, key) {
  const ref = db().doc('site/trafficSpots');
  const snap = await ref.get(); const old = (snap.exists && snap.get('m')) || {}; const keep = {};
  for (const x of list) {
    const id = x.id || `${x.lat},${x.lon}`;
    let c = old[id];
    if (!c) {
      c = {};
      const sh = x._sh || [];
      await findStreet(c, x, sh, key);
      if (sh.length >= 2 && (x.closed || DETOUR_FOR.has(x.c)) && (x.len || 0) < 6000) {
        try {
          const o = offsetPt(sh[0], sh[1], 350), d = offsetPt(sh[sh.length - 1], sh[sh.length - 2], 350);
          const usual = await hereRoute(o, d, null, key), alt = await hereRoute(o, d, avoidBoxes(sh), key);
          if (alt) {
            const skip = new Set([c.st, x.road].filter(Boolean).map((n) => n.toLowerCase()));
            const via = [...alt.names.entries()].filter(([n, len]) => len >= 150 && !skip.has(n.toLowerCase())).slice(0, 3).map(([n]) => n);
            // still no street name: the blocked road is the one the usual way uses but the other way avoids
            if (!c.st && usual) {
              const blocked = [...usual.names.entries()].filter(([n]) => !alt.names.has(n)).sort((a, b) => b[1] - a[1])[0];
              if (blocked) c.st = String(blocked[0]).slice(0, 60);
            }
            c.alt = { via: via.join(' → ').slice(0, 120), min: alt.min, km: alt.km, extra: usual ? Math.max(0, alt.min - usual.min) : null };
            c.o = o.map((v) => Math.round(v * 1e5) / 1e5); c.d = d.map((v) => Math.round(v * 1e5) / 1e5);
          }
        } catch (e) { logger.warn('detour', e.message); }
      }
      c.t = Date.now(); c.v = 3;
    } else if (c.v !== 3) {
      // remembered before the fuller area names existed: look the street and area up once more
      c = { ...c, v: 3 };
      try { const g = await hereStreet(Math.round(x.lat * 1e5) / 1e5, Math.round(x.lon * 1e5) / 1e5, key); if (g) { if (g.ar) c.ar = g.ar; if (!c.st && g.st) c.st = g.st; } } catch (e) {}
      if (!c.st) await findStreet(c, x, x._sh || [], key);
    }
    keep[id] = c;
    if (c.st) x.st = c.st; if (c.ar) x.ar = c.ar; if (c.alt && c.alt.via) x.alt = c.alt; if (c.o) { x.o = c.o; x.d = c.d; }
  }
  await ref.set({ m: keep, at: Date.now() });
}

async function fetchRoads(toOffice) {
  const key = process.env.PLACES_KEY;
  if (!key) return null;
  if (!(await takeQuota('routes', ROADS.length, ROUTES_CAP))) return 'cap';
  const one = async ([home, h, office, o, road]) => {
    const [from, fp, to, tp] = toOffice ? [home, h, office, o] : [office, o, home, h];
    try {
      const r = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'routes.duration,routes.staticDuration,routes.distanceMeters,routes.description,routes.routeLabels' },
        body: JSON.stringify({
          origin: { location: { latLng: { latitude: fp[0], longitude: fp[1] } } },
          destination: { location: { latLng: { latitude: tp[0], longitude: tp[1] } } },
          travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE', computeAlternativeRoutes: true,
          languageCode: 'en-IN', regionCode: 'in',
        }),
      });
      if (!r.ok) { logger.warn('routes', r.status, (await r.text()).slice(0, 200)); return null; }
      const all = (await r.json()).routes || [];
      const rt = all.find((x) => (x.routeLabels || []).includes('DEFAULT_ROUTE')) || all[0];
      if (!rt) return null;
      const sec = (v) => Math.round(parseFloat(String(v || '0').replace('s', '')) / 60);
      const out = { from, to, road, now: sec(rt.duration), free: sec(rt.staticDuration), km: Math.round((rt.distanceMeters || 0) / 100) / 10, fp, tp };
      // a different way that is at least 3 minutes quicker right now
      const best = all.filter((x) => x !== rt).map((x) => ({ via: String(x.description || '').slice(0, 80), now: sec(x.duration), km: Math.round((x.distanceMeters || 0) / 100) / 10 })).sort((a, b) => a.now - b.now)[0];
      if (best && best.now <= out.now - 3) out.alt = best;
      return out;
    } catch (e) { logger.warn('routes', e.message); return null; }
  };
  const res = await Promise.all(ROADS.map(one));
  return res.filter(Boolean);
}

exports.liveTraffic = onSchedule({ schedule: 'every 15 minutes', timeZone: 'Asia/Kolkata', region: REGION, timeoutSeconds: 120 }, async () => {
  const t = istNow(), hr = t.getUTCHours(), min = t.getUTCMinutes();
  const night = hr < 6;
  if (night && min >= 15) return; // midnight to 6 am: once an hour
  const ref = db().doc('site/traffic');
  const upd = { at: Date.now() };
  try { const inc = await fetchHere(); if (inc) { upd.inc = inc; upd.incAt = Date.now(); } } catch (e) { logger.warn('here', e.message); }
  // road board: once an hour at peak times only (8, 9, 10 am to office; 5, 6, 7, 8 pm home), to stay free
  const boardRun = min < 15 && [8, 9, 10, 17, 18, 19, 20].includes(hr);
  if (boardRun) {
    try { const roads = await fetchRoads(hr < 14); if (roads === 'cap') { upd.roads = []; } else if (roads && roads.length) { upd.roads = roads; upd.roadsAt = Date.now(); upd.dir = hr < 14 ? 'in' : 'out'; } } catch (e) { logger.warn('roads', e.message); }
  }
  await ref.set(upd, { merge: true });
});


/* ---------- Selfie check + photo matching ----------
   A rider takes a live selfie (with a random hand action). The server finds the face and stores a
   "face key" (128 numbers). The admin approves the selfie. After that, every profile photo is compared
   with the face key here on the server, and only matching photos are shown to other riders (profiles.phOk).
   Rule (Option A): photo 1 must clearly be the rider (largest face matches); photos 2 and 3 must
   include the rider somewhere (group photos are fine). Photos the admin approves by hand always count. */
const FACE_OK = 0.6;     // same person (the face library's standard threshold; strangers score higher)
const FACE_MAYBE = 0.7;  // not sure
const BUCKET = 'blr-metro.firebasestorage.app';
let FACE = null;
async function faceEngine() {
  if (FACE) return FACE;
  const tf = require('@tensorflow/tfjs');
  require('@tensorflow/tfjs-backend-wasm');
  const faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
  await tf.setBackend('wasm'); await tf.ready();
  const M = require('path').join(__dirname, 'models');
  await faceapi.nets.ssdMobilenetv1.loadFromDisk(M);
  await faceapi.nets.faceLandmark68Net.loadFromDisk(M);
  await faceapi.nets.faceRecognitionNet.loadFromDisk(M);
  FACE = { tf, faceapi };
  return FACE;
}
async function facesIn(buf) {
  const { tf, faceapi } = await faceEngine();
  const jpeg = require('jpeg-js');
  const r = jpeg.decode(buf, { useTArray: true, formatAsRGBA: false, maxMemoryUsageInMB: 512 });
  const t = tf.tensor3d(r.data, [r.height, r.width, 3], 'int32');
  try {
    const d = await faceapi.detectAllFaces(t, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5 })).withFaceLandmarks().withFaceDescriptors();
    return d.map((x) => ({ d: Array.from(x.descriptor), w: x.detection.box.width }));
  } finally { t.dispose(); }
}
const fdist = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) { const k = a[i] - b[i]; s += k * k; } return Math.sqrt(s); };
const urlKey = (u) => { let h = 5381; for (let i = 0; i < u.length; i++) h = (((h << 5) + h) + u.charCodeAt(i)) >>> 0; return 'k' + h.toString(36); };
async function fromStorage(url) {
  const m = String(url || '').match(/^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?]+)/);
  if (!m || m[1] !== BUCKET) return null;
  const [b] = await getStorage().bucket(BUCKET).file(decodeURIComponent(m[2])).download();
  return b;
}
// distances for one photo: m0 = the biggest face, ma = the closest face; n = faces found
async function photoScore(url, key) {
  const b = await fromStorage(url);
  if (!b) return { n: 0, m0: 9, ma: 9 };
  const f = await facesIn(b);
  if (!f.length) return { n: 0, m0: 9, ma: 9 };
  const big = f.slice().sort((x, y) => y.w - x.w)[0];
  return { n: f.length, m0: +fdist(big.d, key).toFixed(3), ma: +Math.min(...f.map((x) => fdist(x.d, key))).toFixed(3) };
}
const photoOk = (i, sc) => (i === 0 ? sc.m0 : sc.ma) < FACE_OK;

// Decide which of a rider's photos others may see. Caches scores in faces/{uid}.ph so each photo is checked once.
async function faceGate(uid) {
  // selfie is an optional badge now: set or clear the badge, show every photo, keep no face data
  {
    const fref = db().doc(`faces/${uid}`), pref = db().doc(`profiles/${uid}`);
    const [fs_, ps] = await Promise.all([fref.get(), pref.get()]);
    if (!fs_.exists || !ps.exists) return;
    const F = fs_.data(), P = ps.data(), ok = F.st === 'ok';
    if (F.url && F.st !== 'pending') { try { await getStorage().bucket().deleteFiles({ prefix: `selfies/${uid}/` }); } catch (e) {} }
    if (F.d || F.ph || F.nm || (F.url && F.st !== 'pending')) await fref.set({ d: FieldValue.delete(), ph: FieldValue.delete(), nm: FieldValue.delete(), ...(F.url && F.st !== 'pending' ? { url: null, photoGone: Date.now() } : {}) }, { merge: true });
    if (P.sv !== ok || P.phOk !== undefined) await pref.set({ sv: ok, phOk: FieldValue.delete() }, { merge: true });
    return;
  }
  const fref = db().doc(`faces/${uid}`), pref = db().doc(`profiles/${uid}`);
  const [fs_, ps] = await Promise.all([fref.get(), pref.get()]);
  if (!fs_.exists || !ps.exists) return;
  const F = fs_.data(), P = ps.data();
  if (F.st !== 'ok' || !Array.isArray(F.d)) {
    if (P.sv || P.phOk) await pref.set({ sv: false, phOk: [] }, { merge: true });
    return;
  }
  // tidy-up for selfies approved before photos were auto-deleted
  if (F.url) { try { await getStorage().bucket().deleteFiles({ prefix: `selfies/${uid}/` }); await fref.set({ url: null, photoGone: Date.now() }, { merge: true }); } catch (e) {} }
  const photos = Array.isArray(P.photos) ? P.photos : [];
  const ph = { ...(F.ph || {}) }, rev = F.rev || {};
  let changed = false;
  for (const u of photos) {
    const k = urlKey(u);
    if (ph[k] || rev[k] === 'ok') continue;
    try { ph[k] = await photoScore(u, F.d); changed = true; } catch (e) { logger.warn('face score', e.message || e); }
  }
  // admin decisions win: rev 'ok' = always show, rev 'no' = always hide
  const ok = photos.filter((u, i) => rev[urlKey(u)] !== 'no' && (rev[urlKey(u)] === 'ok' || (ph[urlKey(u)] && photoOk(i, ph[urlKey(u)]))));
  // tell the rider once about each photo that is hidden because it doesn't match (not ones the admin hid)
  const nm = { ...(F.nm || {}) };
  const fresh = photos.filter((u) => !ok.includes(u) && rev[urlKey(u)] !== 'no' && ph[urlKey(u)] && !nm[urlKey(u)]);
  for (const u of fresh) nm[urlKey(u)] = Date.now();
  if (changed || fresh.length) await fref.set({ ph, nm }, { merge: true });
  if (fresh.length) {
    try {
      await pushTo(uid, { en: 'Photo doesn’t match your selfie', kn: 'ಫೋಟೋ ನಿಮ್ಮ ಸೆಲ್ಫಿಗೆ ಹೊಂದುತ್ತಿಲ್ಲ' },
        { en: `${fresh.length === 1 ? 'One of your photos is' : fresh.length + ' of your photos are'} hidden from other riders. Open Life on a Metro → Me to send it for review or replace it.`,
          kn: 'ನಿಮ್ಮ ಫೋಟೋ ಇತರರಿಗೆ ಮರೆಮಾಡಲಾಗಿದೆ. ಪರಿಶೀಲನೆಗೆ ಕಳುಹಿಸಲು ಅಥವಾ ಬದಲಿಸಲು Life on a Metro → Me ತೆರೆಯಿರಿ.' });
    } catch (e) {}
  }
  const same = P.sv === true && Array.isArray(P.phOk) && P.phOk.length === ok.length && P.phOk.every((u, i) => u === ok[i]);
  if (!same) await pref.set({ sv: true, phOk: ok }, { merge: true });
}

// 1) A rider sends a selfie: find exactly one face and store its key for the admin to approve.
exports.selfieCheck = onDocumentWritten({ document: 'selfieReq/{uid}', region: REGION, memory: '1GiB', timeoutSeconds: 120 }, async (event) => {
  const uid = event.params.uid;
  const after = event.data.after.exists ? event.data.after.data() : null;
  if (!after || !after.url) return;
  const fref = db().doc(`faces/${uid}`);
  const cur = await fref.get();
  if (cur.exists && (cur.get('at') || 0) >= (after.at || 0)) return; // already handled
  let f = [];
  try { const b = await fromStorage(after.url); f = b ? await facesIn(b) : []; } catch (e) { logger.warn('selfie', e.message || e); }
  const prev = cur.exists ? cur.data() : {};
  if (f.length !== 1) {
    await fref.set({ st: 'no', why: f.length ? 'many' : 'noface', at: after.at || Date.now(), url: after.url, act: after.act ?? null, ph: {}, rev: prev.rev || {} }, { merge: false });
    return;
  }
  // a new selfie replaces the old key; keep earlier approval only if this is the same face
  // the selfie check is optional and only gives a badge: no face key is kept, photos are not matched
  const same = false;
  await fref.set({ st: 'pending', at: after.at || Date.now(), url: after.url, act: after.act ?? null, why: null }, { merge: false });
  if (false) try {
    const ps = await db().doc(`profiles/${uid}`).get();
    const photos = (ps.exists && ps.get('photos')) || [];
    const ph = {};
    for (const u of photos) { try { ph[urlKey(u)] = await photoScore(u, f[0].d); } catch (e) {} }
    await fref.set({ ph }, { merge: true });
  } catch (e) {}
  if (same) {
    await faceGate(uid);
    try { await getStorage().bucket().deleteFiles({ prefix: `selfies/${uid}/` }); await fref.set({ url: null, photoGone: Date.now() }, { merge: true }); } catch (e) {}
  }
});

// 2) Admin approves / rejects, or approves a photo by hand: recheck what others may see.
exports.faceChanged = onDocumentUpdated({ document: 'faces/{uid}', region: REGION, memory: '1GiB', timeoutSeconds: 120 }, async (event) => {
  const b = event.data.before.data() || {}, a = event.data.after.data() || {};
  if (b.st === a.st && JSON.stringify(b.rev || {}) === JSON.stringify(a.rev || {}) && b.chk === a.chk) return;
  // keep as little as possible: once the admin has decided, the selfie photo itself is deleted (the face key stays)
  if (b.st === 'pending' && (a.st === 'ok' || a.st === 'no')) {
    try { await getStorage().bucket().deleteFiles({ prefix: `selfies/${event.params.uid}/` }); } catch (e) {}
    try { await event.data.after.ref.set({ url: null, photoGone: Date.now() }, { merge: true }); } catch (e) {}
  }
  if (a.st === 'ok' && b.st !== 'ok') { try { await pushTo(event.params.uid, { en: 'Selfie verified ✅', kn: 'ಸೆಲ್ಫಿ ದೃಢೀಕೃತ ✅' }, { en: 'Your profile now shows the ✓ Selfie verified badge.', kn: 'ನಿಮ್ಮ ಪ್ರೊಫೈಲ್‌ನಲ್ಲಿ ಈಗ ✓ ಸೆಲ್ಫಿ ದೃಢೀಕೃತ ಬ್ಯಾಡ್ಜ್ ಕಾಣುತ್ತದೆ.' }); } catch (e) {} }
  if (a.st === 'no' && b.st === 'pending') { try { await pushTo(event.params.uid, { en: 'Selfie not accepted', kn: 'ಸೆಲ್ಫಿ ಸ್ವೀಕರಿಸಲಾಗಿಲ್ಲ' }, { en: 'Please take your selfie again in good light, doing the action shown.', kn: 'ಸೂಚಿಸಿದ ಕ್ರಿಯೆಯನ್ನು ಮಾಡುತ್ತಾ ಒಳ್ಳೆಯ ಬೆಳಕಿನಲ್ಲಿ ಮತ್ತೆ ಸೆಲ್ಫಿ ತೆಗೆಯಿರಿ.' }); } catch (e) {} }
  await faceGate(event.params.uid);
});

// 3) A rider changes their photos: check the new ones against the face key.
exports.photoGate = onDocumentWritten({ document: 'profiles/{uid}', region: REGION }, async (event) => {
  return; // photos are no longer matched with the selfie
  if (!event.data.after.exists) return;
  const b = event.data.before.exists ? event.data.before.get('photos') : null, a = event.data.after.get('photos');
  if (JSON.stringify(b || []) === JSON.stringify(a || [])) return;
  await faceGate(event.params.uid);
});

// 4b) Admin rejects a photo sent for review: delete the photo file.
exports.photoReviewDone = onDocumentUpdated({ document: 'photoReview/{id}', region: REGION }, async (event) => {
  const b = event.data.before.data() || {}, a = event.data.after.data() || {};
  if (b.st === a.st || (a.st !== 'no' && a.st !== 'ok')) return;
  if (a.st === 'ok') {
    try { await pushTo(a.uid, { en: 'Photo approved ✅', kn: 'ಫೋಟೋ ಅನುಮೋದಿಸಲಾಗಿದೆ ✅' }, { en: 'Your photo is now visible to other riders.', kn: 'ನಿಮ್ಮ ಫೋಟೋ ಈಗ ಇತರರಿಗೆ ಕಾಣುತ್ತದೆ.' }); } catch (e) {}
    return;
  }
  try { await pushTo(a.uid, { en: 'Photo not approved', kn: 'ಫೋಟೋ ಅನುಮೋದನೆಯಾಗಿಲ್ಲ' }, { en: 'It doesn’t match your selfie, so it stays hidden. Open Life on a Metro → Me to replace it.', kn: 'ಅದು ನಿಮ್ಮ ಸೆಲ್ಫಿಗೆ ಹೊಂದದ ಕಾರಣ ಮರೆಮಾಡಲಾಗಿದೆ. ಬದಲಿಸಲು Life on a Metro → Me ತೆರೆಯಿರಿ.' }); } catch (e) {}
  // a separate copy sent only for review is deleted; a photo on the profile stays until the rider replaces or removes it
  const m = String(a.url || '').match(/^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?]+)/);
  if (!m || m[1] !== BUCKET) return;
  const path = decodeURIComponent(m[2]);
  if (!path.startsWith(`review/${a.uid}/`)) return;
  try { await getStorage().bucket(BUCKET).file(path).delete(); } catch (e) {}
  await event.data.after.ref.set({ url: null, photoGone: Date.now() }, { merge: true });
});

// 4) A rider sends a photo for manual review: add its scores for the admin.
exports.photoReviewIn = onDocumentCreated({ document: 'photoReview/{id}', region: REGION, memory: '1GiB', timeoutSeconds: 120 }, async (event) => {
  return; // photo matching is switched off
  const r = event.data.data() || {};
  const f = await db().doc(`faces/${r.uid}`).get();
  if (!f.exists || !Array.isArray(f.get('d'))) return;
  try { await event.data.ref.set({ sc: await photoScore(r.url, f.get('d')) }, { merge: true }); } catch (e) {}
});

// 5) Admin taps "Remind riders without a selfie": one phone notification to every rider whose selfie
//    isn't approved yet (riders already waiting for approval are skipped).
exports.selfieNudge = onDocumentCreated({ document: 'nudgeReq/{id}', region: REGION, timeoutSeconds: 300 }, async (event) => {
  const profs = await db().collection('profiles').get();
  let sent = 0, waiting = 0, verified = 0, noPhone = 0, total = 0;
  for (const d of profs.docs) {
    const P = d.data() || {};
    if (P.del || P.hidden) continue;
    total++;
    if (P.sv === true) { verified++; continue; }
    const f = await db().doc(`faces/${d.id}`).get();
    const st = f.exists ? f.get('st') : null;
    if (st === 'ok') { verified++; continue; }
    if (st === 'pending') { waiting++; continue; }
    const t = await db().doc(`tokens/${d.id}`).get();
    if (!t.exists || !(t.get('t') || []).length) { noPhone++; continue; }
    try {
      await pushTo(d.id, { en: 'Get your ✓ Selfie verified badge 🤳', kn: 'ನಿಮ್ಮ ✓ ಸೆಲ್ಫಿ ದೃಢೀಕೃತ ಬ್ಯಾಡ್ಜ್ ಪಡೆಯಿರಿ 🤳' }, { en: 'Verified profiles get more trust on Life on a Metro. Open the app → Me → Take selfie. It takes 30 seconds.', kn: 'Life on a Metro ನಲ್ಲಿ ದೃಢೀಕೃತ ಪ್ರೊಫೈಲ್‌ಗಳಿಗೆ ಹೆಚ್ಚು ನಂಬಿಕೆ. ಆ್ಯಪ್ → Me → ಸೆಲ್ಫಿ ತೆಗೆಯಿರಿ. 30 ಸೆಕೆಂಡ್ ಸಾಕು.' });
      sent++;
    } catch (e) { logger.warn('nudge', d.id, e.message || e); }
  }
  await event.data.ref.set({ done: true, total, sent, waiting, verified, noPhone, at: Date.now() }, { merge: true });
});

// =====================================================================================
// Game Zone: shared weekly leaderboard, game contests and prizes (no sign-in needed to play)
// - Each phone gets a random player id + secret key; the server keeps only a hash of the key.
// - Scores are checked against what each game can really give; impossible scores are refused.
// - Only a player's BEST round counts (weekly board: best round of each game; contest: best round of the contest game).
//   Replaying the easy part adds nothing. Namma Wordle is one word a day, so each day's word counts once.
// - Game contests are set up by the admin in site/gzcontests: game, start, end, 1-3 prizes.
// - Winners are picked by the hourly job; they claim by signing in with Google; the admin sends the prize.
// - Free-tier safe: no new scheduled job, board cached for 60 s, max 2 instances, daily request cap per instance.
// =====================================================================================
const crypto = require('crypto');
// Guess the Station (next) has no time limit: its score is checked against the number of questions answered (q)
// Metro Mind (mind): the server rebuilds every Time Attack puzzle from its number and re-checks the tracks, so the score can't be made up
// City Dash (dash): the server replays the whole run from its start number and the player's swipes
// Jungle Serpent (snake): the server replays the whole run from its start number and the player's steering
const GZ_GAMES = { next: { max: 1e6, min: 1500 }, mind: { max: 30000, min: 5e3 }, dash: { max: 200000, min: 3e3 }, snake: { max: 2000000, min: 3e3 }, stop: { max: 4000, min: 3e3 }, kan: { max: 400, min: 10e3 } };
/* Jungle Serpent engine: same code as in the app */
/* Jungle Serpent engine: an exact step-by-step run (30 steps a second) shared by the app and the server.
   The server replays a run from its start number and the player's steering, and must get the same score. */
var JSX=(function(){
var rng=function(a){a=a>>>0;return function(){a=(a+0x6D2B79F5)>>>0;var t=a;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return((t^(t>>>14))>>>0)/4294967296}};
var hash=function(a,b,c,d){var h=(a|0)^Math.imul(b|0,0x27d4eb2d)^Math.imul(c|0,0x165667b1)^Math.imul(d|0,0x9e3779b1);h=Math.imul(h^(h>>>15),0x85ebca6b);h=Math.imul(h^(h>>>13),0xc2b2ae35);return(h^(h>>>16))>>>0};
var HZ=30,DT=1/HZ,MAXT=HZ*60*30,HN=1024,VER=1,SP=0.3,CH=24;
/* own sine (plain arithmetic only), so the phone and the server compute exactly the same numbers */
var PI2=6.283185307179586;function fsin(x){x=x-Math.floor(x/PI2)*PI2;if(x>3.141592653589793)x-=PI2;var x2=x*x,t=x,s=x;for(var n=1;n<12;n++){t=-t*x2/((2*n)*(2*n+1));s+=t}return s}
var SIN=[],COS=[];for(var i=0;i<HN;i++){SIN.push(fsin(i*PI2/HN));COS.push(fsin(i*PI2/HN+1.5707963267948966))}
/* levels: area, time of day, weather */
var LV=[{a:'clear',tod:0.30,w:'clear'},{a:'fern',tod:0.45,w:'clear'},{a:'stream',tod:0.58,w:'mist'},{a:'bamboo',tod:0.72,w:'rain'},{a:'rock',tod:0.90,w:'night'},{a:'canopy',tod:0.95,w:'storm'}];
var lvInfo=function(L){return LV[(L-1)%LV.length]};
var need=function(L){return 6+2*L}; /* food needed to finish level L */
var speedOf=function(L){return Math.min(7.5,4+0.4*(L-1))};
/* rivers: long gentle curves, far apart; a log bridge every 45 m along each */
var RIV=46,RIVG=150;
function riverAt(S,x,z){var best=1e9,bu=0;for(var k=-1;k<=1;k++){var base=Math.round(z/RIVG)*RIVG+k*RIVG+S.ro,off=base+3.2*fsin(x/RIV+S.rp)+1.5*fsin(x/17.3);var dv=z-off;if(Math.abs(dv)<Math.abs(best)){best=dv;bu=x}}
 var onBridge=((((bu-S.bo)%45)+45)%45)<2.2;return{d:Math.abs(best),bridge:onBridge}}
/* water: deep in the middle (slow), shallow at the edges (drink) */
function waterKind(S,x,z){var r=riverAt(S,x,z);if(r.d>3.0)return 0;if(r.bridge)return 3;return r.d<1.6?2:1}
function mk(seed,ver,mode){var R=rng(seed);var S={R:R,seed:seed>>>0,v:1,mode:mode==='p'?'p':'q',t:0,x:0,z:0,h:0,th:-1,boost:0,st:100,hu:100,vit:100,L:1,fe:0,food:0,len:14,cur:0,path:[],
 sc:0,tsc:0,dead:false,end:'',chunks:{},objs:{},inv:0,ev:null,evN:HZ*14,hits:0,drink:0,dist:0,ro:0,rp:0,bo:0,eggs:0,bugs:0,fruit:0,lvAt:[0],bonus:0};
 S.ro=Math.floor(R()*80)+60;S.rp=R()*6.28;S.bo=R()*45;S.h=Math.floor(R()*HN);
 for(var i=0;i<S.len;i++)S.path.push([-(S.len-i)*SP*SIN[S.h]*0,-(S.len-i)*SP]);/* start straight behind */
 S.path=[];for(i=S.len;i>0;i--)S.path.push([-i*SP*SIN[S.h],-i*SP*COS[S.h]]);S.path.push([0,0]);
 return S}
/* objects in a 24 m square, made the first time the snake comes near: trees, rocks, logs, thorns, food */
/* jungle areas in rings around the start: the further you explore, the wilder it gets (contents depend only on the place) */
var RING=70;function areaAt(x,z){return Math.floor(Math.sqrt(x*x+z*z)/RING)}
function chunk(S,cx,cz){var key=cx+','+cz;if(S.chunks[key])return S.chunks[key];var R=rng(hash(S.seed,cx,cz,7)),x0=cx*CH,z0=cz*CH,b=areaAt(x0+CH/2,z0+CH/2),L=b+1,a=LV[b%LV.length].a,o=[];
 var free=function(x,z,r){if(x*x+z*z<(14+r)*(14+r))return false;if(waterKind(S,x,z)>0&&riverAt(S,x,z).d<3.6+r)return false;for(var i=0;i<o.length;i++){var q=o[i],dx=q.x-x,dz=q.z-z,rr=q.r+r+0.6;if(dx*dx+dz*dz<rr*rr)return false}return true};
 var put=function(k,n,rmin,rmax,solid){for(var i=0;i<n;i++){for(var tr=0;tr<6;tr++){var x=x0+R()*CH,z=z0+R()*CH,r=rmin+R()*(rmax-rmin);if(free(x,z,r)){o.push({k:k,x:x,z:z,r:r,s:solid?1:0,id:key+':'+o.length,v:Math.floor(R()*1000)});break}}}};
 var nT=a==='canopy'?7:a==='bamboo'?3:a==='clear'?2:4;put(a==='bamboo'?'bamboo':a==='canopy'&&R()<0.4?'banyan':'tree',nT,a==='canopy'?0.7:0.45,a==='canopy'?1.4:0.8,true);
 if(a==='bamboo')put('bamboo',5,0.5,0.9,true);
 put('rock',a==='rock'?6:a==='clear'?1:2,0.6,a==='rock'?1.8:1.2,true);
 put('log',a==='clear'?0:1+Math.floor(R()*2),0.4,0.45,true);
 if(L>=2)put('thorn',Math.min(4,1+Math.floor((L-1)/2)+Math.floor(R()*2)),1.0,1.5,false);
 put('bush',3+Math.floor(R()*4),0.6,1.2,false);
 var fm=Math.max(0.45,1-0.07*(L-1));put('fruit',Math.round((2+R()*2)*fm),0.35,0.35,false);if(R()<0.35*fm)put('egg',1,0.4,0.4,false);if(R()<0.6)put('bug',1+Math.floor(R()*2),0.3,0.3,false);
 for(var i=0;i<o.length;i++)if(o[i].k==='log'){o[i].ang=Math.floor(R()*HN);o[i].len=3+R()*3}
 o.b=b;S.chunks[key]=o;return o}
function near(S,x,z,fn){var cx=Math.floor(x/CH),cz=Math.floor(z/CH);for(var i=-1;i<=1;i++)for(var j=-1;j<=1;j++){var o=chunk(S,cx+i,cz+j);for(var k=0;k<o.length;k++)if(!o[k].gone)fn(o[k])}}
function logDist(q,x,z){var dx=SIN[q.ang]*q.len/2,dz=COS[q.ang]*q.len/2,ax=q.x-dx,az=q.z-dz,bx=q.x+dx,bz=q.z+dz,vx=bx-ax,vz=bz-az,t=((x-ax)*vx+(z-az)*vz)/(vx*vx+vz*vz);t=t<0?0:t>1?1:t;var px=ax+vx*t-x,pz=az+vz*t-z;return Math.sqrt(px*px+pz*pz)}
/* input: 1 = steer to heading (0..1023, or -1 to go straight), 2 = boost on/off */
function input(S,kind,val){if(S.dead)return;if(kind===1)S.th=val<0?-1:((val|0)%HN+HN)%HN;else if(kind===2)S.boost=val?1:0}
function radius(S){return 0.17+Math.min(0.13,S.food*0.003)}
function step(S){if(S.dead)return;var L=S.L,inf=lvInfo(L);
 /* steering */
 if(S.th>=0){var df=((S.th-S.h+HN+HN/2)%HN)-HN/2,mx=11;S.h=(S.h+(df>mx?mx:df<-mx?-mx:df)+HN)%HN}
 var wk=waterKind(S,S.x,S.z),sp=speedOf(L)*(S.mode==='p'?0.7:1);if(wk===1)sp*=0.45;
 var bo=S.boost&&S.st>5;if(bo){sp*=1.7;S.st-=25*DT}else S.st=Math.min(100,S.st+12*DT);if(S.st<0)S.st=0;
 var nx=S.x+SIN[S.h]*sp*DT,nz=S.z+COS[S.h]*sp*DT,r=radius(S),hit=null;
 near(S,nx,nz,function(q){if(hit)return;if(q.s){var d=q.k==='log'?logDist(q,nx,nz):Math.sqrt((q.x-nx)*(q.x-nx)+(q.z-nz)*(q.z-nz));if(d<q.r+r*0.8)hit=q}});
 if(hit){if(S.inv<=0){S.vit-=15;S.hits++;S.inv=HZ*0.7}S.h=(S.h+HN/2+((S.t*37)%120)-60+HN)%HN;nx=S.x;nz=S.z}
 var mvd=Math.sqrt((nx-S.x)*(nx-S.x)+(nz-S.z)*(nz-S.z));S.x=nx;S.z=nz;S.dist+=mvd;
 /* body: points every 0.3 m along the head's trail */
 var lp=S.path[S.path.length-1],ddx=S.x-lp[0],ddz=S.z-lp[1],dd=Math.sqrt(ddx*ddx+ddz*ddz);
 while(dd>=SP){lp=[lp[0]+ddx/dd*SP,lp[1]+ddz/dd*SP];S.path.push(lp);ddx=S.x-lp[0];ddz=S.z-lp[1];dd=Math.sqrt(ddx*ddx+ddz*ddz)}
 if(S.cur<S.len&&S.t%3===0)S.cur++;var keep=Math.max(S.cur,14)+2;if(S.path.length>keep)S.path.splice(0,S.path.length-keep);
 /* biting your own body ends the run (the first few points behind the head never count) */
 var pl=S.path.length;for(var i=0;i<pl-10;i++){var p=S.path[i],ex=p[0]-S.x,ez=p[1]-S.z;if(ex*ex+ez*ez<(r*1.5)*(r*1.5)){S.dead=true;S.end='bite';break}}
 if(S.dead)return;
 /* eat, thorns */
 var thorn=false;near(S,S.x,S.z,function(q){var dx=q.x-S.x,dz=q.z-S.z,d2=dx*dx+dz*dz;
  if((q.k==='fruit'||q.k==='egg'||q.k==='bug')&&d2<(q.r+r+0.35)*(q.r+r+0.35)){q.gone=1;var m=1+0.25*(L-1),pts=q.k==='egg'?30:q.k==='bug'?6:10;S.sc+=Math.floor(pts*m);S.hu=Math.min(100,S.hu+(q.k==='egg'?40:q.k==='bug'?12:24));S.len+=q.k==='egg'?4:q.k==='bug'?1:2;S.food++;S.fe++;if(q.k==='egg')S.eggs++;else if(q.k==='bug')S.bugs++;else S.fruit++;S.vit=Math.min(100,S.vit+3)}
  else if(q.k==='thorn'&&d2<q.r*q.r)thorn=true});
 /* hunger and health */
 var drain=(1.0+0.25*(L-1))*(S.mode==='p'?0.6:1);S.hu-=drain*DT;if(S.hu<0)S.hu=0;
 if(thorn&&S.inv<=0)S.vit-=18*DT;if(S.hu<=0)S.vit-=5*DT;else if(S.hu>40)S.vit=Math.min(100,S.vit+1.5*DT);
 if(wk===2){S.vit=Math.min(100,S.vit+10*DT);S.drink+=DT}
 if(wk===1)S.vit-=3*DT;
 /* telegraphed dangers: falling branches (level 4 on), a hunting bird (level 5 on) */
 if(S.mode!=='p'){if(!S.ev){S.evN--;var can=L>=4;if(can&&S.evN<=0){var bird=L>=5&&S.R()<0.5,ahead=6+S.R()*5,lead=bird?(sp*2.0):ahead;
    S.ev={k:bird?'bird':'branch',x:S.x+SIN[S.h]*lead,z:S.z+COS[S.h]*lead,r:bird?2.4:1.8,t:bird?HZ*2.2:HZ*1.6,T:bird?HZ*2.2:HZ*1.6}}}
  else{S.ev.t--;if(S.ev.t<=0){var e=S.ev,ex2=e.x-S.x,ez2=e.z-S.z;if(ex2*ex2+ez2*ez2<e.r*e.r){S.vit-=e.k==='bird'?40:30;S.hits++}S.ev=null;S.evN=Math.max(HZ*4,HZ*(12-L))}}}
 if(S.inv>0)S.inv--;
 /* time score, levels */
 if(S.t%HZ===0&&S.t>0)S.tsc+=L;
 if(S.fe>=need(L)){S.fe-=need(L);S.L++;S.bonus+=250*S.L;S.lvAt.push(S.t)}
 if(S.vit<=0){S.vit=0;S.dead=true;S.end=S.hu<=0?'hunger':'hurt'}
 S.t++;if(S.t>=MAXT){S.dead=true;S.end='time'}}
function score(S){return S.sc+S.tsc+S.bonus}
/* the server replays a run: inputs is a flat list [tick,kind,value, ...] */
function replay(seed,inputs,ver){if(!Array.isArray(inputs)||inputs.length>60000||inputs.length%3)return null;var S=mk(seed,ver,'q'),k=0,last=-1;
 for(var i=0;i<inputs.length;i+=3){var tk=inputs[i],kd=inputs[i+1],vl=inputs[i+2];if(!(Number.isInteger(tk)&&tk>=last&&tk<MAXT&&(kd===1||kd===2)&&Number.isInteger(vl)&&vl>=-1&&vl<HN))return null;last=tk}
 while(!S.dead){while(k<inputs.length&&inputs[k]===S.t){input(S,inputs[k+1],inputs[k+2]);k+=3}step(S)}
 if(k<inputs.length)return null;return{score:score(S),t:S.t,L:S.L,food:S.food,S:S}}
return{areaAt:areaAt,RING:RING,fsin:fsin,rng:rng,hash:hash,mk:mk,step:step,input:input,score:score,replay:replay,near:near,chunk:chunk,riverAt:riverAt,waterKind:waterKind,lvInfo:lvInfo,need:need,speedOf:speedOf,radius:radius,logDist:logDist,HZ:HZ,HN:HN,SIN:SIN,COS:COS,SP:SP,CH:CH,RIVG:RIVG,MAXT:MAXT,VER:VER,LV:LV}})();
/* City Dash engine: same code as in the app */
/* City Dash engine: an exact step-by-step run (60 steps a second). The app and the server run the same code,
   so the server can replay a run from its start number and the player's swipes and get the very same score. */
var CDX=(function(){
var rng=function(a){a=a>>>0;return function(){a=(a+0x6D2B79F5)>>>0;var t=a;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return((t^(t>>>14))>>>0)/4294967296}};
var HZ=60,MAXT=HZ*60*15,JT=40,SL=40,LS=9,PU_T=HZ*8,VER=4,GC=120,AL=450;
/* rows of 3 lanes: ' ' clear, L low (jump), H overhead (slide), B blocker (change lane) */
var T0=['B  ',' B ','  B','L  ',' L ','  L','BB ',' BB','B B','LLL'];
var T1=['BB ',' BB','B B','LLL','HHH','BL ','LB ',' LB','HB ','BH ','LLH','HLL','LHL','BLB','BHB','H H','L L'];
var T2=['BB ',' BB','B B','LLL','HHH','BLH','HLB','LHB','BHL','BLB','BHB','HBL','LBH','BBL','LBB','BBH','HBB','LHL','HLH'];
var TUT=[' B ','LLL','HHH','B B'];
var speed=function(z){return 9+Math.min(14,z/110)};
/* ver 3: the run moves through 10 areas of 450 m; each area is 3.5 m/s faster (18 to 50 m/s), reached over the first 60 m of the area */
var spd3=function(z){var a=Math.floor(z/AL),t=Math.min(50,18+3.5*a),p=a?Math.min(50,18+3.5*(a-1)):18,f=Math.min(1,(z-a*AL)/60);return p+(t-p)*f};
var area3=function(z){return Math.floor(z/AL)};
/* the speed this run is moving at */
var spdOf=function(S,z){var v=S.v>=3?spd3(z):speed(z);return v*(S.mode==='p'?(S.v>=3?0.6:0.75):1)};
/* ver 3 rows, area by area: each area adds something new */
var A3=[
 ['B  ',' B ','  B','B  ','  B'],
 ['B  ',' B ','  B','BB ',' BB','B B','LLL','L  ','  L'],
 ['BB ',' BB','B B','LLL','HHH','H  ',' H ','  H','BH ','HB '],
 ['BB ',' BB','B B','LLL','HHH','BL ','LB ',' LB','BL ','HB ','BHB','BLB'],
 ['BB ',' BB','B B','LLL','HHH','BLB','BHB','BG ','GB ',' BG','GB '],
 ['BB ',' BB','B B','LLL','HHH','BLB','BHB','BLH','HLB','LHB','GB '],
 ['BB ',' BB','B B','BLB','BHB','LBB','BBL','HBB','BBH','GB ',' BG'],
 ['LHL','HLH','LLH','HLL','BLH','HLB','LBH','HBL','BBL','LBB','GB '],
 ['BB ',' BB','B B','BLH','HLB','BG ','GB ','G B','B G','LHL','HLH'],
 ['BLH','HLB','LHB','BHL','BLB','BHB','HBL','LBH','BBL','LBB','BBH','HBB','GB ',' BG','LHL','HLH']];

/* ver 1: first release; ver 2 adds timed gates (G). mode: q Quick Rush (counts), t Time Trial (60 s), p Practice (slower) */
function mk(seed,ver,mode){return{R:rng(seed),R2:rng((seed^0x5bd1e995)>>>0),veh:[],auto:0,metro:0,slow:0,smash:0,cb:0,npu2:240,seed:seed>>>0,v:ver===4?4:ver===3?3:ver===2?2:1,area:0,ab:0,mode:mode==='t'||mode==='p'?mode:'q',maxT:mode==='t'?HZ*60:MAXT,t:0,z:0,lane:1,lp:1,jt:0,sl:0,rows:[],toks:[],pus:[],nz:46,ti:0,npu:260,dead:false,end:'',
 tok:0,dist:0,sc:0,mult:0,mag:0,sh:0,inv:0,jumps:0,slides:0,dodges:0,shUsed:0,pups:0,gates:0}}
function safeLane(c,R){var o=[];for(var i=0;i<3;i++)if(c[i]===' ')o.push(i);if(!o.length)for(i=0;i<3;i++)if(c[i]!=='B')o.push(i);return o[Math.floor(R()*o.length)]}
function addRow(S){var R=S.R,z=S.nz,c;
 var tu=null;if(S.ti<TUT.length){tu=S.ti;c=TUT[S.ti++]}else if(S.v>=3){var a=Math.min(9,area3(z)),L3=A3[a];c=L3[Math.floor(R()*L3.length)];if(S.mode==='p')c=c.replace(/G/g,'B')}else{var L=z<300?T0:z<900?T1:T2;c=L[Math.floor(R()*L.length)]}
 var gp=0;if(S.v>=3){if(c.indexOf('G')>=0)gp=Math.floor(R()*GC)}else if(S.v>=2&&S.mode!=='p'&&tu==null&&z>=500&&c.indexOf('B')>=0&&R()<0.2){var bi=[];for(var q=0;q<3;q++)if(c[q]==='B')bi.push(q);var gi=bi[Math.floor(R()*bi.length)];c=c.slice(0,gi)+'G'+c.slice(gi+1);gp=Math.floor(R()*GC)}
 S.rows.push({z:z,c:c,done:false,tu:tu,gp:gp});var sl=safeLane(c,R),prev=S.rows.length>1?S.rows[S.rows.length-2].z:12;
 if(S.v>=4&&tu==null&&S.rows.length>1&&S.rows[S.rows.length-2].tu==null)traffic(S,prev,z,c,S.rows[S.rows.length-2].c);
 if(R()<0.62){var n=0;for(var tz=prev+5;tz<z-4&&n<10;tz+=2.6){S.toks.push({z:tz,l:sl,got:false});n++}}
 if(S.v>=4){if(z>S.npu2&&tu==null){var a4=area3(z),W4=[['mag',2],['sh',2],['x2',2],['auto',a4>=1?1.6:0],['metro',a4>=2?1.3:0],['coffee',a4>=3?1.6:0]],tw=0,q4;for(q4=0;q4<W4.length;q4++)tw+=W4[q4][1];var pick=S.R2()*tw,kk='mag';for(q4=0;q4<W4.length;q4++){pick-=W4[q4][1];if(pick<0){kk=W4[q4][0];break}}
   S.pus.push({z:(prev+z)/2,l:sl,k:kk,got:false});S.npu2=z+220+S.R2()*160}}
 else if(z>S.npu){S.pus.push({z:(prev+z)/2,l:sl,k:['mag','sh','x2'][Math.floor(R()*3)],got:false});S.npu=z+260+R()*200}
 if(S.v>=3){var v3=spdOf(S,z),a3=Math.min(9,area3(z)),tg=Math.max(0.74,0.98-a3*0.027);
  /* chains from BTM Layout on: the next row comes at the shortest safe gap */
  var chain=tu==null&&a3>=5&&R()<0.12+a3*0.03;S.nz=z+v3*(chain?0.74:tg)+4+R()*v3*(chain?0.04:0.18);if(S.mode==='p')S.nz+=6;return}
 var v=speed(z);S.nz=z+v*0.85+6+R()*(z<300?10:z<900?7:5)}
/* ver 4: oncoming traffic. A vehicle is planned to meet the runner in the middle of the gap between two rows.
   It always leaves at least one lane clear, and a lane changer signals for a second before it moves over. */
var VK={bike:{len:1.8,v:[10,14],jump:1},auto:{len:2.7,v:[8,12]},car:{len:4.3,v:[14,20]},bus:{len:11,v:[10,13]},lorry:{len:9,v:[11,14]}};
var VP=[0.26,0.4,0.5,0.56,0,0.64,0.72,0.7,0.7,0.78];
function traffic(S,z,nz,c,pc){/* c = the row at the end of this gap */var R=S.R2,a=area3(z),zi=a%10,p=a<10?VP[zi]:0.66+Math.min(0.1,(a-10)*0.01);if(S.mode==='p')p*=0.5;if(zi===4||R()>=p)return;
 var gap=nz-z,vp=spdOf(S,z),zm=z+gap/2,pool=a<1?['bike','auto','car','bike']:a<3?['bike','auto','car','auto','bike','bus']:a<6?['bike','auto','car','bus','lorry','bus','bike']:['car','bus','lorry','auto','bike','bus','bike'];
 /* keep one lane clear that also gets you through the next row, so you can stay in it */
 var okL=[0,1,2].filter(function(x){return c[x]!=='B'&&c[x]!=='G'&&pc[x]!=='B'&&pc[x]!=='G'});if(!okL.length)return;var f=okL[Math.floor(R()*okL.length)],rest=[0,1,2].filter(function(x){return x!==f});
 if(R()<0.5)rest.reverse();var two=a>=5&&R()<0.15+0.02*Math.min(10,a),use=two?rest:[rest[0]];
 /* never park a vehicle in a lane you have to cross to reach the clear lane */use=use.filter(function(l){for(var q=0;q<3;q++){if(pc[q]==='B'||pc[q]==='G')continue;if((q<l&&l<f)||(f<l&&l<q))return false}return true});if(!use.length)return;
 for(var u=0;u<use.length;u++){var k=pool[Math.floor(R()*pool.length)],V=VK[k];if((k==='bus'||k==='lorry')&&gap<vp*0.9)k='car',V=VK.car;
  var vs=V.v[0]+R()*(V.v[1]-V.v[0]);/* from area 2 some vehicles drive the same way as you, slower, so you catch up with them */if(a>=1&&R()<0.35){var fv=Math.min(vs*0.75,vp*0.42),ovd=V.len*vp/(vp-fv)+6;if(gap/2>=ovd)vs=-fv}
  var l1=use[u],l0=l1,zmv=zm;if(k==='bike'){/* a bike you hop over leaves room to land before, and to jump again after, if a low barrier is next to it */var jl=spdOf(S,z)*JT/HZ+3,b0=pc[l1]==='L'||pc[l1]==='H'?jl:6,b1=c[l1]==='L'||c[l1]==='H'?jl:6;if(gap>=b0+b1){zmv=z+b0+(gap-b0-b1)*0.5}else{k='auto';V=VK.auto;if(vs>0)vs=V.v[0]+(vs-VK.bike.v[0])*0.5;else vs=-Math.min(-vs,V.v[0]*0.75)}}
  var lc=k!=='bike'&&a>=2&&!two&&R()<0.14+0.03*Math.min(8,a);if(lc){/* swerves between the two busy lanes; the clear lane never shows a vehicle */l0=rest[0]===l1?rest[1]:rest[0]}
  /* time for the runner to reach the meeting point, following the real speed ladder */var tt=0,zz=S.z;while(zz<zmv){var st=Math.min(5,zmv-zz);tt+=st/Math.max(1,spdOf(S,zz+st/2));zz+=st}S.veh.push({k:k,len:V.len,vs:vs,l0:l0,l1:l1,lp:l0,zv:zmv+vs*tt,jump:!!V.jump,lc:lc,sw:0,done:false,id:S.vid=(S.vid||0)+1})}}
function timed(S){return S.mag>0||S.mult>0||S.auto>0||S.metro>0||S.slow>0}
function input(S,code){if(S.dead)return;
 if(code===1)S.lane=Math.max(0,S.lane-1);else if(code===2)S.lane=Math.min(2,S.lane+1);
 else if(code===3){if(S.jt===0){S.jt=JT;S.sl=0}}
 else if(code===4){S.jt=0;S.sl=SL}}
function gateOpen(S,r){return ((S.t+r.gp)%GC)<GC/2}
function blocks(S,ch,r){if(ch==='B')return true;if(ch==='G')return !gateOpen(S,r);if(ch==='L'){var u=JT-S.jt;return !(S.jt>0&&u>=4&&u<=JT-3)}if(ch==='H')return !(S.sl>0);return false}
function step(S){if(S.dead)return;while(S.nz<S.z+(S.v>=4?240:S.v>=3?170:95))addRow(S);
 var d=S.lane-S.lp;S.lp+=Math.abs(d)<=1/LS?d:(d>0?1/LS:-1/LS);
 var sf=S.slow>0?0.6:1,z0=S.z,v=spdOf(S,S.z)*sf,dz=v/HZ;S.z+=dz;S.dist+=dz;S.sc+=dz*(S.mult>0?2:1);
 if(S.v>=3){var na=area3(S.z);if(na>S.area){S.area=na;if(S.mode!=='p'){S.ab+=100*na}}}
 if(S.jt>0)S.jt--;if(S.sl>0)S.sl--;if(S.mult>0)S.mult--;if(S.mag>0)S.mag--;if(S.inv>0)S.inv--;if(S.auto>0)S.auto--;if(S.metro>0)S.metro--;if(S.slow>0)S.slow--;var pw=S.auto>0||S.metro>0;
 for(var i=0;i<S.rows.length;i++){var r=S.rows[i];if(r.done)continue;if(r.z>S.z)break;if(r.z<=z0){r.done=true;continue}
  r.done=true;var hit=false,ov=false;for(var k=0;k<3;k++){if(Math.abs(S.lp-k)<0.55&&r.c[k]!==' '){if(blocks(S,r.c[k],r))hit=true;else ov=r.c[k]}}
  if(hit&&S.v>=4&&pw){hit=false;if(S.auto>0){S.smash+=25;r.sm=1}}
  if(hit){if(S.inv>0){}else if(S.sh){S.sh=0;S.inv=45;S.shUsed++}else{S.dead=true;S.end='hit';break}}
  else{if(ov==='L')S.jumps++;else if(ov==='G')S.gates++;else if(ov==='H')S.slides++;if(r.c!=='   ')S.dodges++}}
 if(S.v>=4&&!S.dead){for(i=0;i<S.veh.length;i++){var w=S.veh[i];w.zv-=w.vs*sf/HZ;
   if(w.lc&&!w.sw&&(w.zv-S.z)/Math.max(1,v+w.vs*sf)<=1.3)w.sw=1;if(w.sw){var dl=w.l1-w.lp;w.lp+=Math.abs(dl)<=1/12?dl:(dl>0?1/12:-1/12)}
   if(w.done)continue;if(S.z+0.4>=w.zv&&S.z-0.4<=w.zv+w.len&&Math.abs(S.lp-w.lp)<0.55){var air=S.jt>0&&(JT-S.jt)>=4&&(JT-S.jt)<=JT-3;
    if(w.jump&&air){w.done=true;S.jumps++}else if(pw){w.done=true;w.sm=1;if(S.auto>0)S.smash+=40}else{w.done=true;if(S.inv>0){}else if(S.sh){S.sh=0;S.inv=45;S.shUsed++}else{S.dead=true;S.end='hit';break}}}
   else if(w.zv+w.len<S.z-0.5&&!w.done){w.done=true;S.dodges++}}
  if(S.t%120===0){while(S.veh.length&&S.veh[0].zv+S.veh[0].len<S.z-12)S.veh.shift()}}
 for(i=0;i<S.toks.length;i++){var o=S.toks[i];if(o.got)continue;if(o.z>S.z+0.5)break;if(o.z<z0-0.5)continue;if(S.mag>0||S.metro>0||Math.abs(S.lp-o.l)<0.6){o.got=true;S.tok++}}
 for(i=0;i<S.pus.length;i++){var p=S.pus[i];if(p.got||p.z>S.z+0.5||p.z<z0-0.5)continue;if(Math.abs(S.lp-p.l)<0.6||(S.v>=4&&S.metro>0)){p.got=true;S.pups++;if(S.v>=4&&p.k!=='sh'&&timed(S))S.cb+=200;if(p.k==='mag')S.mag=PU_T;else if(p.k==='x2')S.mult=PU_T;else if(p.k==='auto')S.auto=HZ*6;else if(p.k==='metro')S.metro=HZ*5;else if(p.k==='coffee')S.slow=HZ*5;else S.sh=1}}
 if(S.t%120===0){var cut=S.z-6;while(S.rows.length&&S.rows[0].z<cut)S.rows.shift();while(S.toks.length&&S.toks[0].z<cut)S.toks.shift();while(S.pus.length&&S.pus[0].z<cut)S.pus.shift()}
 S.t++;if(S.t>=S.maxT){S.dead=true;S.end='time'}}
function score(S){return Math.floor(S.sc)+S.tok*5+(S.ab||0)+(S.smash||0)+(S.cb||0)}
/* the server replays a run: inputs is a flat list [tick,code,tick,code,...] */
function replay(seed,inputs,ver){if(!Array.isArray(inputs)||inputs.length>40000||inputs.length%2)return null;var S=mk(seed,ver,'q'),k=0,last=-1;
 for(var i=0;i<inputs.length;i+=2){var tk=inputs[i],c=inputs[i+1];if(!(Number.isInteger(tk)&&tk>=last&&tk<MAXT&&(c===1||c===2||c===3||c===4)))return null;last=tk}
 while(!S.dead){while(k<inputs.length&&inputs[k]===S.t){input(S,inputs[k+1]);k+=2}step(S)}
 if(k<inputs.length)return null;
 return{score:score(S),dist:Math.floor(S.dist),tok:S.tok,t:S.t,S:S}}
function daySeed(ymd){return((+ymd)*2654435761)>>>0}
return{VK:VK,timed:timed,spdOf:spdOf,spd3:spd3,area3:area3,AL:AL,gateOpen:gateOpen,GC:GC,daySeed:daySeed,rng:rng,mk:mk,step:step,input:input,score:score,replay:replay,speed:speed,HZ:HZ,JT:JT,SL:SL,PU_T:PU_T,MAXT:MAXT,VER:VER}})();
/* Metro Mind engine: same code as in the app */
/* Metro Mind engine: the same code runs in the app and on the server, so the server can re-check every Time Attack puzzle. */
var MMX=(function(){
var rng=function(a){a=a>>>0;return function(){a=(a+0x6D2B79F5)>>>0;var t=a;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return((t^(t>>>14))>>>0)/4294967296}};
var CAP={t:1,n:2,x:4,b:0};
var K=function(a,b){return a<b?a+'-'+b:b+'-'+a};
var xy=function(P,i){return[i%P.W,Math.floor(i/P.W)]};
function adj(P,a,b){if(a===b||!P.st[a]||!P.st[b])return false;var p=xy(P,a),q=xy(P,b);return Math.abs(p[0]-q[0])<=1&&Math.abs(p[1]-q[1])<=1}
function crosses(P,set,a,b){var p=xy(P,a),q=xy(P,b);if(p[0]===q[0]||p[1]===q[1])return false;var c=p[1]*P.W+q[0],d=q[1]*P.W+p[0];return !!set[K(c,d)]}
function degs(P,edges){var d={};edges.forEach(function(e){d[e[0]]=(d[e[0]]||0)+1;d[e[1]]=(d[e[1]]||0)+1});return d}
function allEdges(P,edges){return P.pre.concat(edges)}
/* why a new track can't be built: '' means it can */
function why(P,edges,a,b){if(!adj(P,a,b))return 'adj';var s1=P.st[a],s2=P.st[b];if(s1.t==='b'||s2.t==='b')return 'blk';
 var all=allEdges(P,edges),set={};all.forEach(function(e){set[K(e[0],e[1])]=1});if(set[K(a,b)])return 'dup';
 if(crosses(P,set,a,b))return 'cross';var d=degs(P,all);if((d[a]||0)>=CAP[s1.t])return 'full'+a;if((d[b]||0)>=CAP[s2.t])return 'full'+b;
 if(P.lim&&edges.length>=P.lim)return 'lim';return ''}
function reach(P,edges,a){var all=allEdges(P,edges),nb={};all.forEach(function(e){(nb[e[0]]=nb[e[0]]||[]).push(e[1]);(nb[e[1]]=nb[e[1]]||[]).push(e[0])});
 var seen={},q=[a],pr={};seen[a]=1;while(q.length){var v=q.shift();(nb[v]||[]).forEach(function(w){if(!seen[w]){seen[w]=1;pr[w]=v;q.push(w)}})}return{seen:seen,pr:pr}}
function pathOf(P,edges,a,b){var r=reach(P,edges,a);if(!r.seen[b])return null;var p=[b];while(p[0]!==a)p.unshift(r.pr[p[0]]);return p}
function solvedOf(P,edges){return P.pass.map(function(p){return !!reach(P,edges,p.a).seen[p.b]})}
function done(P,edges){return solvedOf(P,edges).every(Boolean)}
/* replay a list of tracks: every one must be buildable in order */
function legal(P,edges){var cur=[];for(var i=0;i<edges.length;i++){var e=edges[i];if(!Array.isArray(e)||e.length!==2)return false;var a=+e[0],b=+e[1];if(!(a>=0&&b>=0&&a<P.W*P.H&&b<P.W*P.H))return false;if(why(P,cur,a,b))return false;cur.push([a,b])}return true}

/* puzzle maker: lays the routes first, so every puzzle has a solution by construction */
function gen(spec,seed){for(var k=0;k<400;k++){var P=try1(spec,rng((seed>>>0)*7919+k*104729+1));if(P){P.seed=seed>>>0;return P}}
 if(spec.np>1||spec.holes||spec.nb||spec.nx||spec.broken){var F=gen({W:spec.W,H:spec.H,np:1,minLen:2},seed);if(F)F.fb=1;return F}return null}
function try1(S,R){var W=S.W,H=S.H,N=W*H,st=[],i,ri=function(n){return Math.floor(R()*n)};
 for(i=0;i<N;i++)st.push({t:'n'});
 var cells=[];for(i=0;i<N;i++)cells.push(i);
 var pick=function(){for(var j=cells.length-1;j>0;j--){var r=ri(j+1),tmp=cells[j];cells[j]=cells[r];cells[r]=tmp}};pick();
 var c=0;for(i=0;i<(S.holes||0);i++)st[cells[c++]]=null;
 var mid=[];for(i=0;i<N;i++){var x=i%W,y=Math.floor(i/W);if(x>0&&y>0&&x<W-1&&y<H-1&&st[i])mid.push(i)}
 for(i=0;i<(S.nx||0)&&mid.length;i++){var m=mid.splice(ri(mid.length),1)[0];st[m]={t:'x'}}
 for(i=0;i<(S.nb||0);i++){while(c<N&&(!st[cells[c]]||st[cells[c]].t!=='n'))c++;if(c<N)st[cells[c++]]={t:'b'}}
 var P={W:W,H:H,st:st,pass:[],pre:[],brk:[],lim:0,tt:S.time||0,sol:[]};
 var used={},solE=[],solSet={},xuse={};
 for(var p=0;p<S.np;p++){
  var free=[];for(i=0;i<N;i++)if(st[i]&&st[i].t==='n'&&!used[i])free.push(i);
  var ok=false;
  for(var tries=0;tries<30&&!ok;tries++){
   var a=free[ri(free.length)],b=free[ri(free.length)];if(a===undefined||a===b)continue;
   var pa=xy(P,a),pb=xy(P,b);if(Math.max(Math.abs(pa[0]-pb[0]),Math.abs(pa[1]-pb[1]))<(S.minLen||2))continue;
   var path=bfs(P,a,b,used,solSet,R,xuse);if(!path||path.length-1<(S.minLen||2))continue;
   if(S.np>1&&path.length-1>(S.maxLen||99))continue;
   path.forEach(function(v,j){if(st[v].t==='x'){xuse[v]=(xuse[v]||0)+1}else used[v]=1;if(j){var e=[path[j-1],v];solE.push(e);solSet[K(e[0],e[1])]=1}});
   st[a]={t:'t'};st[b]={t:'t'};P.pass.push({a:a,b:b});ok=true}
  if(!ok)return null}
 if(S.nx){var shared=Object.keys(xuse).some(function(v){return xuse[v]>=2});if(!shared)return null;
  /* an interchange no route needs is just a normal station */
  for(i=0;i<N;i++)if(st[i]&&st[i].t==='x'&&!xuse[i])st[i]={t:'n'}}
 if(S.broken){var r0=pathOf({W:W,H:H,st:st,pre:solE},[],P.pass[0].a,P.pass[0].b);if(!r0||r0.length<4)return null;
  var gap=1+ri(r0.length-3);var pre=[],sol=[];
  for(i=1;i<r0.length;i++){var e2=[r0[i-1],r0[i]];if(i===gap+1){sol.push(e2);P.brk.push(e2)}else pre.push(e2)}
  var keyp={};pre.forEach(function(e){keyp[K(e[0],e[1])]=1});P.pre=pre;solE=solE.filter(function(e){return !keyp[K(e[0],e[1])]})}
 P.sol=solE;P.tgt=solE.length;
 if(S.limit!=null)P.lim=solE.length+S.limit;
 if(!legal(P,P.sol)||!done(P,P.sol))return null;
 if(done(P,[]))return null;
 var nm=[];for(i=0;i<NAMES.length;i++)nm.push(i);for(i=nm.length-1;i>0;i--){var r2=ri(i+1),t2=nm[i];nm[i]=nm[r2];nm[r2]=t2}
 P.pass.forEach(function(q,j){q.na=nm[2*j];q.nb=nm[2*j+1];q.sh=j});
 return P}
function bfs(P,a,b,used,solSet,R,xuse){var N=P.W*P.H,seen={},pr={},q=[a];seen[a]=1;
 var dirs=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
 while(q.length){var v=q.shift();if(v===b)break;var p=xy(P,v);
  var ds=dirs.slice();for(var j=ds.length-1;j>0;j--){var r=Math.floor(R()*(j+1)),t=ds[j];ds[j]=ds[r];ds[r]=t}
  /* straight moves first, so routes look like metro lines */
  ds.sort(function(u,w){return (Math.abs(u[0])+Math.abs(u[1]))-(Math.abs(w[0])+Math.abs(w[1]))});
  for(var d=0;d<ds.length;d++){var x=p[0]+ds[d][0],y=p[1]+ds[d][1];if(x<0||y<0||x>=P.W||y>=P.H)continue;var w=y*P.W+x;
   if(seen[w]||!P.st[w])continue;var s=P.st[w];if(s.t==='b'||s.t==='t')continue;if(used[w])continue;if(s.t==='x'&&(xuse[w]||0)>=2)continue;
   if(crosses(P,solSet,v,w))continue;seen[w]=1;pr[w]=v;q.push(w)}}
 if(!seen[b])return null;var path=[b];while(path[0]!==a)path.unshift(pr[path[0]]);
 return path}

/* Time Attack: puzzle number i gets the same size for everyone */
function tier(i){if(i<1)return{W:4,H:4,np:1,minLen:3};if(i<2)return{W:4,H:5,np:1,minLen:4,holes:2};if(i<4)return{W:4,H:5,np:2,minLen:2,holes:1};
 if(i<6)return{W:5,H:5,np:2,minLen:3,holes:2,nb:1};if(i<9)return i%3===0?{W:5,H:6,np:2,minLen:3,holes:2,nb:1,nx:1}:{W:5,H:6,np:2,minLen:3,holes:3,nb:2};return{W:5,H:6,np:3,minLen:2,holes:2,nb:2}}
var TA_SEC=60,TA_MAX=60;
/* Time Attack score from the list of puzzles played, in order: [{s:seed,e:[[a,b],...]}] (no tracks = skipped) */
function taScore(list){var sc=0,stk=0,ok=0,seen={},trk=0;if(!Array.isArray(list)||list.length>TA_MAX)return null;
 for(var i=0;i<list.length;i++){var it=list[i]||{},s=it.s>>>0,e=Array.isArray(it.e)?it.e:[];if(seen[s])return null;seen[s]=1;if(e.length>40)return null;
  var P=gen(tier(i),s);if(!P)return null;if(!e.length){stk=0;continue}
  if(!legal(P,e)||!done(P,e))return null;ok++;trk+=e.length;var pts=40+20*P.pass.length;
  if(e.length<=P.tgt){pts+=40;stk++;pts+=10*Math.min(Math.max(0,stk-1),5)}else stk=0;sc+=pts}
 return{sc:sc,ok:ok,trk:trk}}

/* Career: 50 levels in 5 chapters */
function level(n){var c=Math.floor((n-1)/10),g=[[4,4],[4,5],[5,5],[5,6],[5,6]][c],S={W:g[0],H:g[1],np:1,minLen:2};
 if(n<=5){S.W=3+(n>2?1:0);S.H=4;S.minLen=n<3?2:3}
 else if(n<=10){S.minLen=3;S.holes=1+(n>8?1:0)}
 else if(n<=15){S.broken=1;S.minLen=n<13?3:4;S.holes=1;S.np=n>12?2:1}
 else if(n<=20){S.limit=n<18?1:0;S.np=2;S.minLen=3;S.holes=2}
 else if(n<=25){S.nx=1;S.np=2;S.minLen=3;S.holes=1+(n>23?1:0)}
 else if(n<=30){S.nb=1+(n>27?1:0);S.np=n>28?2:1;S.minLen=3;S.holes=1}
 else if(n<=40){S.np=2+(n>35?1:0);S.minLen=2;S.holes=1+(n>37?1:0);S.nb=n>33?1:0;if(n%4===0)S.nx=1}
 else{S.np=2+(n>44?1:0);S.minLen=2;S.holes=2;S.nb=1;S.time=20+(S.np*8);if(n%3===0)S.limit=1}
 return gen(S,9001+n*131)}
function stars(P,trk,h3){if(h3)return 1;return trk<=P.tgt?3:trk<=P.tgt+2?2:1}
function lvScore(P,trk,sec,first){var eff=trk<=P.tgt?200:Math.max(0,200-50*(trk-P.tgt)),tb=P.tt?(sec<=P.tt?100:Math.max(0,100-Math.round((sec-P.tt)*5))):0;return{base:500,eff:eff,time:tb,first:first?50:0,total:500+eff+tb+(first?50:0)}}
var NAMES=[['Lakeview','ಲೇಕ್‌ವ್ಯೂ'],['Silk Market','ರೇಷ್ಮೆ ಮಾರುಕಟ್ಟೆ'],['Mango Grove','ಮಾವಿನ ತೋಪು'],['Tech Gate','ಟೆಕ್ ಗೇಟ್'],['Old Fort Road','ಹಳೆ ಕೋಟೆ ರಸ್ತೆ'],['Flower Bazaar','ಹೂವಿನ ಬಜಾರ್'],['Banyan Circle','ಆಲದ ವೃತ್ತ'],['Coffee Corner','ಕಾಫಿ ಕಾರ್ನರ್'],['Jasmine Nagar','ಮಲ್ಲಿಗೆ ನಗರ'],['Rain Tree Park','ಮಳೆಮರ ಪಾರ್ಕ್'],['Lotus Pond','ತಾವರೆ ಕೊಳ'],['Kite Hill','ಗಾಳಿಪಟ ಬೆಟ್ಟ'],['Temple Street','ದೇವಸ್ಥಾನ ಬೀದಿ'],['Bamboo Lane','ಬಿದಿರು ಲೇನ್'],['Sunrise Layout','ಸೂರ್ಯೋದಯ ಲೇಔಟ್'],['Peacock Square','ನವಿಲು ಚೌಕ']];
function daily(ymd){return gen({W:5,H:6,np:3,minLen:2,holes:2,nb:2,nx:(+ymd%2)},(+ymd)*13+7)}
return{rng:rng,gen:gen,why:why,legal:legal,done:done,solvedOf:solvedOf,pathOf:pathOf,adj:adj,K:K,xy:xy,CAP:CAP,tier:tier,taScore:taScore,TA_SEC:TA_SEC,level:level,stars:stars,lvScore:lvScore,NAMES:NAMES,daily:daily,degs:degs}})();

const GZ_DAY_ROUNDS = 40;      // rounds per game per player per day that are looked at
const GZ_DAY_POSTS = 6000;     // score posts per server instance per day (hard cap)
const GZ_DAY_READS = 20000;    // other requests per server instance per day (hard cap)
const GZ_CLAIM_DAYS = 7;
const GZ_ORIGINS = ['https://ridevibe.live', 'https://www.ridevibe.live', 'http://localhost', 'https://localhost', 'capacitor://localhost'];
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const gzH = (pid) => sha('gz:' + pid).slice(0, 12);
function gzWeek(ms) {
  const d = new Date((ms || Date.now()) + 5.5 * 3600e3), wd = (d.getUTCDay() + 6) % 7;
  const m = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - wd);
  return { key: new Date(m).toISOString().slice(0, 10), idx: Math.floor(m / 864e5 / 7), ends: m + 7 * 864e5 - 5.5 * 3600e3 };
}
const gzDay = (ms) => new Date((ms || Date.now()) + 5.5 * 3600e3).toISOString().slice(0, 10);
// gaming names are unique: 'Shibli', 'SHIBLI' and 'shib li' are the same name
// Two names count as the same if they differ only in capitals, spaces, dots, dashes, symbols, emoji, hidden characters,
// accents, or look-alike letters (1/l/I/|, 0/O, Cyrillic а/е/о/р/с/х/у/і).
const GZ_LOOK = { 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'у': 'y', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'к': 'k', 'м': 'm', 'т': 't', 'в': 'b', 'н': 'h', 'ο': 'o', 'α': 'a', 'ι': 'i', 'ν': 'v', 'κ': 'k', 'ρ': 'p', 'τ': 't', 'υ': 'u', '0': 'o', '1': 'i', 'l': 'i', '|': 'i', '$': 's', '@': 'a' };
const gzNameKey = (v) => {
  let s = String(v || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFKC').toLowerCase();
  s = Array.from(s, (ch) => GZ_LOOK[ch] || ch).join('');
  return s.replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 40);
};
const gzOldKey = (v) => String(v || '').normalize('NFKC').toLowerCase().replace(/[\s_.\-]+/g, '').slice(0, 40);
const gzName = (v) => { v = String(v || '').replace(/\s+/g, ' ').trim(); return v.length >= 2 && v.length <= 18 && /^[\p{L}\p{N} _.\-]+$/u.test(v) ? v : ''; };
// contest rank key: score first, then whoever reached it earlier
const gzKey = (score, at, start) => score > 0 ? score * 1e9 + (1e9 - 1 - Math.max(0, Math.min(1e9 - 1, Math.floor((at - start) / 1000)))) : 0;
const gzScore = (k) => Math.floor((+k || 0) / 1e9);
const GZC = { day: '', posts: 0, reads: 0, board: null, boardAt: 0, cons: null, consAt: 0 };
function gzBudget(kind) {
  const d = gzDay(); if (GZC.day !== d) { GZC.day = d; GZC.posts = 0; GZC.reads = 0; }
  if (kind === 'post') return ++GZC.posts <= GZ_DAY_POSTS;
  return ++GZC.reads <= GZ_DAY_READS;
}
async function gzContests(force) {
  if (!force && GZC.cons && Date.now() - GZC.consAt < 60e3) return GZC.cons;
  let list = [];
  try { const s = await db().doc('site/gzcontests').get(); list = ((s.exists && s.get('list')) || []); } catch (e) {}
  // a contest can be on one game or a combination of up to 3 games (the best game in each is added together)
  const gamesOf = (c) => [...new Set((Array.isArray(c.games) && c.games.length ? c.games : [c.game]).filter((g) => GZ_GAMES[g]))].slice(0, 3);
  GZC.cons = list.filter((c) => c && /^[A-Za-z0-9]{4,24}$/.test(String(c.id || '')) && gamesOf(c).length && +c.start > 0 && +c.end > +c.start && c.on !== false)
    .map((c) => ({ id: c.id, title: String(c.title || 'Game contest').slice(0, 60), games: gamesOf(c), game: gamesOf(c)[0], start: +c.start, end: +c.end, prizes: (c.prizes || []).map((p) => String(p || '').slice(0, 80)).filter(Boolean).slice(0, 3) }));
  GZC.consAt = Date.now();
  return GZC.cons;
}
async function gzPlayer(pid, key) {
  if (!/^[A-Za-z0-9]{20}$/.test(String(pid || '')) || !/^[A-Za-z0-9]{32}$/.test(String(key || ''))) return { bad: true };
  const ref = db().doc(`gzp/${pid}`); const s = await ref.get();
  if (s.exists && s.get('kh') !== sha(key)) return { bad: true };
  return { ref, snap: s };
}
async function gzTop(field, lo, hi, n) {
  const q = await db().collection(field.c).where(field.f, '>=', lo).where(field.f, '<', hi).orderBy(field.f, 'desc').limit(n).get();
  return q.docs.filter((d) => !d.get('ban'));
}
async function gzBoard() {
  if (GZC.board && Date.now() - GZC.boardAt < 60e3) return GZC.board;
  if (!GZC.mig) { GZC.mig = 1; gzNameMig(db()).then(() => { GZC.boardAt = 0; }).catch((e) => logger.warn('gz name mig', e.message || e)); }
  const w = gzWeek(), fs = db(), now = Date.now(), prev = gzWeek(now - 7 * 864e5);
  const safe = (pr, d) => pr.catch((e) => { logger.warn('gz board part', e.message || e); return d; });
  const [top, players, last, prize, cons] = await Promise.all([
    safe(gzTop({ c: 'gzp', f: 'wkpts' }, w.idx * 1e7 + 1, (w.idx + 1) * 1e7, 10), []),
    safe(fs.collection('gzp').where('wkpts', '>=', w.idx * 1e7 + 1).where('wkpts', '<', (w.idx + 1) * 1e7).count().get().then((c) => c.data().count), 0),
    safe(fs.doc(`gzwin/${prev.key}`).get().then((lw) => (lw.exists && lw.get('pid') ? { wk: prev.key, n: lw.get('name'), p: lw.get('pts'), st: lw.get('st'), h: gzH(lw.get('pid')) } : null)), null),
    safe(fs.doc('site/prize').get().then((sp) => { const g = sp.exists && sp.get('gz'); return g && g.on !== false ? String(g.prize || '').slice(0, 80) : ''; }), ''),
    safe(gzContests(true), []),
  ]);
  const rows = top.map((d) => ({ n: d.get('name') || 'Player', p: d.get('wkpts') - w.idx * 1e7, h: gzH(d.id) }));
  // game contests: coming up, running, and ended in the last 14 days
  const contests = await Promise.all(cons.filter((c) => c.end >= now - 14 * 864e5).map(async (c) => {
    const C = { id: c.id, title: c.title, game: c.game, games: c.games, start: c.start, end: c.end, prizes: c.prizes, rows: [], players: 0, winners: null };
    const f = `c_${c.id}`;
    const [t, n, m] = await Promise.all([
      c.start <= now ? safe(gzTop({ c: 'gzc', f }, 1, 9e15, 10), []) : [],
      c.start <= now ? safe(fs.collection('gzc').where(f, '>', 0).count().get().then((x) => x.data().count), 0) : 0,
      c.end <= now ? safe(fs.doc(`gzwin/c-${c.id}`).get(), null) : null,
    ]);
    C.rows = t.map((d) => ({ n: d.get('name') || 'Player', p: gzScore(d.get(f)), h: gzH(d.id) }));
    C.players = n;
    if (m && m.exists) C.winners = (m.get('places') || []).map((x) => ({ n: x.name, p: x.pts, pl: x.place, h: gzH(x.pid) }));
    return C;
  }));
  contests.sort((a, b) => (a.end <= now) - (b.end <= now) || a.start - b.start);
  GZC.board = { wk: w.key, ends: w.ends, rows, players: Math.max(players, rows.length), last, prize, contests, at: now }; GZC.boardAt = now;
  return GZC.board;
}
exports.gz = onRequest({ region: REGION, invoker: 'public', maxInstances: 2, timeoutSeconds: 15 }, async (req, res) => {
  const o = req.get('origin') || '';
  if (GZ_ORIGINS.includes(o)) res.set('Access-Control-Allow-Origin', o);
  res.set('Vary', 'Origin');
  if (req.method === 'OPTIONS') { res.set('Access-Control-Allow-Methods', 'GET, POST'); res.set('Access-Control-Allow-Headers', 'Content-Type'); res.status(204).send(''); return; }
  let b = {};
  if (req.method === 'POST') { try { b = typeof req.body === 'object' && req.body ? req.body : JSON.parse(String(req.body || '{}')); } catch (e) { b = {}; } }
  const a = String((req.query && req.query.a) || b.a || '');
  try {
    if (a === 'board') {
      if (!gzBudget('read')) { res.json({ paused: true }); return; }
      res.set('Cache-Control', 'public, max-age=30');
      res.json(await gzBoard()); return;
    }
    if (req.method !== 'POST') { res.status(405).json({ err: 'method' }); return; }
    if (a === 'score' || a === 'name') {
      if (!gzBudget('post')) { res.json({ paused: true }); return; }
      const P = await gzPlayer(b.pid, b.key); if (P.bad) { res.status(403).json({ err: 'player' }); return; }
      const name = gzName(b.name), now = Date.now(), w = gzWeek(now), day = gzDay(now);
      const cons = a === 'score' ? (await gzContests()).filter((c) => c.games.includes(b.g) && c.start <= now && now < c.end) : [];
      const cref = db().doc(`gzc/${b.pid}`);
      const out = await db().runTransaction(async (tx) => {
        const s = await tx.get(P.ref), p = s.exists ? s.data() : { kh: sha(b.key), at: now, all: 0, pts: 0, wk: w.key, wkpts: 0 };
        const cs = cons.length || a === 'name' ? await tx.get(cref) : null;
        // claim the name if nobody else has it
        let nameTaken = false;
        const nk = name ? gzNameKey(name) : '';
        if (nk && nk !== p.nk) {
          const nref = db().doc(`gzn/${nk}`), ns = await tx.get(nref);
          if (ns.exists && ns.get('pid') !== b.pid) nameTaken = true;
          else {
            tx.set(nref, { pid: b.pid, name, at: now });
            if (p.nk) tx.delete(db().doc(`gzn/${p.nk}`));
            p.nk = nk; p.name = name;
          }
        } else if (nk) p.name = name;
        if (nameTaken && a === 'name') return { nameTaken };
        if (!p.name) p.name = 'Player';
        if (p.wk !== w.key) { p.wk = w.key; p.pts = 0; p.wkpts = 0; p.wb = {}; p.ww = {}; }
        let ok = false, why = '', sc = 0, gain = 0; const cres = [];
        if (a === 'score') {
          const G = GZ_GAMES[b.g]; sc = Math.round(Number(b.s)); const ms = Number(b.ms) || 0;
          if (!G) why = 'game';
          else if (!Number.isFinite(sc) || sc < 0 || sc > G.max) why = 'score';
          else if (ms < G.min) why = 'fast';
          else if (b.g === 'next' && b.q == null && (sc > 1300 || ms < 50e3)) why = 'score'; // older app version: the 60-second game
          else if (b.g === 'snake' && !(() => { const c = b.js || {}; const r = JSX.replay(Number(c.s) >>> 0, c.i, 1); return r && r.score === sc && ms >= (r.t / 30) * 1000 * 0.9; })()) why = 'score';
          else if (b.g === 'dash' && !(() => { const c = b.cd || {}; const r = CDX.replay(Number(c.s) >>> 0, c.i, c.v === 4 ? 4 : c.v === 3 ? 3 : c.v === 2 ? 2 : 1); /* only Quick Rush runs are sent; v1/v2 = older app copies, v3 = 18-50 m/s area ladder, v4 = oncoming traffic + Auto Ride, Metro Rush, Filter Coffee */ return r && r.score === sc && ms >= (r.t / 60) * 1000 * 0.9; })()) why = 'score';
          else if (b.g === 'mind' && !(() => { const r = MMX.taScore(b.mm); return r && r.sc === sc && ms >= r.ok * 1200; })()) why = 'score';
          else if (b.g === 'next' && b.q != null && !(() => { const q = Math.floor(+b.q); if (!(q >= 1 && q <= 3000)) return false; const K = q >= 11 ? Math.floor((q - 1) / 10) : 0; return sc <= 10 * q + 25 * K * (K + 1) && ms >= q * 600; })()) why = 'score';
          else {
            const d = p.d && p.d.day === day ? p.d : { day, c: {} };
            const last = (p.last && p.last[b.g]) || 0;
            if (now - last < G.min * 0.85) why = 'often';
            else if ((d.c[b.g] || 0) >= (b.g === 'word' ? 1 : GZ_DAY_ROUNDS)) why = 'limit';
            else if (b.prac) why = 'practice';
            else if (p.ban) why = 'ban';
            else { d.c[b.g] = (d.c[b.g] || 0) + 1; ok = true; }
            p.d = d; p.last = { ...(p.last || {}), [b.g]: now };
          }
          if (ok) {
            // weekly: best round of each game, plus each day's Wordle once
            p.wb = p.wb || {}; p.ww = p.ww || {};
            if (b.g === 'word') { if (p.ww[day] == null) { p.ww[day] = sc; gain = sc; } }
            else if (sc > (p.wb[b.g] || 0)) { gain = sc - (p.wb[b.g] || 0); p.wb[b.g] = sc; }
            // only games still in the app count (Which Line? and Namma Wordle were removed)
            p.pts = Object.entries(p.wb).reduce((x, [k, y]) => x + (GZ_GAMES[k] ? (+y || 0) : 0), 0);
            p.all = (p.all || 0) + gain;
            // contests for this game that are running now
            if (cons.length) {
              const c0 = cs && cs.exists ? cs.data() : {}; const upd = { name: p.name };
              for (const c of cons) {
                const f = `c_${c.id}`, info = (c0.cd && c0.cd[c.id]) || { best: 0, at: 0, days: {} };
                // best single game in each contest game (Wordle: each day's word once), added together
                info.bg = info.bg || (c.games.length === 1 && c.game !== 'word' && info.best ? { [c.game]: info.best } : {}); info.days = info.days || {};
                let changed = false;
                if (b.g === 'word') { if (info.days[day] == null) { info.days[day] = sc; changed = true; } }
                else if (sc > (info.bg[b.g] || 0)) { info.bg[b.g] = sc; changed = true; }
                const total = Object.values(info.bg).reduce((x, y) => x + (+y || 0), 0) + Object.values(info.days).reduce((x, y) => x + (+y || 0), 0);
                if (changed) { info.best = total; info.at = now; upd[f] = gzKey(total, now, c.start); }
                upd.cd = { ...(upd.cd || c0.cd || {}), [c.id]: info };
                cres.push({ id: c.id, best: info.best || 0, key: changed ? upd[f] : (c0[f] || 0) });
              }
              tx.set(cref, upd, { merge: true });
            }
          }
        }
        if (a === 'name' && name && cs && cs.exists && cs.get('name') !== name) tx.set(cref, { name }, { merge: true });
        p.wkpts = p.pts > 0 && !p.ban ? w.idx * 1e7 + p.pts : 0;
        p.seen = now;
        tx.set(P.ref, p);
        return { ok, why, gain, pts: p.pts, wkpts: p.wkpts, cres, nameTaken };
      });
      if (a === 'name' && out.nameTaken) { res.json({ err: 'taken' }); return; }
      if (a === 'name') GZC.boardAt = 0;
      let rank = 0;
      if (out.wkpts > 0) { try { const c = await db().collection('gzp').where('wkpts', '>', out.wkpts).where('wkpts', '<', (w.idx + 1) * 1e7).count().get(); rank = c.data().count + 1; } catch (e) {} }
      const contests = [];
      for (const r of out.cres) {
        let crank = 0;
        if (r.key > 0) { try { const c = await db().collection('gzc').where(`c_${r.id}`, '>', r.key).count().get(); crank = c.data().count + 1; } catch (e) {} }
        contests.push({ id: r.id, best: r.best, rank: crank });
      }
      if (out.gain || out.cres.length) GZC.boardAt = Math.min(GZC.boardAt, Date.now() - 50e3); // refresh the board soon
      res.json({ ok: true, counted: out.ok ? out.gain : 0, why: out.why || undefined, pts: out.pts, rank, wk: w.key, contests, nameTaken: out.nameTaken || undefined }); return;
    }
    if (a === 'mine') {
      if (!gzBudget('read')) { res.json({ paused: true }); return; }
      const P = await gzPlayer(b.pid, b.key); if (P.bad) { res.status(403).json({ err: 'player' }); return; }
      const q = await db().collection('gzwin').where('pid', '==', b.pid).limit(10).get();
      let docs = q.docs;
      // signed in with Google (for example on a new phone): also find prizes claimed with that account
      if (b.idToken) { try { const tok = await getAuth().verifyIdToken(String(b.idToken)); const q2 = await db().collection('gzwin').where('cuid', '==', tok.uid).limit(10).get(); const seen = new Set(docs.map((d) => d.id)); docs = docs.concat(q2.docs.filter((d) => !seen.has(d.id))); } catch (e) {} }
      const rank = { open: 0, claimed: 1, sent: 2 };
      const list = docs.map((d) => ({ id: d.id, ...d.data() })).filter((x) => x.st in rank).sort((x, y) => rank[x.st] - rank[y.st] || ((y.at || 0) - (x.at || 0)));
      const wins = list.map((x) => ({ wk: x.id, st: x.st, pts: x.pts, until: x.exp || 0, code: x.st === 'sent' ? (x.code || '') : '', prize: x.prize || '', title: x.title || '', place: x.place || 0, sentAt: x.sentAt || 0 }));
      res.json({ win: wins[0] || null, wins }); return;
    }
    if (a === 'claim') {
      if (!gzBudget('read')) { res.json({ paused: true }); return; }
      const P = await gzPlayer(b.pid, b.key); if (P.bad) { res.status(403).json({ err: 'player' }); return; }
      let tok; try { tok = await getAuth().verifyIdToken(String(b.idToken || '')); } catch (e) { res.status(401).json({ err: 'signin' }); return; }
      if (!tok.email || !tok.email_verified) { res.status(401).json({ err: 'signin' }); return; }
      const mob = String(b.phone || '').replace(/\D/g, '').slice(-10);
      if (b.phone && !/^[6-9]\d{9}$/.test(mob)) { res.status(400).json({ err: 'phone' }); return; }
      const email = String(b.email || tok.email).trim().slice(0, 120);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { res.status(400).json({ err: 'email' }); return; }
      const month = gzDay().slice(0, 7), wid = String(b.wk || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 40);
      const prev = await db().collection('gzwin').where('cuid', '==', tok.uid).limit(20).get();
      if (prev.docs.some((d) => d.get('cmonth') === month && d.id !== wid)) { res.json({ err: 'limit' }); return; }
      const ref = db().doc(`gzwin/${wid}`);
      const r = await db().runTransaction(async (tx) => {
        const s = await tx.get(ref); if (!s.exists) return 'none';
        const x = s.data(); if (x.pid !== b.pid) return 'notyou';
        if (x.st !== 'open') return x.st === 'claimed' || x.st === 'sent' ? 'done' : 'closed';
        if ((x.exp || 0) < Date.now()) return 'closed';
        tx.update(ref, { st: 'claimed', cuid: tok.uid, cemail: email, cphone: tok.phone_number || '', cmob: mob ? '+91' + mob : '', cgemail: tok.email, cmonth: month, cAt: Date.now(), exp: FieldValue.delete() });
        tx.set(P.ref, { uid: tok.uid }, { merge: true });
        return 'ok';
      });
      res.json(r === 'ok' ? { ok: true } : { err: r }); return;
    }
    res.status(400).json({ err: 'action' });
  } catch (e) { logger.error('gz', e); res.status(500).json({ err: 'server' }); }
});
// The Winners' Platform (Features and Prize Junction) shows Game Zone winners automatically: site/gzchamps
async function gzChamp(fs, wk, e) {
  const ref = fs.doc('site/gzchamps');
  await fs.runTransaction(async (tx) => {
    const s = await tx.get(ref); let list = ((s.exists && s.get('list')) || []).filter((x) => x && x.wk !== wk);
    if (e) list.push({ wk, n: String(e.n || 'Player').slice(0, 18), p: +e.p || 0, prize: String(e.prize || '').slice(0, 80), t: String(e.t || '').slice(0, 60), pl: +e.pl || 0, at: e.at || Date.now() });
    list.sort((a, b) => (b.at || 0) - (a.at || 0) || (a.pl || 0) - (b.pl || 0)); tx.set(ref, { list: list.slice(0, 15), at: Date.now() });
  });
}
async function gzNotify(uid, title) {
  if (!uid) return;
  try { await pushTo(uid, { en: `🏆 You won ${title}!`, kn: `🏆 ನೀವು ${title} ಗೆದ್ದಿದ್ದೀರಿ!` }, { en: 'Open BLR Metro to claim your prize within 7 days.', kn: '7 ದಿನಗಳಲ್ಲಿ ಬಹುಮಾನ ಪಡೆಯಲು BLR Metro ತೆರೆಯಿರಿ.' }, 'prize', 'zone'); } catch (e) {}
}
// Called from the hourly job: pick last week's No. 1 and each finished contest's winners; pass unclaimed prizes on after 7 days.
// One-time clean-up: names chosen before names became unique. Each name keeps one owner (whoever reserved it, otherwise the
// earliest player); anyone else with the same name becomes "Player 1234" on the boards and is asked in the app to choose a new name.
async function gzNameMig(fs) {
  const flag = fs.doc('site/gzNameMig2'); if ((await flag.get()).exists) return;
  const all = await fs.collection('gzp').get(), groups = {};
  for (const d of all.docs) { const nm = d.get('name'); const k = gzNameKey(nm); if (!k || nm === 'Player') continue; (groups[k] = groups[k] || []).push(d); }
  for (const [k, docs] of Object.entries(groups)) {
    const res = await fs.doc(`gzn/${k}`).get();
    docs.sort((a, b) => (a.get('at') || 0) - (b.get('at') || 0));
    let owner = res.exists ? res.get('pid') : null;
    if (!owner) for (const d of docs) { const o = await fs.doc(`gzn/${gzOldKey(d.get('name'))}`).get(); if (o.exists && o.get('pid') === d.id) { owner = d.id; break; } }
    if (!owner) owner = docs[0].id;
    if (!res.exists) await fs.doc(`gzn/${k}`).set({ pid: owner, name: (docs.find((d) => d.id === owner) || docs[0]).get('name'), at: Date.now() });
    for (const d of docs) {
      if (d.id === owner) { if (d.get('nk') !== k) await d.ref.update({ nk: k }); continue; }
      const tmp = `Player ${d.id.slice(0, 4)}`;
      await d.ref.update({ name: tmp, nk: '', renamed: true });
      try { const c = fs.doc(`gzc/${d.id}`); if ((await c.get()).exists) await c.update({ name: tmp }); } catch (e) {}
    }
  }
  await flag.set({ at: Date.now() });
}
async function gzWeekly(fs, now) {
  try { await gzNameMig(fs); } catch (e) { logger.warn('gz name mig', e.message || e); }
  const prev = gzWeek(now - 7 * 864e5), ref = fs.doc(`gzwin/${prev.key}`);
  let prize = '';
  try { const sp = await fs.doc('site/prize').get(); const g = sp.exists && sp.get('gz'); if (g && g.on !== false) prize = String(g.prize || '').slice(0, 80); } catch (e) {}
  if (!(await ref.get()).exists) {
    const top = await fs.collection('gzp').where('wkpts', '>=', prev.idx * 1e7 + 1).where('wkpts', '<', (prev.idx + 1) * 1e7).orderBy('wkpts', 'desc').limit(6).get();
    const cand = top.docs.filter((d) => !d.get('ban')).map((d) => ({ pid: d.id, name: d.get('name') || 'Player', pts: d.get('wkpts') - prev.idx * 1e7, uid: d.get('uid') || '' }));
    if (!cand.length || !prize) await ref.set({ wk: prev.key, st: 'none', at: now, ...(cand.length ? { name: cand[0].name, pts: cand[0].pts } : {}) });
    else {
      const c = cand[0];
      await ref.set({ wk: prev.key, title: 'the Game Zone weekly challenge', cand: cand.map(({ pid, name, pts }) => ({ pid, name, pts })), i: 0, pid: c.pid, champ: c.pid, name: c.name, pts: c.pts, st: 'open', exp: now + GZ_CLAIM_DAYS * 864e5, prize, place: 1, at: now });
      await gzChamp(fs, prev.key, { n: c.name, p: c.pts, prize, pl: 1, at: now });
      await gzNotify(c.uid, 'this week’s Game Zone');
    }
  }
  // finished game contests
  for (const c of (await gzContests(true))) {
    if (c.end > now || c.end < now - 30 * 864e5 || !c.prizes.length) continue;
    const mref = fs.doc(`gzwin/c-${c.id}`);
    if ((await mref.get()).exists) continue;
    const f = `c_${c.id}`, n = c.prizes.length;
    const top = await fs.collection('gzc').where(f, '>', 0).orderBy(f, 'desc').limit(n + 6).get();
    const cand = [];
    for (const d of top.docs) { const pl = await fs.doc(`gzp/${d.id}`).get(); if (pl.exists && pl.get('ban')) continue; cand.push({ pid: d.id, name: d.get('name') || 'Player', pts: gzScore(d.get(f)), uid: (pl.exists && pl.get('uid')) || '' }); }
    const places = cand.slice(0, n).map((x, k) => ({ ...x, place: k + 1 }));
    await mref.set({ kind: 'meta', st: 'none', cid: c.id, title: c.title, game: c.game, games: c.games, end: c.end, cand: cand.map(({ pid, name, pts }) => ({ pid, name, pts })), next: places.length, places: places.map(({ pid, name, pts, place }) => ({ pid, name, pts, place })), at: now });
    for (const x of places) {
      const id = `c-${c.id}-${x.place}`;
      await fs.doc(`gzwin/${id}`).set({ wk: gzDay(c.end), cid: c.id, title: c.title, place: x.place, pid: x.pid, champ: x.pid, name: x.name, pts: x.pts, st: 'open', exp: now + GZ_CLAIM_DAYS * 864e5, prize: c.prizes[x.place - 1], at: now });
      await gzChamp(fs, id, { n: x.name, p: x.pts, prize: c.prizes[x.place - 1], t: c.title, pl: x.place, at: now });
      await gzNotify(x.uid, c.title);
    }
  }
  // unclaimed or disqualified prizes
  const late = await fs.collection('gzwin').where('exp', '<', now).limit(10).get();
  for (const d of late.docs) {
    const x = d.data(); if (x.st !== 'open') { await d.ref.update({ exp: FieldValue.delete() }); continue; }
    const skipped = (x.skipped || []).concat([{ pid: x.pid, name: x.name, pts: x.pts }]);
    let c = null, i = 0;
    if (x.cid) {
      // contests: the next player after everyone already offered a prize in this contest
      const mref = fs.doc(`gzwin/c-${x.cid}`);
      c = await fs.runTransaction(async (tx) => {
        const m = await tx.get(mref); if (!m.exists) return null;
        const M = m.data(), k = M.next || 0, nx = (M.cand || [])[k];
        if (!nx || k >= (M.places || []).length + 3) return null;
        tx.update(mref, { next: k + 1 }); return nx;
      });
    } else { i = (x.i || 0) + 1; c = (x.cand || [])[i] && i < 3 ? x.cand[i] : null; }
    if (c) await d.ref.update({ ...(x.cid ? {} : { i }), pid: c.pid, name: c.name, pts: c.pts, exp: now + GZ_CLAIM_DAYS * 864e5, skipped, dq: FieldValue.delete() });
    else await d.ref.update({ st: 'lapsed', exp: FieldValue.delete(), skipped, dq: FieldValue.delete() });
    // a disqualified champion is replaced on the Winners' Platform by the next player (an unclaimed prize doesn't change who won)
    if (x.dq && x.champ === x.pid) {
      await gzChamp(fs, d.id, c ? { n: c.name, p: c.pts, prize: x.prize || '', t: x.cid ? x.title : '', pl: x.place || 1 } : null);
      await d.ref.update({ champ: c ? c.pid : '' });
    }
  }
}
