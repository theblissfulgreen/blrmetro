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

// Someone liked you (their name stays hidden until it is a match).
exports.notifyLike = onDocumentCreated({ document: 'likes/{id}', region: REGION }, async (event) => {
  const l = event.data && event.data.data();
  if (!l || !l.to) return;
  await pushTo(l.to, 'Someone liked you 💜', 'Open Life on a Metro to see who’s riding near you.');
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
