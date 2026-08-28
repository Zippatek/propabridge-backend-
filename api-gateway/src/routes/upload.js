const express = require('express');
const router = express.Router();
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { verifyFirebaseToken } = require('../middleware/auth');
const { putObject, signedGetUrl, listingsBucket } = require('../services/media/objectStore');

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024,
    },
});

/**
 * POST /upload
 * Uploads a KYC / identity document (private) and returns a signed URL.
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

        await putObject({
            key: fileName,
            buffer: req.file.buffer,
            contentType: req.file.mimetype || 'application/octet-stream',
            cacheControl: 'private, max-age=0',
            isPublic: false,
        });

        let documentUrl;
        try {
            documentUrl = await signedGetUrl(fileName, 7 * 24 * 60 * 60);
        } catch (err) {
            console.error('[upload] signed URL failed:', err.message);
            documentUrl = `s3://${listingsBucket()}/${fileName}`;
        }

        res.status(200).json({
            success: true,
            message: 'File uploaded successfully',
            document_url: documentUrl,
            file_path: fileName,
        });
    } catch (error) {
        console.error('File Upload Error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to upload file.' });
    }
});

module.exports = router;
