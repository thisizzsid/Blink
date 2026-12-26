import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';

const firebaseConfig = {
  apiKey: 'AIzaSyBE47tsov6KdGBoEqjutz970NUkf632t60',
  authDomain: 'blink-50ee5.firebaseapp.com',
  projectId: 'blink-50ee5',
  storageBucket: 'blink-50ee5.firebasestorage.app',
  messagingSenderId: '224975930141',
  appId: '1:224975930141:web:b45ef56b19fcef1ed257f4'
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
