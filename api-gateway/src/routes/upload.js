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

/**
 * Prefer ADC on Cloud Run (compute SA). Optional Firebase SA key env vars are
 * only used when BOTH client_email and private_key are present — otherwise
 * getSignedUrl falls back to IAM signBlob and needs Token Creator on the SA.
 */
function createGcsClient() {
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');
    const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT;

    if (clientEmail && privateKey) {
        return new Storage({
            projectId,
            credentials: { client_email: clientEmail, private_key: privateKey },
        });
    }
    return new Storage();
}

const gcs = createGcsClient();
const bucketName = process.env.GCS_BUCKET || 'propabridge-listings-us';

/**
 * Build a readable URL for admin/user confirmation.
 * Prefer V4 signed URL; if IAM signBlob is unavailable, still return a durable
 * gs:// URI so the upload itself never 500s after a successful GCS write.
 */
async function buildDocumentUrl(file, fileName) {
    try {
        const [signedUrl] = await file.getSignedUrl({
            action: 'read',
            expires: Date.now() + 7 * 24 * 60 * 60 * 1000,
            version: 'v4',
        });
        return signedUrl;
    } catch (err) {
        console.error(
            '[upload] getSignedUrl failed (need iam.serviceAccounts.signBlob or a private key):',
            err.message,
        );
        return `gs://${bucketName}/${fileName}`;
    }
}

const { uploadMediaFile } = require('../services/media/storageAdapter');

/**
 * POST /upload
 * Uploads a KYC / identity document via storageAdapter (GCS with local fallback) and returns the URL.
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
        const isImage = (req.file.mimetype || '').startsWith('image/');

        const uploaded = await uploadMediaFile({
            buffer: req.file.buffer,
            mimetype: req.file.mimetype || 'application/octet-stream',
            originalname: originalName,
            folder: `kyc/${uid}`,
            optimize: isImage,
        });

        res.status(200).json({
            success: true,
            message: 'File uploaded successfully',
            document_url: uploaded.url,
            file_path: uploaded.path,
        });
    } catch (error) {
        console.error('File Upload Error:', error.message);
        res.status(500).json({ success: false, error: error.message || 'Failed to upload file.' });
    }
});

module.exports = router;
