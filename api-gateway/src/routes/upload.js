const express = require('express');
const router = express.Router();
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { Storage } = require('@google-cloud/storage');
const { verifyFirebaseToken } = require('../middleware/auth');

// Multer configured to store files in memory
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB limit
    }
});

// Prefer the same GCS credentials path as listing/avatar uploads.
// Firebase Admin storage is often unavailable in Cloud Run (health: firebase DISCONNECTED).
const storageConfig = {
    projectId: process.env.FIREBASE_PROJECT_ID,
    credentials: {
        client_email: process.env.FIREBASE_CLIENT_EMAIL,
        private_key: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    },
};

const gcs =
    storageConfig.projectId && storageConfig.credentials.client_email
        ? new Storage(storageConfig)
        : new Storage();

const bucketName = process.env.GCS_BUCKET || 'propabridge-listings-us';

/**
 * POST /upload
 * Uploads a KYC / identity document to GCS (private) and returns a signed URL.
 * Auth: Bearer JWT (dashboard proxy) or Firebase id-token (legacy).
 */
router.post('/', verifyFirebaseToken, upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'No file uploaded.' });
        }

        const uid = req.user?.uid || req.user?.id;
        if (!uid) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const originalName = req.file.originalname || 'document';
        const extension = (originalName.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
        const fileName = `kyc/${uid}/${uuidv4()}.${extension}`;
        const file = gcs.bucket(bucketName).file(fileName);

        await file.save(req.file.buffer, {
            metadata: {
                contentType: req.file.mimetype || 'application/octet-stream',
                cacheControl: 'private, max-age=0',
            },
            resumable: false,
            public: false,
        });

        // Signed URL for admin review / user confirmation (7 days).
        const [signedUrl] = await file.getSignedUrl({
            action: 'read',
            expires: Date.now() + 7 * 24 * 60 * 60 * 1000,
        });

        res.status(200).json({
            success: true,
            message: 'File uploaded successfully',
            document_url: signedUrl,
            file_path: fileName,
        });
    } catch (error) {
        console.error('File Upload Error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to upload file.' });
    }
});

module.exports = router;
