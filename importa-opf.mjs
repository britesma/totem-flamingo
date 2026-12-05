#!/usr/bin/env node
// =====================================================================
// FLAMINGO - IMPORTAZIONE DEL CATALOGO DALLA LIBRERIA CALIBRE SU GOOGLE DRIVE
// (da lanciare sul computer, NON sull'iPad)
//
// Legge tutti i file metadata.opf della libreria Calibre (struttura Autore/Titolo/metadata.opf)
// e crea:
//   - catalogo.json   → l'elenco dei libri che l'app e arricchisci-catalogo.mjs leggono
//   - copertine/      → le copertine di Calibre, rimpicciolite per l'iPad (copertine/<uuid>.jpg)
//
// LA CARTELLA DI GOOGLE DRIVE: installare "Google Drive per desktop" e indicare il percorso della
// libreria in config.js (CARTELLA_CALIBRE) oppure con --cartella. Esempi:
//   Mac:     /Users/nome/Library/CloudStorage/GoogleDrive-indirizzo@gmail.com/Il mio Drive/Libreria Calibre
//   Windows: G:\Il mio Drive\Libreria Calibre
// Consiglio: in Google Drive per desktop rendere la cartella "Disponibile offline" (più veloce).
//
// SUL PC WINDOWS DOVE C'È CALIBRE si può usare direttamente la cartella locale della libreria
// (in Calibre: tasto destro sull'icona "Libreria" > "Apri la cartella"), es. in config.js:
//   CARTELLA_CALIBRE: "C:\\Users\\Nome\\Calibre Library"   (le barre \ vanno scritte doppie)
// Le copertine vengono rimpicciolite con PowerShell (già presente in Windows) su Windows, con sips sul Mac.
//
// È incrementale: le copertine già pronte e non cambiate vengono saltate.
//
// USO (dalla cartella del progetto):
//   node importa-opf.mjs                                   → usa CARTELLA_CALIBRE di config.js
//   node importa-opf.mjs --cartella "/percorso/Libreria"   → indica la cartella a mano
//   node importa-opf.mjs --senza-copertine                 → solo catalogo.json
//   node importa-opf.mjs --lato 600                        → lato lungo delle copertine in pixel
// Poi:  node arricchisci-catalogo.mjs   (aggiorna i profili per CERCAMI, senza IA; cerca online solo i libri nuovi)
// =====================================================================

import { readFile, writeFile, rename, readdir, stat, mkdir, copyFile, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import vm from 'node:vm';

const eseguiComando = promisify(execFile);

// ---------- OPZIONI DA RIGA DI COMANDO ----------
const argomenti = process.argv.slice(2);
const opzione = (nome, predefinito) => {
    const i = argomenti.indexOf(`--${nome}`);
    return i >= 0 && argomenti[i + 1] && !argomenti[i + 1].startsWith('--') ? argomenti[i + 1] : predefinito;
};
const FILE_USCITA = opzione('uscita', 'catalogo.json');
const CARTELLA_COPERTINE = opzione('copertine', 'copertine');
const LATO_COPERTINA = Number(opzione('lato', '600')) || 600;
const SENZA_COPERTINE = argomenti.includes('--senza-copertine');
const IN_PARALLELO = 8;

async function leggiConfig() {
    const finestra = {};
    if (existsSync('config.js')) vm.runInNewContext(await readFile('config.js', 'utf8'), { window: finestra });
    return finestra.FLAMINGO_CONFIG || {};
}

// ---------- LETTURA DEI FILE OPF (senza librerie esterne) ----------
const ENTITA = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodificaEntita = (testo) => String(testo || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (tutto, nome) => {
    if (nome[0] === '#') {
        const codice = nome[1] === 'x' || nome[1] === 'X' ? parseInt(nome.slice(2), 16) : parseInt(nome.slice(1), 10);
        return Number.isFinite(codice) ? String.fromCodePoint(codice) : tutto;
    }
    return ENTITA[nome.toLowerCase()] ?? tutto;
});
// I commenti di Calibre sono HTML: si tiene solo il testo
const htmlInTesto = (html) => decodificaEntita(
    decodificaEntita(html)
        .replace(/<(?:br|\/p|\/div|\/li|\/h\d)\b[^>]*>/gi, ' ')
        .replace(/<[^>]+>/g, '')
).replace(/\s+/g, ' ').trim();

function attributi(testo) {
    const risultato = {};
    for (const [, nome, valore] of String(testo || '').matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) {
        risultato[nome] = decodificaEntita(valore);
        risultato[nome.replace(/^[\w-]+:/, '')] ??= risultato[nome];   // "opf:scheme" anche come "scheme"
    }
    return risultato;
}
// Tutti gli elementi <dc:nome ...>valore</dc:nome>
const elementiDc = (xml, nome) => [...xml.matchAll(new RegExp(`<dc:${nome}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</dc:${nome}>)`, 'g'))]
    .map(([, attr, valore]) => ({ attr: attributi(attr), valore: decodificaEntita(valore || '').trim() }));
// Tutti i <meta>: OPF 2 (name/content) e OPF 3 (property + testo)
const elementiMeta = (xml) => [...xml.matchAll(/<meta\b([^>]*?)(?:\/>|>([\s\S]*?)<\/meta>)/g)]
    .map(([, attr, valore]) => {
        const a = attributi(attr);
        return { nome: a.name || a.property || '', valore: a.content ?? decodificaEntita(valore || '').trim(), refines: a.refines || '' };
    });

function leggiOpf(xml) {
    const metadati = xml.match(/<metadata\b[\s\S]*?<\/metadata>/)?.[0] || xml;
    const meta = elementiMeta(metadati);
    const valoreMeta = (nome) => meta.find((m) => m.nome === nome && !m.refines)?.valore || '';

    // Identificativi: OPF 2 usa opf:scheme, OPF 3 usa prefissi "urn:uuid:", "calibre:", "urn:isbn:"
    let uuid = '', calibreId = '', isbn = '';
    elementiDc(metadati, 'identifier').forEach(({ attr, valore }) => {
        const schema = String(attr.scheme || '').toLowerCase();
        if (schema === 'uuid' || /^urn:uuid:/i.test(valore)) uuid ||= valore.replace(/^urn:uuid:/i, '');
        else if (schema === 'calibre' || /^calibre:/i.test(valore)) calibreId ||= valore.replace(/^calibre:/i, '');
        else if (schema === 'isbn' || /^(urn:)?isbn:/i.test(valore)) isbn ||= valore.replace(/^(urn:)?isbn:/i, '');
    });

    // Autori: solo il ruolo "aut" (in OPF 3 il ruolo sta in un <meta refines="#id" property="role">)
    const autori = [];
    const creatori = [...metadati.matchAll(/<dc:creator\b([^>]*?)>([\s\S]*?)<\/dc:creator>/g)];
    creatori.forEach(([, attr, valore]) => {
        const a = attributi(attr);
        const ruolo = a.role || meta.find((m) => m.refines === `#${a.id}` && m.nome === 'role')?.valore || 'aut';
        if (ruolo === 'aut') autori.push(decodificaEntita(valore).trim());
    });

    // Colonne personalizzate di Calibre (es. #scaffale)
    const personalizzate = {};
    meta.forEach(({ nome, valore }) => {
        try {
            if (nome.startsWith('calibre:user_metadata:#')) {
                const colonna = JSON.parse(valore);
                personalizzate[nome.slice('calibre:user_metadata:'.length)] = colonna['#value#'] ?? null;
            } else if (nome === 'calibre:user_metadata') {   // OPF 3: tutte le colonne in un solo JSON
                Object.entries(JSON.parse(valore)).forEach(([chiave, colonna]) => { personalizzate[chiave] = colonna?.['#value#'] ?? null; });
            }
        } catch { /* colonna illeggibile: si ignora */ }
    });

    const voto = Number(valoreMeta('calibre:rating'));
    const data = elementiDc(metadati, 'date')[0]?.valore || '';
    const copertinaHref = xml.match(/<reference\b[^>]*type="cover"[^>]*>/)?.[0]?.match(/href="([^"]+)"/)?.[1];

    return {
        id: calibreId ? Number(calibreId) || calibreId : uuid,
        uuid,
        title: elementiDc(metadati, 'title')[0]?.valore || '',
        authors: autori,
        tags: elementiDc(metadati, 'subject').map((s) => s.valore).filter(Boolean),
        publisher: elementiDc(metadati, 'publisher')[0]?.valore || '',
        isbn,
        series: valoreMeta('calibre:series'),                    // serie di Calibre (es. "Il commissario Montalbano")
        pubdate: /^0101-/.test(data) ? '' : data.slice(0, 10),   // 0101-01-01 = data non impostata in Calibre
        timestamp: valoreMeta('calibre:timestamp'),               // data di aggiunta in Calibre (giacenza)
        rating: voto > 0 ? voto : null,                           // Calibre: da 0 a 10 (8 = 4 stelle)
        languages: elementiDc(metadati, 'language').map((l) => l.valore).filter(Boolean),
        comments: htmlInTesto(elementiDc(metadati, 'description')[0]?.valore || ''),
        ...personalizzate,
        _copertina: decodificaEntita(copertinaHref || 'cover.jpg')
    };
}

// ---------- AVANZAMENTO ----------
// Ogni 5 secondi dice a che punto è. Se resta fermo sullo stesso file, il problema è quel file
// (di solito Google Drive o iCloud che lo stanno ancora scaricando).
const stato = { fase: '', fatti: 0, totale: 0, attuale: '' };
setInterval(() => {
    if (stato.fase) console.log(`   … ${stato.fase}: ${stato.fatti}${stato.totale ? '/' + stato.totale : ''}${stato.attuale ? ` · ora: ${stato.attuale}` : ''}`);
}, 5000).unref();   // unref: non tiene aperto il programma quando ha finito

// ---------- RICERCA DEI FILE NELLA LIBRERIA ----------
// La libreria di Calibre ha sempre la forma Autore/Titolo/metadata.opf: non serve scendere più di 3 livelli
// (così, se il percorso è sbagliato e punta a una cartella enorme, la ricerca non va avanti per ore).
const PROFONDITA_MASSIMA = 3;
async function trovaOpf(cartella) {
    const trovati = [];
    Object.assign(stato, { fase: 'cartelle esaminate', fatti: 0, totale: 0 });
    async function visita(dir, profondita) {
        let voci;
        stato.attuale = path.relative(cartella, dir) || '.';
        try { voci = await readdir(dir, { withFileTypes: true }); }
        catch (e) { console.warn(`   ⚠ cartella non leggibile: ${dir} (${e.code || e.message})`); return; }
        stato.fatti++;
        for (const voce of voci) {
            if (voce.name.startsWith('.')) continue;   // .caltrash, .calnotes, file nascosti
            const completo = path.join(dir, voce.name);
            if (voce.isDirectory()) { if (profondita < PROFONDITA_MASSIMA) await visita(completo, profondita + 1); }
            else if (voce.name === 'metadata.opf') trovati.push(completo);
        }
    }
    await visita(cartella, 0);
    stato.fase = '';
    return trovati;
}

// Esegue "lavoro" su tutti gli elementi, qualche alla volta
async function inParallelo(elementi, lavoro, quanti = IN_PARALLELO) {
    const risultati = new Array(elementi.length);
    let prossimo = 0;
    await Promise.all(Array.from({ length: Math.min(quanti, elementi.length) }, async () => {
        while (prossimo < elementi.length) {
            const i = prossimo++;
            risultati[i] = await lavoro(elementi[i], i);
        }
    }));
    return risultati;
}

// ---------- COPERTINE ----------
const haSips = process.platform === 'darwin' && existsSync('/usr/bin/sips');
const suWindows = process.platform === 'win32';
let powershellNonVa = false;   // se PowerShell fallisce una volta, le copertine si copiano così come sono

// Windows: rimpicciolisce con PowerShell (System.Drawing, già presente in Windows), senza installare nulla
function ridimensionaSuWindows(sorgente, destinazione) {
    const tra = (testo) => `'${String(testo).replace(/'/g, "''")}'`;   // stringa PowerShell tra apici singoli
    const comando = [
        'Add-Type -AssemblyName System.Drawing',
        `$src = [System.Drawing.Image]::FromFile(${tra(sorgente)})`,
        'try {',
        `  $scala = [Math]::Min(1.0, ${LATO_COPERTINA} / [Math]::Max($src.Width, $src.Height))`,
        '  $w = [int][Math]::Max(1, [Math]::Round($src.Width * $scala)); $h = [int][Math]::Max(1, [Math]::Round($src.Height * $scala))',
        '  $bmp = New-Object System.Drawing.Bitmap $w, $h',
        '  $g = [System.Drawing.Graphics]::FromImage($bmp)',
        '  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
        '  $g.DrawImage($src, 0, 0, $w, $h)',
        "  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }",
        '  $par = New-Object System.Drawing.Imaging.EncoderParameters 1',
        '  $par.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]75)',
        `  $bmp.Save(${tra(destinazione)}, $codec, $par)`,
        '  $g.Dispose(); $bmp.Dispose()',
        '} finally { $src.Dispose() }'
    ].join('\n');
    return eseguiComando('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', comando], { windowsHide: true });
}

async function preparaCopertina(sorgente, destinazione) {
    const infoSorgente = await stat(sorgente).catch(() => null);
    if (!infoSorgente) return { esito: 'mancante' };
    const infoDestinazione = await stat(destinazione).catch(() => null);
    if (infoDestinazione && infoDestinazione.mtimeMs >= infoSorgente.mtimeMs) return { esito: 'invariata', versione: infoSorgente.mtimeMs };
    // rimpicciolisce (lato lungo LATO_COPERTINA px) e comprime, così il totem carica in fretta
    if (haSips) {
        await eseguiComando('/usr/bin/sips', ['-Z', String(LATO_COPERTINA), '-s', 'format', 'jpeg', '-s', 'formatOptions', '75', sorgente, '--out', destinazione]);
    } else if (suWindows && !powershellNonVa) {
        try { await ridimensionaSuWindows(sorgente, destinazione); }
        catch (e) {
            powershellNonVa = true;
            console.warn(`⚠ PowerShell non riesce a rimpicciolire le copertine (${String(e.message).split('\n')[0]}): le copio a grandezza originale.`);
            await copyFile(sorgente, destinazione);
        }
    } else {
        await copyFile(sorgente, destinazione);
    }
    return { esito: 'aggiornata', versione: infoSorgente.mtimeMs };
}

async function salvaAtomico(percorso, dati) {
    const temporaneo = `${percorso}.tmp`;
    await writeFile(temporaneo, JSON.stringify(dati, null, 1), 'utf8');
    await rename(temporaneo, percorso);   // il file non resta mai scritto a metà
}

// ---------- PROGRAMMA ----------
const config = await leggiConfig();
const CARTELLA = opzione('cartella', config.CARTELLA_CALIBRE || '');
if (!CARTELLA) {
    console.error('✖ Indica la cartella della libreria Calibre: CARTELLA_CALIBRE in config.js oppure --cartella "/percorso".');
    process.exit(1);
}
if (!existsSync(CARTELLA)) {
    console.error(`✖ Cartella non trovata: ${CARTELLA}\n  Google Drive per desktop è avviato? Il percorso è giusto?`);
    process.exit(1);
}

if (!existsSync(path.join(CARTELLA, 'metadata.db'))) {
    console.warn(`⚠ In ${CARTELLA} non c'è il file metadata.db: non sembra la cartella principale di una libreria Calibre.`);
    console.warn('  In Calibre: tasto destro sull\'icona "Libreria" > "Apri la cartella", e usa quel percorso in CARTELLA_CALIBRE.');
}

const inizio = Date.now();
console.log(`Cerco i metadata.opf in: ${CARTELLA}`);
const fileOpf = await trovaOpf(CARTELLA);
console.log(`Trovati ${fileOpf.length} libri. Lettura in corso…`);

const errori = [];
Object.assign(stato, { fase: 'libri letti', fatti: 0, totale: fileOpf.length });
const libri = (await inParallelo(fileOpf, async (file) => {
    stato.attuale = path.relative(CARTELLA, path.dirname(file));
    try {
        const libro = leggiOpf(await readFile(file, 'utf8'));
        if (!libro.title) throw new Error('titolo assente');
        libro._cartella = path.dirname(file);
        stato.fatti++;
        return libro;
    } catch (e) {
        errori.push(`${path.relative(CARTELLA, file)}: ${e.message}`);
        return null;
    }
})).filter(Boolean);

// Le copertine si preparano solo per i libri che possono andare sul totem (non in "Magazzino")
let copertineAggiornate = 0, copertineInvariate = 0, senzaCopertina = 0;
if (!SENZA_COPERTINE) {
    await mkdir(CARTELLA_COPERTINE, { recursive: true });
    if (!haSips && !suWindows) console.warn('   ⚠ Né Mac né Windows: le copertine vengono copiate senza rimpicciolirle (file più pesanti).');
    const daPreparare = libri.filter((l) => l.uuid && !l.tags.some((t) => /magazzino/i.test(t)));
    let fatte = 0;
    Object.assign(stato, { fase: 'copertine', fatti: 0, totale: daPreparare.length });
    await inParallelo(daPreparare, async (libro) => {
        const nomeFile = `${libro.uuid}.jpg`;
        stato.attuale = path.relative(CARTELLA, libro._cartella);
        try {
            const { esito, versione } = await preparaCopertina(path.join(libro._cartella, libro._copertina), path.join(CARTELLA_COPERTINE, nomeFile));
            if (esito === 'mancante') { senzaCopertina++; return; }
            esito === 'aggiornata' ? copertineAggiornate++ : copertineInvariate++;
            // "?v=" cambia quando la copertina cambia in Calibre: l'iPad non mostra quella vecchia dalla cache
            libro.copertina = `${CARTELLA_COPERTINE}/${nomeFile}?v=${Math.round(versione / 1000)}`;
        } catch (e) {
            senzaCopertina++;
            errori.push(`copertina di "${libro.title}": ${e.message}`);
        }
        stato.fatti = ++fatte;
    });
    // Toglie le copertine di libri non più presenti (solo i file creati da questo script: <uuid>.jpg)
    const attese = new Set(daPreparare.map((l) => `${l.uuid}.jpg`));
    for (const nome of await readdir(CARTELLA_COPERTINE)) {
        if (/^[0-9a-f-]{36}\.jpg$/i.test(nome) && !attese.has(nome)) await unlink(path.join(CARTELLA_COPERTINE, nome)).catch(() => {});
    }
}

stato.fase = '';
const catalogo = libri
    .map(({ _cartella, _copertina, ...libro }) => libro)
    .sort((a, b) => String(a.title).localeCompare(String(b.title), 'it'));
await salvaAtomico(FILE_USCITA, catalogo);

const conTrama = catalogo.filter((l) => l.comments).length;
const conIsbn = catalogo.filter((l) => l.isbn).length;
console.log(`\n✔ ${FILE_USCITA}: ${catalogo.length} libri · con trama di Calibre: ${conTrama} · con ISBN: ${conIsbn}`);
if (!SENZA_COPERTINE) console.log(`✔ ${CARTELLA_COPERTINE}/: ${copertineAggiornate} nuove o cambiate, ${copertineInvariate} già pronte, ${senzaCopertina} libri senza copertina`);
if (errori.length) {
    console.warn(`⚠ ${errori.length} problemi:`);
    errori.slice(0, 20).forEach((e) => console.warn(`   - ${e}`));
    if (errori.length > 20) console.warn(`   … e altri ${errori.length - 20}`);
}
console.log(`Fatto in ${((Date.now() - inizio) / 1000).toFixed(0)} secondi. Ora: node arricchisci-catalogo.mjs`);
