const sid = 'AC8134c66896e58b91c21e7c0e9dff58a3';
const token = 'c9a1c339f135a75b6ac4e93b0b24327f';
const mediaUrl = 'https://api.twilio.com/2010-04-01/Accounts/AC8134c66896e58b91c21e7c0e9dff58a3/Messages/MM182b0c8055399a84190ff3507d0b6381/Media/MEda2eaeddc17e42647a956552ec10b5d2';

async function run() {
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const response = await fetch(mediaUrl, {
        headers: { 'Authorization': `Basic ${auth}` }
    });
    
    console.log('Status:', response.status);
    console.log('Content-Type:', response.headers.get('content-type'));
    
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const b64 = buffer.toString('base64');
    
    console.log('Base64 length:', b64.length);
    console.log('First 50 chars:', b64.substring(0, 50));
}
run().catch(console.error);
