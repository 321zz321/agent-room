// Bundled into public/vendor/firebase.js by `npm run build` (esbuild), so the site needs no CDN.
export { initializeApp } from 'firebase/app';
export {
  getAuth, connectAuthEmulator, GoogleAuthProvider, signInWithPopup, signInWithRedirect, signInWithCredential, onAuthStateChanged, signOut, getIdToken,
  sendSignInLinkToEmail, isSignInWithEmailLink, signInWithEmailLink,
} from 'firebase/auth';
export {
  getFirestore, connectFirestoreEmulator, doc, collection, query, where, orderBy, limit, onSnapshot,
  setDoc, deleteDoc, addDoc, getDocs, getDoc,
} from 'firebase/firestore';
