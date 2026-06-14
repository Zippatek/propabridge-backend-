/**
 * Normalize blog body content for the consumer site (expects HTML).
 * Admin posts may save plain text; legacy seeds already store HTML.
 */

function escapeHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function looksLikeHtml(text) {
    return /<\s*(p|h[1-6]|ul|ol|li|div|br|em|strong|blockquote|span)\b/i.test(text);
}

function blockToHtml(block) {
    const trimmed = block.trim();
    if (!trimmed) return '';

    const lines = trimmed.split(/\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return '';

    const isBulletBlock = lines.every((l) => /^[\u2022•\-*]\s+/.test(l));
    if (isBulletBlock) {
        const items = lines.map((l) =>
            `<li>${escapeHtml(l.replace(/^[\u2022•\-*]\s+/, ''))}</li>`
        );
        return `<ul>${items.join('')}</ul>`;
    }

    const isNumberedBlock = lines.every((l) => /^\d+\.\s+/.test(l));
    if (isNumberedBlock) {
        const items = lines.map((l) =>
            `<li>${escapeHtml(l.replace(/^\d+\.\s+/, ''))}</li>`
        );
        return `<ol>${items.join('')}</ol>`;
    }

    if (lines.length === 1 && trimmed.length <= 120 && !/[.!?]$/.test(trimmed)) {
        return `<h3>${escapeHtml(trimmed)}</h3>`;
    }

    return `<p>${escapeHtml(trimmed).replace(/\n/g, '<br>')}</p>`;
}

/**
 * @param {string|null|undefined} content
 * @returns {string|null}
 */
function normalizeBlogContentHtml(content) {
    if (content == null || content === '') return content ?? null;
    const text = String(content);
    if (!text.trim()) return text;
    if (looksLikeHtml(text)) return text;

    return text
        .replace(/\r\n/g, '\n')
        .split(/\n{2,}/)
        .map(blockToHtml)
        .filter(Boolean)
        .join('');
}

module.exports = {
    normalizeBlogContentHtml,
    looksLikeHtml,
};
