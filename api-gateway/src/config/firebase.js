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

let auth, db, storage;

if (serviceAccount.projectId) {
    try {
        admin.initializeApp({
            credential: admin.credential.cert(serviceAccount),
            storageBucket: process.env.FIREBASE_STORAGE_BUCKET || `${serviceAccount.projectId}.appspot.com`
        });
        console.log('Firebase Admin initialized');
        
        auth = admin.auth();
        db = admin.firestore();
        storage = admin.storage();
    } catch (e) {
        console.error('Firebase initialization failed:', e.message);
    }
} else {
    console.warn('Firebase Admin details missing from .env - Firebase features will be disabled.');
}

module.exports = { admin, auth, db, storage };

