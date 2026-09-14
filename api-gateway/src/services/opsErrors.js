'use strict';

const { CloudWatchLogsClient, FilterLogEventsCommand } = require('@aws-sdk/client-cloudwatch-logs');

const LOG_GROUPS = {
  'api-gateway': '/propabridge/prod/api-gateway',
  adk: '/propabridge/prod/adk',
  web: '/propabridge/prod/web',
  dashboard: '/propabridge/prod/dashboard',
};

function maskOpsText(text) {
  if (!text) return '';
  return String(text)
    .replace(/(\+?234)\d{6}(\d{4})/g, '$1******$2')
    .replace(/whatsapp:\+\d+(\d{4})/gi, 'whatsapp:+***$1')
    .replace(/\bAC[a-f0-9]{32}\b/gi, '[sid]')
    .replace(/\b(?:sk_live_|sk_test_|Bearer )[A-Za-z0-9._\-]{8,}\b/g, '[secret]')
    .replace(/\n/g, ' ')
    .trim()
    .slice(0, 480);
}

function levelFromMessage(msg) {
  const upper = String(msg).toUpperCase();
  if (upper.includes('ERROR') || upper.includes('TRACEBACK') || msg.includes(' 500 ') || msg.includes(' 504 ')) {
    return 'ERROR';
  }
  if (upper.includes('WARNING') || msg.includes(' 429 ')) {
    return 'WARNING';
  }
  return 'INFO';
}

function windowMs(window) {
  const w = String(window || '1h').toLowerCase();
  if (w === '24h' || w === '24' || w === 'day') return 24 * 60 * 60 * 1000;
  return 60 * 60 * 1000;
}

async function fetchOpsErrors({ window = '1h', limit = 80 } = {}) {
  const client = new CloudWatchLogsClient({ region: process.env.AWS_REGION || 'us-east-1' });
  const startTime = Date.now() - windowMs(window);
  const cap = Math.max(1, Math.min(Number(limit) || 80, 200));
  const perGroup = Math.max(8, Math.min(40, Math.ceil(cap / Object.keys(LOG_GROUPS).length)));

  const chunks = await Promise.all(
    Object.entries(LOG_GROUPS).map(async ([service, logGroupName]) => {
      try {
        const resp = await client.send(
          new FilterLogEventsCommand({
            logGroupName,
            startTime,
            filterPattern: '?ERROR ?Exception ?Traceback ?WARNING',
            limit: perGroup,
          }),
        );
        return (resp.events || []).map((ev) => {
          const message = maskOpsText(ev.message || '');
          return {
            service,
            level: levelFromMessage(ev.message || ''),
            time: new Date(ev.timestamp).toISOString(),
            message,
          };
        });
      } catch (err) {
        return [
          {
            service,
            level: 'WARNING',
            time: new Date().toISOString(),
            message: maskOpsText(`CloudWatch read failed: ${err.message || err}`),
          },
        ];
      }
    }),
  );

  return chunks
    .flat()
    .filter((row) => row.message)
    .sort((a, b) => String(b.time).localeCompare(String(a.time)))
    .slice(0, cap);
}

module.exports = { fetchOpsErrors, maskOpsText };
