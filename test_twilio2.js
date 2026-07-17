const sid = 'AC8134c66896e58b91c21e7c0e9dff58a3';
const token = 'c9a1c339f135a75b6ac4e93b0b24327f';
const url = 'https://api.twilio.com/2010-04-01/Accounts/AC8134c66896e58b91c21e7c0e9dff58a3/Messages/MM182b0c8055399a84190ff3507d0b6381/Media/MEda2eaeddc17e42647a956552ec10b5d2';

const auth = Buffer.from(`${sid}:${token}`).toString('base64');

// First fetch with manual redirect
fetch(url, { headers: { 'Authorization': `Basic ${auth}` }, redirect: 'manual' })
  .then(async res => {
    console.log('Redirect status:', res.status);
    if (res.status >= 300 && res.status < 400) {
      const redirectUrl = res.headers.get('location');
      console.log('Location:', redirectUrl);
      const res2 = await fetch(redirectUrl);
      console.log('S3 status:', res2.status);
      const arr = await res2.arrayBuffer();
      console.log('S3 size:', arr.byteLength);
    }
  })
  .catch(console.error);
