const sid = 'AC8134c66896e58b91c21e7c0e9dff58a3';
const token = 'c9a1c339f135a75b6ac4e93b0b24327f';
const url = 'https://api.twilio.com/2010-04-01/Accounts/AC8134c66896e58b91c21e7c0e9dff58a3/Messages/MM182b0c8055399a84190ff3507d0b6381/Media/MEda2eaeddc17e42647a956552ec10b5d2';

const auth = Buffer.from(`${sid}:${token}`).toString('base64');
fetch(url, { headers: { 'Authorization': `Basic ${auth}` } })
  .then(async res => {
    console.log(res.status, res.headers.get('content-type'));
    const arr = await res.arrayBuffer();
    console.log('Size:', arr.byteLength);
  })
  .catch(console.error);
