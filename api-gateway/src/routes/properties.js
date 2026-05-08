/**
 * Canonical property utility routes (admin-auth).
 * Mounted at /properties — used by agency dashboard proxy after AI rewrite, etc.
 */
const express = require('express')
const router = express.Router()
const { pool } = require('../config/database')

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token'

const requireAdmin = (req, res, next) => {
  if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized — admin token required' })
  }
  next()
}

/**
 * POST /properties/:id/embed
 * Placeholder until vector embeddings + storage exist. Stops 404 noise from dashboards.
 */
router.post('/:id/embed', requireAdmin, async (req, res) => {
  try {
    const id = req.params.id == null ? '' : String(req.params.id).trim()
    if (!id) return res.status(400).json({ success: false, error: 'Property id required' })

    const { rows } = await pool.query(
      `SELECT id FROM properties WHERE id::text = $1 LIMIT 1`,
      [id],
    )
    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Listing not found' })
    }

    return res.status(200).json({
      success: true,
      message: 'Embedding refresh acknowledged (vector index not configured).',
      skipped: true,
    })
  } catch (err) {
    console.error('[POST /properties/:id/embed]', err)
    return res.status(500).json({ success: false, error: err.message })
  }
})

module.exports = router
