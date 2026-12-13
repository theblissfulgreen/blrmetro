/* BLR Metro server code (runs on Google's side, region asia-south1). */
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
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

// Send a phone notification to everyone signed in as this person (removes dead tokens).
async function pushTo(uid, title, body) {
  const ref = db().doc(`tokens/${uid}`);
  const snap = await ref.get();
  const tokens = (snap.exists && snap.get('t')) || [];
  if (!tokens.length) return;
  const res = await getMessaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
    data: { open: 'buddy' },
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
      let extra = `you now get ${hopLimit(refs)} hops a day.`;
      if (refs === 7) extra = 'you’ve unlocked ⏮ Missed Stop – bring back profiles you skipped.';
      if (refs === 12) extra = 'you now get 20 hops a day!';
      await pushTo(by, 'Your invite worked! 🎟', `${n} joined with your code – ${extra}`);
      const badge = badgeOf(refs);
      if (badge && badge !== badgeOf(refs - 1)) {
        await fs.doc(`profiles/${by}`).set({ badge, at: Date.now() }, { merge: true });
        await pushTo(by, `You’re now a ${BADGE_TXT[badge]} Rider!`, `Thanks for bringing ${refs} riders to Life on a Metro. Your badge now shows on your profile.`);
      }
    }
  }
  if (!likedBack) await pushTo(l.to, 'Someone liked you 💜', 'Open Life on a Metro to see who’s riding near you.');
});

// It's a match: tell both people.
exports.notifyMatch = onDocumentCreated({ document: 'matches/{mid}', region: REGION }, async (event) => {
  const m = event.data && event.data.data();
  if (!m || !Array.isArray(m.u) || m.u.length !== 2) return;
  const [a, b] = m.u;
  const [na, nb] = await Promise.all([nameOf(a), nameOf(b)]);
  await Promise.all([
    pushTo(a, 'It’s a match! 🎉', `You and ${nb} both hopped on. Say hi!`),
    pushTo(b, 'It’s a match! 🎉', `You and ${na} both hopped on. Say hi!`),
  ]);
});

// New chat message, or a screenshot of the chat.
exports.notifyMessage = onDocumentCreated({ document: 'matches/{mid}/msgs/{id}', region: REGION }, async (event) => {
  const q = event.data && event.data.data();
  if (!q || !q.by) return;
  const m = await db().doc(`matches/${event.params.mid}`).get();
  const u = (m.exists && m.get('u')) || [];
  const other = u.find((x) => x !== q.by);
  if (!other || m.get('closed')) return;
  const n = await nameOf(q.by);
  if (q.sys === 'shot') return pushTo(other, '📸 Screenshot taken', `${n} took a screenshot of your chat.`);
  if (q.sys === 'pshot') return pushTo(other, '📸 Screenshot taken', `${n} took a screenshot of your profile photo.`);
  const text = String(q.tx || '');
  await pushTo(other, `💬 ${n}`, q.once ? 'Sent you a message that disappears after you read it.' : (text.length > 120 ? text.slice(0, 117) + '…' : text));
});

// Someone took a screenshot of your profile.
exports.notifyProfileShot = onDocumentCreated({ document: 'shots/{id}', region: REGION }, async (event) => {
  const s = event.data && event.data.data();
  if (!s || !s.about || !s.by) return;
  const n = await nameOf(s.by);
  await pushTo(s.about, '📸 Screenshot taken', `${n} took a screenshot of your profile.`);
});
