require('dotenv').config();
const express = require('express');
const axios = require('axios');
const path = require('path');

const PORT = process.env.PORT || 3000;

// Upozori odmah pri pokretanju ako nešto bitno nedostaje u .env
['AUTH_URL', 'AUTH_CLIENT_ID', 'CESIUM_TOKEN'].forEach(name => {
    if (!process.env[name]) console.warn(`UPOZORENJE: varijabla ${name} nije postavljena u .env`);
});

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Kada netko dođe na http://localhost:3000/ šaljemo ga na login.html
app.get('/', (req, res) => {
    res.redirect('login.html');
});

// Pretvara grešku servisa za prijavu u odgovor za preglednik
function authError(res, error, defaultMessage) {
    if (error.response && error.response.status >= 400 && error.response.status < 500) {
        // servis je odgovorio, ali je odbio podatke (kriva lozinka, istekao refresh token)
        return res.status(401).json({ success: false, message: defaultMessage });
    }
    // servis za prijavu nije dostupan ili je vratio grešku
    console.error('Greška servisa za prijavu:', error.message);
    return res.status(502).json({ success: false, message: 'Servis za prijavu trenutno nije dostupan. Pokušajte ponovno.' });
}

// 1. LOGIN RUTA
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
        return res.status(400).json({ success: false, message: 'Unesite korisničko ime i lozinku.' });
    }
    const params = new URLSearchParams({
        client_id: process.env.AUTH_CLIENT_ID,
        username,
        password,
        grant_type: 'password'
    });

    try {
        const response = await axios.post(process.env.AUTH_URL, params, { timeout: 15000 });
        res.json({
            success: true,
            access_token: response.data.access_token,
            refresh_token: response.data.refresh_token
        });
    } catch (error) {
        authError(res, error, 'Neispravno korisničko ime ili lozinka.');
    }
});

// 2. REFRESH RUTA
app.post('/api/refresh', async (req, res) => {
    const { refresh_token } = req.body || {};
    if (!refresh_token) return res.status(401).json({ success: false, message: 'Sesija je istekla.' });

    const params = new URLSearchParams({
        client_id: process.env.AUTH_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token
    });

    try {
        const response = await axios.post(process.env.AUTH_URL, params, { timeout: 15000 });
        res.json({
            success: true,
            access_token: response.data.access_token,
            refresh_token: response.data.refresh_token
        });
    } catch (error) {
        authError(res, error, 'Sesija je istekla.');
    }
});

// 3. CONFIG RUTA ZA FRONTEND
app.get('/api/config', (req, res) => {
    res.json({
        cesiumToken: process.env.CESIUM_TOKEN,
        dataUrl: process.env.DATA_URL
    });
});

// 4. POSREDNIK ZA WMS SERVISE (za servise koji ne šalju CORS zaglavlja, npr. DGU geoportal)
// Preglednik traži /api/wms?u=<adresa servisa>&<WMS parametri>; server dohvaća sliku ili opis
// i vraća ga s istog izvora, pa ga 3D karta smije koristiti. Dopušteni su samo hostovi s popisa,
// da server ne postane otvoreni posrednik prema bilo kojoj adresi.
const WMS_HOSTS = (process.env.WMS_PROXY_HOSTS || 'geoportal.dgu.hr')
    .split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
const wmsHostAllowed = host => WMS_HOSTS.some(h => host === h || host.endsWith('.' + h));

app.get('/api/wms', async (req, res) => {
    let target;
    try { target = new URL(String(req.query.u || '')); } catch (e) {
        return res.status(400).json({ error: 'url', message: 'Adresa servisa nije ispravna.' });
    }
    if (!/^https?:$/.test(target.protocol)) return res.status(400).json({ error: 'url', message: 'Dopuštene su samo http i https adrese.' });
    if (!wmsHostAllowed(target.hostname.toLowerCase())) {
        return res.status(403).json({ error: 'host', host: target.hostname, message: `Posrednik ne smije pristupiti hostu ${target.hostname}. Dopušteni su: ${WMS_HOSTS.join(', ')} (varijabla WMS_PROXY_HOSTS u .env).` });
    }
    for (const [k, v] of Object.entries(req.query)) {
        if (k === 'u') continue;
        target.searchParams.set(k, Array.isArray(v) ? v[v.length - 1] : String(v));
    }
    try {
        const r = await axios.get(target.toString(), {
            responseType: 'arraybuffer', timeout: 20000, maxContentLength: 25e6, maxRedirects: 3,
            validateStatus: () => true,
            beforeRedirect: opts => { if (!wmsHostAllowed(String(opts.hostname).toLowerCase())) throw new Error('Preusmjeravanje na nedopušteni host'); },
            headers: { 'User-Agent': 'ViO-Pijezometri/1.2 (WMS posrednik)' }
        });
        const type = r.headers['content-type'] || 'application/octet-stream';
        res.status(r.status).set('Content-Type', type);
        if (r.status === 200 && type.startsWith('image/')) res.set('Cache-Control', 'public, max-age=86400');
        res.send(Buffer.from(r.data));
    } catch (error) {
        console.error('WMS posrednik:', target.hostname, error.message);
        res.status(502).json({ error: 'upstream', message: `Servis ${target.hostname} nije odgovorio (${error.code || error.message}).` });
    }
});

// 5. VODOSTAJI SAVE (DHMZ, Sektor za hidrologiju, https://hidro.dhz.hr)
// DHMZ ne šalje CORS zaglavlja, pa podatke dohvaća server. Dopuštene su samo postaje s popisa.
// /api/sava/postaje            -> popis postaja
// /api/sava?kpost=81&god=2024  -> dnevni vodostaji te godine (od 1900. do prošle godine)
// /api/sava?kpost=81&god=0     -> satni vodostaji zadnjih ~15 dana (automatska dojava)
const SAVA_POSTAJE = [
    { kpost: 3077, ime: 'Drenje Brdovečko', sifra: '3405', lat: 45.8622417, lon: 15.6879417, km: 'uzvodno' },
    { kpost: 70, ime: 'Medsave', sifra: '3066', lat: 45.8337722, lon: 15.7737861, km: 'uzvodno' },
    { kpost: 151, ime: 'Podsused žičara', sifra: '3087', lat: 45.8074, lon: 15.8385944, km: 'uzvodno' },
    { kpost: 81, ime: 'Zagreb', sifra: '3121', lat: 45.784475, lon: 15.95335, km: 'grad' },
    { kpost: 71, ime: 'Rugvica', sifra: '3096', lat: 45.7437083, lon: 16.2281889, km: 'nizvodno' },
    { kpost: 55, ime: 'Crnac', sifra: '3020', lat: 45.4516944, lon: 16.4156667, km: 'nizvodno' }
];
const DHMZ_URL = 'https://hidro.dhz.hr/hidroweb/skripte/hisbaza.py';
const savaCache = new Map();   // ključ -> { t, data }

app.get('/api/sava/postaje', (req, res) => {
    res.set('Cache-Control', 'public, max-age=86400').json({ izvor: 'DHMZ, Sektor za hidrologiju (hidro.dhz.hr)', postaje: SAVA_POSTAJE });
});

app.get('/api/sava', async (req, res) => {
    const kpost = parseInt(req.query.kpost, 10);
    const god = parseInt(req.query.god, 10) || 0;
    const post = SAVA_POSTAJE.find(p => p.kpost === kpost);
    if (!post) return res.status(400).json({ error: 'postaja', message: 'Nepoznata postaja.' });
    const sada = new Date().getFullYear();
    if (god && (god < 1900 || god >= sada)) return res.status(400).json({ error: 'godina', message: `Dnevni podaci postoje od 1900. do ${sada - 1}.` });

    const key = `${kpost}:${god}`;
    const maxAge = god ? 7 * 86400e3 : 30 * 60e3;   // arhiva tjedan dana, zadnji podaci pola sata
    const hit = savaCache.get(key);
    if (hit && Date.now() - hit.t < maxAge) return res.json(hit.data);

    const params = god ? { funkc: 'dnevnipodaci', kpost, godpod: god, tippod: 5 } : { funkc: 'podaciautom', kpost, godpod: 0, tippod: 5 };
    try {
        const r = await axios.get(DHMZ_URL, { params, timeout: 20000, responseType: 'text', headers: { 'User-Agent': 'ViO-Pijezometri/1.3' } });
        const txt = String(r.data);
        if (!/'success': 'true'/.test(txt)) throw new Error('DHMZ nije vratio podatke');
        const godina = +(txt.match(/'godina': '(\d+)'/) || [])[1] || 0;
        // za godinu koje još nema u arhivi DHMZ vraća zadnju dostupnu; to ne prikazujemo kao traženu godinu
        if (god && godina !== god) {
            const data = { kpost, god, kota: null, podaci: [], napomena: `Za ${god}. još nema obrađenih dnevnih podataka.` };
            savaCache.set(key, { t: Date.now(), data });
            return res.json(data);
        }
        const kota = +(txt.match(/'kota': '(-?\d+)'/) || [])[1] / 1000;   // u datoteci je u mm
        const podaci = [];
        for (const m of txt.matchAll(/'term': '(\d+)', 'point': '(-?\d+(?:\.\d+)?)'/g)) podaci.push([+m[1], +m[2]]);
        const data = { kpost, god, kota: Number.isFinite(kota) ? kota : null, podaci };
        savaCache.set(key, { t: Date.now(), data });
        if (savaCache.size > 2000) savaCache.delete(savaCache.keys().next().value);
        res.set('Cache-Control', god ? 'public, max-age=86400' : 'public, max-age=900').json(data);
    } catch (error) {
        console.error('DHMZ:', key, error.message);
        if (hit) return res.json(hit.data);   // bolje stari podaci nego ništa
        res.status(502).json({ error: 'upstream', message: `DHMZ trenutno ne odgovara (${error.code || error.message}).` });
    }
});

app.listen(PORT, () => console.log(`Server na http://localhost:${PORT}`));
