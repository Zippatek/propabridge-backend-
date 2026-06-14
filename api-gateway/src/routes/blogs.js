const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { resolveBlogCoverUrl } = require('../services/media/blogCover');
const { normalizeBlogContentHtml } = require('../services/media/blogContent');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

const verifyAdmin = (req, res, next) => {
    const t = req.headers['x-admin-token'];
    if (!t || t !== ADMIN_TOKEN) {
        return res.status(403).json({ success: false, message: 'Admin token required' });
    }
    next();
};

function rowToBlog(r) {
    return {
        id: r.id,
        slug: r.slug,
        title: r.title,
        category: r.category,
        excerpt: r.excerpt,
        content_html: normalizeBlogContentHtml(r.content_html),
        cover_image: resolveBlogCoverUrl(r.slug, r.cover_image),
        author_name: r.author_name,
        author_image: r.author_image,
        published: r.published,
        published_at: r.published_at,
        created_at: r.created_at,
        updated_at: r.updated_at,
    };
}

// GET /blogs — public list
router.get('/', async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit) || 50, 200);
        const includeUnpublished = req.headers['x-admin-token'] === ADMIN_TOKEN;
        const where = includeUnpublished ? '' : 'WHERE published = TRUE';
        const { rows } = await pool.query(
            `SELECT * FROM blogs ${where} ORDER BY published_at DESC NULLS LAST, created_at DESC LIMIT $1`,
            [limit]
        );
        res.json({ success: true, count: rows.length, data: rows.map(rowToBlog) });
    } catch (err) {
        console.error('GET /blogs error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// GET /blogs/:slug — public detail (slug or UUID)
router.get('/:slug', async (req, res) => {
    try {
        const { slug } = req.params;
        const { rows } = await pool.query(
            `SELECT * FROM blogs WHERE slug = $1 OR id::text = $1 LIMIT 1`,
            [slug]
        );
        if (!rows.length) return res.status(404).json({ success: false, error: 'Not found' });
        res.json({ success: true, data: rowToBlog(rows[0]) });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /blogs — admin
router.post('/', verifyAdmin, async (req, res) => {
    try {
        const {
            slug, title, category, excerpt, content_html, cover_image,
            author_name, author_image, published,
        } = req.body || {};
        if (!slug || !title) {
            return res.status(400).json({ success: false, error: 'slug and title are required' });
        }
        const normalizedHtml = normalizeBlogContentHtml(content_html);
        const { rows } = await pool.query(
            `INSERT INTO blogs (slug, title, category, excerpt, content_html, cover_image, author_name, author_image, published)
             VALUES ($1,$2,COALESCE($3,'GUIDE'),$4,$5,$6,COALESCE($7,'PROPABRIDGE TEAM'),$8,COALESCE($9,TRUE))
             RETURNING *`,
            [slug, title, category, excerpt, normalizedHtml, cover_image, author_name, author_image, published]
        );
        res.status(201).json({ success: true, data: rowToBlog(rows[0]) });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ success: false, error: 'Slug already exists' });
        }
        console.error('POST /blogs error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// PATCH /blogs/:id — admin
router.patch('/:id', verifyAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const fields = ['slug','title','category','excerpt','content_html','cover_image','author_name','author_image','published'];
        const sets = [];
        const vals = [];
        let i = 1;
        for (const f of fields) {
            if (f in req.body) {
                sets.push(`${f} = $${i++}`);
                vals.push(f === 'content_html' ? normalizeBlogContentHtml(req.body[f]) : req.body[f]);
            }
        }
        if (!sets.length) return res.status(400).json({ success: false, error: 'No fields to update' });
        sets.push(`updated_at = CURRENT_TIMESTAMP`);
        vals.push(id);
        const { rows } = await pool.query(
            `UPDATE blogs SET ${sets.join(', ')} WHERE id::text = $${i} OR slug = $${i} RETURNING *`,
            vals
        );
        if (!rows.length) return res.status(404).json({ success: false, error: 'Not found' });
        res.json({ success: true, data: rowToBlog(rows[0]) });
    } catch (err) {
        console.error('PATCH /blogs error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// DELETE /blogs/:id — admin
router.delete('/:id', verifyAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { rowCount } = await pool.query(
            `DELETE FROM blogs WHERE id::text = $1 OR slug = $1`,
            [id]
        );
        if (!rowCount) return res.status(404).json({ success: false, error: 'Not found' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;
