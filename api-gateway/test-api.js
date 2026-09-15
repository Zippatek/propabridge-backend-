async function run() {
  try {
    const res = await fetch("https://api.propabridge.com/agency/captures/listing/58636");
    const json = await res.json();
    console.log(json);
  } catch(e) {
    console.error(e);
  }
}
run();
