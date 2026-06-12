/**
 * PROPABRIDGE ? Google Sheets sync for admin property exports.
 *
 * Env:
 *   GOOGLE_SHEETS_SPREADSHEET_ID ? default: Propabridge "Property listings" sheet
 *   GOOGLE_SHEETS_TAB_NAME         ? default: Sheet1
 *   GOOGLE_APPLICATION_CREDENTIALS ? service account JSON (local / explicit)
 *
 * Share the spreadsheet with the service account email as Editor.
 */

const DEFAULT_SPREADSHEET_ID = '1Y2w6zKxtZ-rTQnVEkM0wsaZ58VRomn3l1DRwnGNw6RQ';
const SPREADSHEET_ID = process.env.GOOGLE_SHEETS_SPREADSHEET_ID || DEFAULT_SPREADSHEET_ID;
const TAB_NAME = process.env.GOOGLE_SHEETS_TAB_NAME || 'Sheet1';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

let sheetsClient = null;
let sheetsAvailable = false;

function getSheetsClient() {
    if (sheetsClient) return sheetsClient;

    try {
        const { google } = require('googleapis');
        const fs = require('fs');

        let auth = null;

        if (process.env.GOOGLE_APPLICATION_CREDENTIALS
            && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
            auth = new google.auth.GoogleAuth({
                keyFile: process.env.GOOGLE_APPLICATION_CREDENTIALS,
                scopes: [SHEETS_SCOPE],
            });
        } else {
            auth = new google.auth.GoogleAuth({
                scopes: [SHEETS_SCOPE],
            });
        }

        sheetsClient = google.sheets({ version: 'v4', auth });
        sheetsAvailable = true;
        console.log('? Google Sheets client ready');
        return sheetsClient;
    } catch (err) {
        console.warn(`??  Google Sheets not available: ${err.message}`);
        sheetsAvailable = false;
        return null;
    }
}

const EXPORT_HEADERS = [
    'Property ID',
    'Title',
    'Developer',
    'City',
    'Neighborhood',
    'Status',
    'Listing Type',
    'Property Type',
    'Price (NGN)',
    'Slug',
    'Duplicate Slug',
    'Agency',
    'Updated At',
];

function formatPriceCell(price) {
    if (price == null || price === '') return '';
    const n = Number(price);
    return Number.isFinite(n) ? String(n) : String(price);
}

function formatDateCell(iso) {
    if (!iso) return '';
    try {
        return new Date(iso).toISOString().slice(0, 19).replace('T', ' ');
    } catch {
        return String(iso);
    }
}

/**
 * @param {Array<Record<string, unknown>>} rows ? listing rows from DB
 * @returns {Promise<{ rows_written: number, spreadsheet_url: string, tab_name: string }>}
 */
async function syncListingsToSheet(rows) {
    const sheets = getSheetsClient();
    if (!sheets) {
        throw new Error(
            'Google Sheets is not configured. Set GOOGLE_APPLICATION_CREDENTIALS (or use Cloud Run service account) '
            + 'and share the spreadsheet with that service account as Editor.',
        );
    }

    const values = [
        EXPORT_HEADERS,
        ...rows.map((r) => [
            String(r.id ?? ''),
            String(r.title ?? ''),
            String(r.developer_name ?? ''),
            String(r.city ?? ''),
            String(r.neighborhood ?? ''),
            String(r.verification_status ?? ''),
            String(r.listing_type ?? ''),
            String(r.property_type ?? ''),
            formatPriceCell(r.price),
            String(r.slug ?? ''),
            r.duplicate_slug ? 'yes' : '',
            String(r.agency_name ?? ''),
            formatDateCell(r.updated_at),
        ]),
    ];

    const escapedTab = TAB_NAME.replace(/'/g, "''");
    const rangePrefix = /^[A-Za-z0-9_]+$/.test(TAB_NAME) ? TAB_NAME : `'${escapedTab}'`;

    await sheets.spreadsheets.values.clear({
        spreadsheetId: SPREADSHEET_ID,
        range: `${rangePrefix}!A:Z`,
    });

    await sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range: `${rangePrefix}!A1`,
        valueInputOption: 'USER_ENTERED',
        requestBody: { values },
    });

    return {
        rows_written: Math.max(0, values.length - 1),
        spreadsheet_url: `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit`,
        tab_name: TAB_NAME,
        spreadsheet_id: SPREADSHEET_ID,
    };
}

function isSheetsAvailable() {
    getSheetsClient();
    return sheetsAvailable;
}

module.exports = {
    syncListingsToSheet,
    isSheetsAvailable,
    SPREADSHEET_ID,
    TAB_NAME,
    EXPORT_HEADERS,
};
