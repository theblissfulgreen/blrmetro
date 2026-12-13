/* BLR Metro server code (runs on Google's side, region asia-south1). */
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

initializeApp();
const REGION = 'asia-south1';
const HIDE_AFTER = 3; // different people reporting the same profile (retry deploy)

// When a profile is reported by 3 different people, hide it until the admin reviews it.
exports.autoHideOnReports = onDocumentCreated({ document: 'reports/{id}', region: REGION }, async (event) => {
  const r = event.data && event.data.data();
  if (!r || !r.about) return;
  const db = getFirestore();
  const snap = await db.collection('reports').where('about', '==', r.about).get();
  const people = new Set(snap.docs.map((d) => d.get('by')));
  if (people.size >= HIDE_AFTER) {
    const now = Date.now();
    await db.doc(`profiles/${r.about}`).set({ hidden: true, hiddenAt: now, at: now }, { merge: true });
  }
});
