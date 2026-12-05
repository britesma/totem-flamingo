#!/usr/bin/env node
// =====================================================================
// FLAMINGO - ARRICCHIMENTO DEL CATALOGO (da lanciare sul computer, NON sul totem)
//
// Per ogni libro valido (con un genere del negozio, esclusi i tag "Magazzino") crea un profilo per CERCAMI
// (temi, atmosfere, pagine, anno originale...) e la scheda di SORPRENDIMI
// (trama, autore, critica). Il risultato va in profili_libri.json, che l'app
// legge all'avvio: al totem non serve più chiamare l'IA per questi dati.
//
// È incrementale: i libri già presenti nel file vengono saltati, quindi si può
// interrompere (Ctrl+C) e rilanciare quando si vuole, e poi usarlo solo per i nuovi arrivi.
//
// REQUISITI: Node.js 18 o successivo (https://nodejs.org). Nessun pacchetto da installare.
//
// USO (dalla cartella del progetto, nel terminale di Visual Studio Code):
//   node arricchisci-catalogo.mjs                          → usa catalogo.json (creato da importa-opf.mjs),
//                                                             oppure libri_mock.json se catalogo.json non c'è
//   node arricchisci-catalogo.mjs --catalogo catalogo_calibre.json
//   node arricchisci-catalogo.mjs --limite 20              → prova su 20 libri
//   node arricchisci-catalogo.mjs --forza                  → rigenera anche quelli già fatti
//
// IL CATALOGO DA GOOGLE DRIVE (metodo consigliato): node importa-opf.mjs  → crea catalogo.json e copertine/
//
// IN ALTERNATIVA, ESPORTARE IL CATALOGO DA CALIBRE (sul PC aziendale, con Calibre chiuso):
//   calibredb list --library-path "PERCORSO\Libreria 2026" --for-machine
//       --fields title,authors,tags,publisher,timestamp,*scaffale
//       > catalogo_calibre.json
//   (i libri in "Magazzino", con generi non più in negozio o senza genere vengono scartati dallo script e dall'app)
//   (*scaffale va tolto se non create la colonna personalizzata "scaffale")
//
// LA CHIAVE GEMINI viene letta da config.js (GEMINI_API_KEY) oppure dalla
// variabile d'ambiente GEMINI_API_KEY.
// =====================================================================

import { readFile, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import vm from 'node:vm';

// ---------- OPZIONI DA RIGA DI COMANDO ----------
const argomenti = process.argv.slice(2);
const opzione = (nome, predefinito) => {
    const i = argomenti.indexOf(`--${nome}`);
    return i >= 0 && argomenti[i + 1] && !argomenti[i + 1].startsWith('--') ? argomenti[i + 1] : predefinito;
};
const FILE_CATALOGO = opzione('catalogo', existsSync('catalogo.json') ? 'catalogo.json' : 'libri_mock.json');
const FILE_USCITA = opzione('uscita', 'profili_libri.json');
const LIMITE = Number(opzione('limite', '0')) || Infinity;
const PAUSA_MS = Number(opzione('pausa', '1200'));       // pausa tra un libro e l'altro (quota gratuita più tranquilla)
const FORZA = argomenti.includes('--forza');

// ---------- CONFIGURAZIONE (da config.js, come l'app) ----------
async function leggiConfig() {
    const config = {};
    if (existsSync('config.js')) {
        const finestra = {};
        vm.runInNewContext(await readFile('config.js', 'utf8'), { window: finestra });
        Object.assign(config, finestra.FLAMINGO_CONFIG || {});
    }
    if (process.env.GEMINI_API_KEY) config.GEMINI_API_KEY = process.env.GEMINI_API_KEY;
    if (process.env.GOOGLE_BOOKS_API_KEY) config.GOOGLE_BOOKS_API_KEY = process.env.GOOGLE_BOOKS_API_KEY;
    return { GEMINI_MODEL: 'gemini-3.5-flash-lite', ...config };
}

// ---------- VOCABOLARIO COMUNE (identico a quello di CERCAMI in index.html) ----------
const VOCABOLARIO = {
    atmosfere: ['suspense', 'mistero', 'meraviglia', 'avventura', 'romantica', 'leggera', 'ironica', 'riflessiva', 'malinconica', 'inquietante', 'epica'],
    temi: ['amore', 'amicizia', 'famiglia', 'crescita', 'potere', 'guerra', 'giustizia', 'crimine', 'viaggio', 'natura', 'memoria', 'identita', 'societa',
        'politica', 'religione', 'scienza', 'tecnologia', 'storia', 'arte', 'filosofia', 'psicologia', 'biografia', 'economia', 'magia', 'morte', 'liberta'],
    contenuti: ['violenza', 'horror', 'finale_triste', 'sesso_esplicito'],
    // caratteristiche sì/no per le domande "alla Akinator" di CERCAMI
    caratteristiche: ['ambientato_italia', 'ambientato_citta', 'ambientato_passato', 'ambientato_futuro', 'mondo_immaginario',
        'protagonista_donna', 'protagonista_giovane', 'protagonista_animale', 'storia_vera', 'indagine',
        'storia_amore', 'magia_soprannaturale', 'guerra', 'viaggio', 'famiglia_generazioni', 'prima_persona',
        'finale_lieto', 'umorismo', 'saga_serie', 'trasposizione', 'premiato', 'autore_italiano', 'racconti'],
    luoghi: ['italia', 'europa', 'americhe', 'asia_africa', 'immaginario', 'vario'],
    epoche: ['antica', 'moderna', 'novecento', 'oggi', 'futuro', 'fuori_dal_tempo']
};

// ---------- STESSE REGOLE DI NORMALIZZAZIONE DELL'APP ----------
const normalizzaTesto = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
function primoAutore(autore) {
    const primo = String(autore || '').split(/\s*[&;]\s*/)[0].trim();
    if (primo.includes(',')) {
        const [cognome, nome] = primo.split(',').map((p) => p.trim());
        return nome ? `${nome} ${cognome}` : cognome;
    }
    return primo;
}
const cognomeAutore = (autore) => primoAutore(autore).split(/\s+/).pop() || '';
const chiaveProfilo = (libro) => `${normalizzaTesto(libro.titolo)}|${normalizzaTesto(cognomeAutore(libro.autore))}`;
function elencoTag(libro) {
    const grezzi = libro.tags ?? libro.tag ?? libro.genere ?? [];
    return (Array.isArray(grezzi) ? grezzi : String(grezzi).split(',')).map((t) => String(t).trim()).filter(Boolean);
}
const eMagazzino = (tag) => normalizzaTesto(tag).includes('magazzino');
function normalizzaLibro(libro) {
    const tags = elencoTag(libro).filter((t) => !eMagazzino(t));
    return {
        titolo: libro.titolo ?? libro.title ?? '',
        autore: String(libro.autore ?? (Array.isArray(libro.authors) ? libro.authors.join(' & ') : libro.authors) ?? '')
            .split(/\s*&\s*/).map(primoAutore).filter(Boolean).join(' & '),
        editore: libro.editore ?? libro.publisher ?? '',
        generi: generiNegozioLibro(libro),
        genere: GENERE_PER_ID.get(generiNegozioLibro(libro)[0])?.nome || '',
        isbn: libro.isbn || '',
        // quarta di copertina di Calibre (campo "comments" / dc:description dell'OPF)
        descrizione: pulisciTesto(libro.trama ?? libro.comments ?? libro.descrizione ?? '')
    };
}
// ---------- I GENERI DEL NEGOZIO (identici a GENERI_NEGOZIO in index.html) ----------
// Un libro entra nel totem solo se almeno uno dei suoi Tag di Calibre è uno di questi generi.
// Le "varianti" sono i modi in cui il genere può essere scritto in Calibre (maiuscole, accenti
// e punteggiatura non contano). Per far valere un tag con un nome diverso, aggiungilo in config.js:
//   ALIAS_GENERI: { "Gialli": "Thriller", "Avventura": "Narrativa Generale" }
// Libri senza genere: esclusi, salvo  INCLUDI_LIBRI_SENZA_GENERE: true  (diventano Narrativa Generale).
const GENERI_NEGOZIO = [
    { id: 'rosa',                 nome: 'Romanzi Rosa',         macro: 'narrativa',  varianti: ['romanzi rosa', 'romanzo rosa', 'rosa'] },
    { id: 'narrativa',            nome: 'Narrativa Generale',   macro: 'narrativa',  varianti: ['narrativa generale', 'narrativa'] },
    { id: 'thriller',             nome: 'Thriller',             macro: 'narrativa',  varianti: ['thriller'] },
    { id: 'psicologia_medicina',  nome: 'Psicologia/Medicina',  macro: 'saggistica', varianti: ['psicologia medicina', 'psicologia e medicina', 'psicologia', 'medicina'] },
    { id: 'saggistica',           nome: 'Saggistica',           macro: 'saggistica', varianti: ['saggistica', 'saggi'] },
    { id: 'biografia',            nome: 'Biografia',            macro: 'saggistica', varianti: ['biografia', 'biografie', 'autobiografia'] },
    { id: 'classici',             nome: 'Classici',             macro: 'narrativa',  varianti: ['classici', 'classico'] },
    { id: 'storia',               nome: 'Storia',               macro: 'saggistica', varianti: ['storia'] },
    { id: 'romanzi_storici',      nome: 'Romanzi Storici',      macro: 'narrativa',  varianti: ['romanzi storici', 'romanzo storico', 'storici', 'narrativa storica'] },
    { id: 'ragazzi',              nome: 'Ragazzi',              macro: 'narrativa',  varianti: ['ragazzi', 'libri per ragazzi'] },
    { id: 'fantasy_fantascienza', nome: 'Fantasy/Fantascienza', macro: 'narrativa',  varianti: ['fantasy fantascienza', 'fantasy e fantascienza', 'romanzi fantasy fantascienza', 'fantasy', 'fantascienza'] }
];
const GENERE_PER_ID = new Map(GENERI_NEGOZIO.map((genere) => [genere.id, genere]));
function genereNegozioDaTag(tag, alias = {}) {
    const chiave = normalizzaTesto(tag);
    if (!chiave) return null;
    const trovato = GENERI_NEGOZIO.find((genere) => genere.varianti.includes(chiave));
    if (trovato) return trovato.id;
    const destinazione = Object.entries(alias || {}).find(([nome]) => normalizzaTesto(nome) === chiave)?.[1];
    if (!destinazione) return null;
    const d = normalizzaTesto(destinazione);
    return GENERI_NEGOZIO.find((genere) => genere.id === destinazione || genere.varianti.includes(d) || normalizzaTesto(genere.nome) === d)?.id || null;
}

let ALIAS_GENERI = {}, INCLUDI_SENZA_GENERE = false;   // impostati da config.js all'avvio
function generiNegozioLibro(libro) {
    const ids = [];
    elencoTag(libro).forEach((tag) => {
        const id = genereNegozioDaTag(tag, ALIAS_GENERI);
        if (id && !ids.includes(id)) ids.push(id);
    });
    if (!ids.length && INCLUDI_SENZA_GENERE && !elencoTag(libro).length) ids.push('narrativa');
    return ids;
}
function motivoEsclusione(libro) {
    if (!libro || !(libro.titolo || libro.title)) return 'senza titolo';
    if (elencoTag(libro).some(eMagazzino)) return 'magazzino';
    if (generiNegozioLibro(libro).length) return null;
    return elencoTag(libro).length ? 'genere non più in negozio' : 'senza genere';
}
const libroValido = (libro) => motivoEsclusione(libro) === null;

function limitaFrasi(testo, massimo = 5) {
    const pulito = String(testo || '').replace(/\s+/g, ' ').trim();
    if (!pulito) return '';
    const frasi = pulito.match(/[^.!?…]+(?:[.!?…]+["»”)]?|$)/g) || [pulito];
    const unite = [];
    frasi.forEach((frase) => {
        const prec = unite[unite.length - 1];
        if (prec && /(?:^|\s)[A-Z]\.$/.test(prec.trim())) unite[unite.length - 1] = prec + frase;
        else unite.push(frase);
    });
    return unite.slice(0, massimo).join('').trim();
}
const FRASI_VIETATE = /(nuovo lettore|nostri scaffali|da non perdere|imperdibile|da leggere assolutamente|in attesa di|vi aspetta|ti aspetta|(?:è|e') (?:un|una) (?:romanzo|libro|saggio|opera|titolo)[^.]{0,60}\b(?:scritt[oa]|firmat[oa]|pubblicat[oa])\b da)/i;
const pulisciTrama = (t) => limitaFrasi((String(t || '').match(/[^.!?…]+(?:[.!?…]+["»”)]?|$)/g) || []).filter((f) => !FRASI_VIETATE.test(f)).join(''));
const pulisciTesto = (t) => String(t || '').replace(/<[^>]+>/g, ' ').replace(/[*_#`]/g, '').replace(/\s+/g, ' ').trim();

// ---------- RETE ----------
const attendi = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchJson(url, opzioni = {}, tentativi = 4) {
    for (let tentativo = 1; ; tentativo++) {
        const risposta = await fetch(url, { ...opzioni, signal: AbortSignal.timeout(45000) }).catch((e) => ({ ok: false, status: 0, errore: e }));
        if (risposta.ok) return risposta.json();
        let dettaglio = risposta.errore?.message || '';
        try { dettaglio = (await risposta.json())?.error?.message || dettaglio; } catch { /* corpo non JSON */ }
        const riprovabile = risposta.status === 0 || risposta.status === 429 || risposta.status >= 500;
        if (!riprovabile || tentativo >= tentativi) throw new Error(`HTTP ${risposta.status} ${dettaglio}`.trim());
        const attesa = 2000 * 2 ** (tentativo - 1);
        console.warn(`   … ${risposta.status === 429 ? 'quota temporaneamente esaurita' : 'errore di rete'}, riprovo tra ${attesa / 1000}s`);
        await attendi(attesa);
    }
}

// Google Books: numero di pagine, anno e descrizione editoriale (solo se titolo e autore corrispondono)
async function datiGoogleBooks(libro, config) {
    const cognome = cognomeAutore(libro.autore);
    const query = libro.isbn ? `isbn:${String(libro.isbn).replace(/[^0-9Xx]/g, '')}` : `intitle:"${libro.titolo}"` + (cognome ? ` inauthor:${cognome}` : '');
    const parametri = new URLSearchParams({ q: query, maxResults: '20', printType: 'books' });
    if (config.GOOGLE_BOOKS_API_KEY) parametri.set('key', config.GOOGLE_BOOKS_API_KEY);
    const dati = await fetchJson(`https://www.googleapis.com/books/v1/volumes?${parametri}`);
    const titoloCercato = normalizzaTesto(libro.titolo);
    const cognomeCercato = normalizzaTesto(cognome);
    const adatti = (dati.items || []).map((item) => item.volumeInfo || {}).filter((info) => {
        const t = normalizzaTesto(info.title);
        const titoloOk = t === titoloCercato || t.startsWith(titoloCercato + ' ') || titoloCercato.startsWith(t + ' ');
        const autoreOk = !cognomeCercato || (info.authors || []).some((a) => normalizzaTesto(a).split(' ').includes(cognomeCercato));
        return titoloOk && autoreOk;
    });
    if (!adatti.length) return null;
    const conPagine = adatti.filter((i) => i.pageCount > 0).sort((a, b) => (b.language === 'it') - (a.language === 'it'));
    const anni = adatti.map((i) => parseInt(String(i.publishedDate || '').slice(0, 4), 10)).filter((a) => a > 0);
    const descrizione = adatti.filter((i) => i.description).sort((a, b) => (b.language === 'it') - (a.language === 'it'))[0]?.description || '';
    return { pagine: conPagine[0]?.pageCount || null, primoAnnoVisto: anni.length ? Math.min(...anni) : null, descrizione: pulisciTesto(descrizione) };
}

let modelloFunzionante = null;
async function chiediGemini(prompt, config) {
    const corpo = {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.3, maxOutputTokens: 4096, responseMimeType: 'application/json' }
    };
    const modelli = [...new Set([modelloFunzionante, config.GEMINI_MODEL, 'gemini-flash-lite-latest', 'gemini-flash-latest'].filter(Boolean))];
    let ultimoErrore;
    for (const modello of modelli) {
        try {
            const dati = await fetchJson(`https://generativelanguage.googleapis.com/v1beta/models/${modello}:generateContent`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.GEMINI_API_KEY },
                body: JSON.stringify(corpo)
            });
            if (modelloFunzionante !== modello) console.log(`   (modello Gemini in uso: ${modello})`);
            modelloFunzionante = modello;
            const testo = (dati.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
            const blocco = testo.match(/\{[\s\S]*\}/);
            if (!blocco) throw new Error('risposta non in formato JSON');
            return JSON.parse(blocco[0]);
        } catch (e) {
            ultimoErrore = e;
            if (!/HTTP 404|not found|not supported/i.test(e.message)) throw e;
        }
    }
    throw ultimoErrore;
}

function promptArricchimento(libro, google) {
    return [
        "Sei un libraio esperto di una libreria dell'usato italiana. Devi catalogare un libro per il sistema di consigli del negozio.",
        "Rispondi SOLO con un oggetto JSON con questi campi:",
        "",
        "\"riconosciuto\": true se sai di quale libro si tratta, false se non lo conosci.",
        `"atmosfere": da 1 a 3 valori SOLO da questa lista: ${VOCABOLARIO.atmosfere.join(', ')}.`,
        `"temi": da 2 a 5 valori SOLO da questa lista: ${VOCABOLARIO.temi.join(', ')}.`,
        `"contenuti": valori da questa lista SOLO se presenti in modo rilevante: ${VOCABOLARIO.contenuti.join(', ')}. Altrimenti [].`,
        "\"ritmo\": da 1 (lento, contemplativo) a 5 (serrato, pieno d'azione).",
        "\"impegno\": da 1 (lettura leggera) a 5 (lettura impegnativa).",
        "\"pagine_stimate\": numero di pagine indicativo di un'edizione italiana, oppure null.",
        "\"anno_originale\": anno di prima pubblicazione dell'opera originale (numero), oppure null se incerto.",
        "\"pubblico\": \"ragazzi\" (fino a circa 14 anni), \"adulti\" oppure \"tutti\".",
        "\"simili_a\": fino a 3 titoli famosi (in italiano) che piacciono allo stesso tipo di lettore.",
        "\"affidabilita\": \"alta\" se conosci bene il libro, \"media\" se lo conosci in parte, \"bassa\" se stai deducendo da titolo e genere.",
        `"caratteristiche": un oggetto con queste chiavi, ognuna true, false oppure null se non lo sai con certezza: ${VOCABOLARIO.caratteristiche.join(', ')}.`,
        "  (ambientato_passato = prima del 1900; protagonista_giovane = bambino o ragazzo; storia_vera = basato su fatti reali; trasposizione = ne è stato tratto un film o una serie; premiato = ha vinto premi letterari importanti; racconti = raccolta di racconti.)",
        `"luogo": dove è ambientato, uno tra: ${VOCABOLARIO.luoghi.join(', ')}; oppure null.`,
        `"epoca_ambientazione": quando è ambientato (non quando è stato scritto), uno tra: ${VOCABOLARIO.epoche.join(', ')}; oppure null.`,
        "",
        "\"trama\": da 3 a 5 frasi (massimo 100 parole). Racconta SOLO la storia o, per la saggistica, gli argomenti. Senza finale.",
        "  VIETATO: presentare il libro come oggetto (\"è un romanzo scritto da...\"), nominare editore o genere, frasi promozionali (\"da non perdere\", \"aspetta un nuovo lettore\").",
        "\"autore\": da 3 a 5 frasi (massimo 100 parole): breve biografia, quando ha scritto quest'opera, accenno al contesto storico. Se conosci l'autore ma non il libro, scrivi comunque la biografia senza date dell'opera.",
        "\"anno_scrittura\": come anno_originale ma in testo (es. \"1977\"), oppure \"\".",
        "\"critica\": da 3 a 5 frasi (massimo 100 parole): accoglienza di critica e lettori, punti di forza, eventuali critiche. Premi solo se certi.",
        "",
        "Regole: italiano corretto, testo semplice senza markdown. Non inventare MAI trame, date, premi o giudizi: se non sai, lascia \"\" (o null) e metti affidabilita \"bassa\".",
        "",
        `Titolo: ${libro.titolo}`,
        `Autore: ${primoAutore(libro.autore) || 'n.d.'}`,
        libro.editore ? `Editore della copia in negozio: ${libro.editore}` : '',
        `Genere del negozio (deciso dalla libreria, non cambiarlo): ${libro.genere}`,
        google?.pagine ? `Pagine (da Google Books): ${google.pagine}` : '',
        libro.descrizione ? `\nQuarta di copertina della copia in negozio (fonte più affidabile):\n${libro.descrizione.slice(0, 2000)}` : '',
        google?.descrizione && google.descrizione !== libro.descrizione ? `\nDescrizione editoriale (fonte affidabile):\n${google.descrizione.slice(0, 2000)}` : ''
    ].filter((r) => r !== '').join('\n');
}

// Tiene solo i valori del vocabolario: così l'app può confrontarli con le risposte del survey
const soloVocabolario = (valori, lista, massimo) =>
    [...new Set((Array.isArray(valori) ? valori : []).map((v) => normalizzaTesto(v).replace(/ /g, '_')).filter((v) => lista.includes(v)))].slice(0, massimo);
const daUnoACinque = (v) => { const n = Math.round(Number(v)); return n >= 1 && n <= 5 ? n : null; };

function costruisciVoce(libro, json, google) {
    const riconosciuto = json.riconosciuto !== false;
    const annoOriginale = Number(json.anno_originale) > 0 ? Number(json.anno_originale) : null;
    return {
        titolo: libro.titolo,
        autore: libro.autore,
        generato: new Date().toISOString().slice(0, 10),
        profilo: {
            // il genere viene SEMPRE dai Tag di Calibre, mai dall'IA
            macro: GENERE_PER_ID.get(libro.generi[0])?.macro || 'narrativa',
            generi: [...libro.generi],
            atmosfere: soloVocabolario(json.atmosfere, VOCABOLARIO.atmosfere, 3),
            temi: soloVocabolario(json.temi, VOCABOLARIO.temi, 5),
            contenuti: soloVocabolario(json.contenuti, VOCABOLARIO.contenuti, 4),
            ritmo: daUnoACinque(json.ritmo),
            impegno: daUnoACinque(json.impegno),
            // il numero di pagine "vero" (Google Books) vale più di una stima
            pagine: google?.pagine || (Number(json.pagine_stimate) > 0 ? Math.round(Number(json.pagine_stimate)) : null),
            anno_originale: annoOriginale,
            pubblico: ['ragazzi', 'adulti', 'tutti'].includes(json.pubblico) ? json.pubblico : 'adulti',
            simili_a: (Array.isArray(json.simili_a) ? json.simili_a : []).map(pulisciTesto).filter(Boolean).slice(0, 3),
            affidabilita: !riconosciuto ? 'bassa' : (['alta', 'media', 'bassa'].includes(json.affidabilita) ? json.affidabilita : 'media'),
            // solo true/false: i "non so" (null) non vengono salvati e non penalizzano il libro
            caratteristiche: Object.fromEntries(VOCABOLARIO.caratteristiche
                .map((chiave) => [chiave, json.caratteristiche?.[chiave]])
                .filter(([, valore]) => valore === true || valore === false)),
            luogo: VOCABOLARIO.luoghi.includes(json.luogo) ? json.luogo : null,
            epoca_ambientazione: VOCABOLARIO.epoche.includes(json.epoca_ambientazione) ? json.epoca_ambientazione : null
        },
        scheda: {
            trama: pulisciTrama(pulisciTesto(json.trama)) || pulisciTrama(libro.descrizione) || (google?.descrizione ? pulisciTrama(google.descrizione) : ''),
            autore: limitaFrasi(pulisciTesto(json.autore)),
            anno: pulisciTesto(json.anno_scrittura).slice(0, 20),
            critica: limitaFrasi(pulisciTesto(json.critica))
        }
    };
}

async function salvaAtomico(percorso, dati) {
    const temporaneo = `${percorso}.tmp`;
    await writeFile(temporaneo, JSON.stringify(dati, null, 1), 'utf8');
    await rename(temporaneo, percorso);   // il file non resta mai scritto a metà
}

// ---------- PROGRAMMA ----------
const config = await leggiConfig();
if (!config.GEMINI_API_KEY) {
    console.error('✖ Manca la chiave Gemini: inseriscila in config.js (GEMINI_API_KEY) oppure come variabile d\'ambiente.');
    process.exit(1);
}
if (!existsSync(FILE_CATALOGO)) {
    console.error(`✖ Catalogo non trovato: ${FILE_CATALOGO}`);
    process.exit(1);
}

const grezzo = JSON.parse(await readFile(FILE_CATALOGO, 'utf8'));
ALIAS_GENERI = config.ALIAS_GENERI || {};
INCLUDI_SENZA_GENERE = config.INCLUDI_LIBRI_SENZA_GENERE === true;
const tuttiILibri = Array.isArray(grezzo) ? grezzo : [];
const catalogo = tuttiILibri.filter(libroValido).map(normalizzaLibro);
// resoconto: quanti libri restano fuori e perché (utile per sistemare i Tag in Calibre)
const esclusi = {}, tagNonRiconosciuti = {}, perGenere = {};
tuttiILibri.forEach((libro) => {
    const motivo = motivoEsclusione(libro);
    if (!motivo) return;
    esclusi[motivo] = (esclusi[motivo] || 0) + 1;
    if (motivo === 'genere non più in negozio') elencoTag(libro).forEach((t) => { tagNonRiconosciuti[t] = (tagNonRiconosciuti[t] || 0) + 1; });
});
catalogo.forEach((libro) => { perGenere[libro.genere] = (perGenere[libro.genere] || 0) + 1; });
console.log(`Libri nel file: ${tuttiILibri.length} · nel totem: ${catalogo.length}`);
console.log('  per genere:', perGenere);
if (Object.keys(esclusi).length) console.log('  esclusi:', esclusi);
if (Object.keys(tagNonRiconosciuti).length) console.log('  tag non riconosciuti (aggiungibili in ALIAS_GENERI di config.js):', tagNonRiconosciuti);
const profili = existsSync(FILE_USCITA) ? JSON.parse(await readFile(FILE_USCITA, 'utf8')) : {};

const daFare = [];
const visti = new Set();
for (const libro of catalogo) {
    const chiave = chiaveProfilo(libro);
    if (visti.has(chiave)) continue;            // più copie dello stesso libro = un solo profilo
    visti.add(chiave);
    // si rifanno anche i profili creati con la versione precedente (senza le caratteristiche sì/no)
    if (!FORZA && profili[chiave] && profili[chiave].generato !== 'esempio' && profili[chiave].profilo?.caratteristiche) continue;
    daFare.push({ chiave, libro });
}
const lotto = daFare.slice(0, LIMITE);
console.log(`Catalogo: ${catalogo.length} libri validi · già arricchiti: ${visti.size - daFare.length} · da fare ora: ${lotto.length}`);

let fatti = 0, errori = 0;
const inizio = Date.now();
for (const { chiave, libro } of lotto) {
    const numero = `[${fatti + errori + 1}/${lotto.length}]`;
    try {
        let google = null;
        try { google = await datiGoogleBooks(libro, config); } catch (e) { console.warn(`   Google Books non disponibile: ${e.message}`); }
        const json = await chiediGemini(promptArricchimento(libro, google), config);
        profili[chiave] = costruisciVoce(libro, json, google);
        await salvaAtomico(FILE_USCITA, profili);
        fatti++;
        const p = profili[chiave].profilo;
        console.log(`${numero} ✔ ${libro.titolo} — ${[...p.generi, ...p.atmosfere].join(', ') || p.macro} · affidabilità ${p.affidabilita}`);
    } catch (e) {
        errori++;
        console.warn(`${numero} ✖ ${libro.titolo}: ${e.message}`);
        if (/API key|PERMISSION_DENIED|HTTP 40[13]/i.test(e.message)) {
            console.error('Errore di chiave o permessi: interrompo. Controlla GEMINI_API_KEY in config.js.');
            break;
        }
    }
    await attendi(PAUSA_MS);
}
const minuti = ((Date.now() - inizio) / 60000).toFixed(1);
console.log(`\nFatto in ${minuti} minuti: ${fatti} profili creati, ${errori} errori. File: ${FILE_USCITA}`);
if (errori) console.log('Rilancia lo stesso comando per riprovare solo i libri mancanti.');
