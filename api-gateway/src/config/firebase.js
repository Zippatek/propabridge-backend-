const admin = require('firebase-admin');
require('dotenv').config();

// Prepare service account from environment variables
// Note: In production, use secret management or a JSON file.
// For this scaffolding, we expect base64 encoded or individual vars.
const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
    ? JSON.parse(Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT, 'base64').toString())
    : {
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    };

if (serviceAccount.projectId) {
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        storageBucket: process.env.FIREBASE_STORAGE_BUCKET || `${serviceAccount.projectId}.appspot.com`
    });
    console.log('Firebase Admin initialized');
} else {
    console.warn('Firebase Admin details missing from .env');
}

const auth = admin.auth();
const db = admin.firestore(); // Firestore instance 
const storage = admin.storage(); // Cloud Storage instance

module.exports = { admin, auth, db, storage };
