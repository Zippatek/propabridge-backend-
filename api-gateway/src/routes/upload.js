<<<<<<< HEAD
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { storage } = require('../config/firebase');
const { verifyFirebaseToken } = require('../middleware/auth');

// Multer configured to store files in memory
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB limit
    }
});

// Route: POST /upload
// Description: Uploads a document to Firebase Cloud Storage and returns a public/signed URL.
router.post('/', verifyFirebaseToken, upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'No file uploaded.' });
        }

        const bucket = storage.bucket();
        const { uid } = req.user;
        const originalName = req.file.originalname;
        const extension = originalName.split('.').pop();
        const fileName = `uploads/${uid}/${uuidv4()}.${extension}`;

        const file = bucket.file(fileName);

        // Upload the file buffer to Cloud Storage
        await file.save(req.file.buffer, {
            metadata: {
                contentType: req.file.mimetype,
            },
            public: false // Keeping private by default, we'll generate a signed URL
        });

        // Generate a signed URL that expires in 7 days
        const [signedUrl] = await file.getSignedUrl({
            action: 'read',
            expires: Date.now() + 7 * 24 * 60 * 60 * 1000 // 7 days into the future
        });

        res.status(200).json({
            success: true,
            message: 'File uploaded successfully',
            document_url: signedUrl,
            file_path: fileName
        });
    } catch (error) {
        console.error('File Upload Error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to upload file.' });
    }
});

module.exports = router;
=======
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { storage } = require('../config/firebase');

// Multer configured to store files in memory
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB limit
    }
});

// Route: POST /upload
// Description: Uploads a document to Firebase Cloud Storage and returns a public/signed URL.
router.post('/', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'No file uploaded.' });
        }

        const bucket = storage.bucket();
        const { uid } = req.user;
        const originalName = req.file.originalname;
        const extension = originalName.split('.').pop();
        const fileName = `uploads/${uid}/${uuidv4()}.${extension}`;

        const file = bucket.file(fileName);

        // Upload the file buffer to Cloud Storage
        await file.save(req.file.buffer, {
            metadata: {
                contentType: req.file.mimetype,
            },
            public: false // Keeping private by default, we'll generate a signed URL
        });

        // Generate a signed URL that expires in 7 days
        const [signedUrl] = await file.getSignedUrl({
            action: 'read',
            expires: Date.now() + 7 * 24 * 60 * 60 * 1000 // 7 days into the future
        });

        res.status(200).json({
            success: true,
            message: 'File uploaded successfully',
            document_url: signedUrl,
            file_path: fileName
        });
    } catch (error) {
        console.error('File Upload Error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to upload file.' });
    }
});

module.exports = router;
>>>>>>> 5f34aa1256d753a50aae57bb9a1b434882c3885e
