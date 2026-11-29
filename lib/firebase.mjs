// Firebase Admin, initialised once per function instance.
// Production: FIREBASE_SERVICE_ACCOUNT holds the service account JSON (Netlify env var, never in code).
// Local: FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST point the SDK at the emulators.
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

function init() {
  if (getApps().length) return getApps()[0];
  const projectId = process.env.FIREBASE_PROJECT_ID || 'demo-agent-room';
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    return initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)), projectId });
  }
  return initializeApp({ projectId });
}

const app = init();
export const db = getFirestore(app);
export const auth = getAuth(app);
export { FieldValue };
