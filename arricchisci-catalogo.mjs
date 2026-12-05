#!/usr/bin/env node
// =====================================================================
// FLAMINGO - PROFILI DEI LIBRI PER CERCAMI (da lanciare sul computer, NON sul totem)
// Nessuna intelligenza artificiale e nessuna chiave obbligatoria.
//
// Per ogni libro valido (con un genere del negozio, esclusi i tag "Magazzino") crea il profilo che CERCAMI
// confronta con le risposte del cliente (atmosfere, temi, caratteristiche, pagine, anno...) e la trama della scheda.
// Il risultato va in profili_libri.json, che il totem legge all'avvio.
//
// DA DOVE VENGONO I DATI (in ordine di affidabilità):
//   1. I TAG DI CALIBRE scelti dal libraio, oltre al genere. Esempi di tag riconosciuti:
//        atmosfere:  Suspense, Mistero, Meraviglia, Avventura, Romantica, Leggera, Ironica, Riflessiva,
//                    Malinconica, Inquietante, Epica
//        temi:       Amore, Amicizia, Famiglia, Crescita, Potere, Guerra, Giustizia, Crimine, Viaggio, Natura,
//                    Memoria, Identità, Società, Politica, Religione, Scienza, Tecnologia, Arte, Filosofia,
//                    Psicologia, Economia, Magia, Morte, Libertà
//        contenuti:  Violenza, Horror, Finale triste, Sesso esplicito
//        caratteristiche: Ambientato in Italia, Ambientato nel passato, Ambientato nel futuro, Mondo immaginario,
//                    Protagonista donna, Protagonista giovane, Protagonista animale, Storia vera, Indagine,
//                    Storia d'amore, Saga familiare, Prima persona, Lieto fine, Umorismo, Saga, Film,
//                    Premiato, Autore italiano, Racconti
//        ritmo e impegno: Ritmo lento, Ritmo medio, Ritmo veloce, Lettura leggera, Lettura impegnativa
//        altro:      Per tutti (adatto anche ai ragazzi) · "Simile a: Il nome della rosa"
//      (maiuscole e accenti non contano; si può anche scrivere "Tema: Amore" o "Atmosfera: Suspense")
//   2. PAROLE CHIAVE nella quarta di copertina (Calibre) e nella descrizione dell'editore (Google Books):
//      es. "commissario", "omicidio" → Indagine, Crimine. Automatico ma approssimativo: pesa meno dei tag.
//   3. GOOGLE BOOKS e OPEN LIBRARY (gratuiti): numero di pagine, anno della prima edizione, descrizione.
//
// Le ricerche online si fanno una volta sola per libro e restano in cache_arricchimento.json:
// rilanciare lo script dopo aver cambiato i tag in Calibre è velocissimo.
//
// REQUISITI: Node.js 18 o successivo (https://nodejs.org). Nessun pacchetto da installare.
//
// USO (dalla cartella del progetto):
//   node importa-opf.mjs                  → prima: legge Calibre e crea catalogo.json e copertine/
//   node arricchisci-catalogo.mjs         → poi: crea/aggiorna profili_libri.json
//   node arricchisci-catalogo.mjs --resoconto     → crea anche libri_da_etichettare.csv (libri con pochi dati)
//   node arricchisci-catalogo.mjs --senza-rete    → solo tag e parole chiave, nessuna ricerca online
//   node arricchisci-catalogo.mjs --limite 50     → al massimo 50 ricerche online in questo giro
//   node arricchisci-catalogo.mjs --aggiorna-rete → ripete le ricerche online anche per i libri già cercati
//   node arricchisci-catalogo.mjs --forza         → ricalcola anche i profili "manuale" ed "esempio"
//   node arricchisci-catalogo.mjs --catalogo catalogo_calibre.json   → usa un altro file di catalogo
//
// PROFILI SCRITTI A MANO: una voce di profili_libri.json con  "generato": "manuale"  non viene mai sovrascritta
// (lì si possono anche scrivere a mano "autore" e "critica" nella scheda).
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
const FILE_CACHE = 'cache_arricchimento.json';
const FILE_RESOCONTO = 'libri_da_etichettare.csv';
const LIMITE = Number(opzione('limite', '0')) || Infinity;
const PAUSA_MS = Number(opzione('pausa', '600'));       // pausa tra una ricerca online e l'altra
const SENZA_RETE = argomenti.includes('--senza-rete');
const AGGIORNA_RETE = argomenti.includes('--aggiorna-rete');
const FORZA = argomenti.includes('--forza');
const RESOCONTO = argomenti.includes('--resoconto');

// ---------- CONFIGURAZIONE (da config.js, come l'app) ----------
async function leggiConfig() {
    const config = {};
    if (existsSync('config.js')) {
        const finestra = {};
        vm.runInNewContext(await readFile('config.js', 'utf8'), { window: finestra });
        Object.assign(config, finestra.FLAMINGO_CONFIG || {});
    }
    if (process.env.GOOGLE_BOOKS_API_KEY) config.GOOGLE_BOOKS_API_KEY = process.env.GOOGLE_BOOKS_API_KEY;
    return config;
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

// Profilo minimo dato dal solo genere (identico a PROFILO_DA_GENERE_CERCAMI in index.html)
const PROFILO_DA_GENERE = {
    rosa: { atmosfere: ['romantica'], temi: ['amore'] },
    thriller: { atmosfere: ['suspense', 'mistero'], temi: ['crimine'] },
    psicologia_medicina: { temi: ['psicologia', 'scienza'] },
    saggistica: { temi: ['societa'] },
    biografia: { temi: ['biografia', 'memoria'] },
    storia: { temi: ['storia'] },
    romanzi_storici: { atmosfere: ['epica'], temi: ['storia'] },
    ragazzi: { temi: ['crescita'], pubblico: 'ragazzi' },
    fantasy_fantascienza: { atmosfere: ['meraviglia'] }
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
    const generi = generiNegozioLibro(libro);
    return {
        titolo: libro.titolo ?? libro.title ?? '',
        autore: String(libro.autore ?? (Array.isArray(libro.authors) ? libro.authors.join(' & ') : libro.authors) ?? '')
            .split(/\s*&\s*/).map(primoAutore).filter(Boolean).join(' & '),
        editore: libro.editore ?? libro.publisher ?? '',
        generi,
        genere: GENERE_PER_ID.get(generi[0])?.nome || '',
        tags,
        isbn: libro.isbn || '',
        serie: libro.series || libro.serie || '',
        // colonna personalizzata di Calibre con il numero di pagine (es. plugin "Count Pages"), se esiste
        pagine: Number(libro['#pagine'] ?? libro['#pages'] ?? libro.pagine) || null,
        // quarta di copertina di Calibre (campo "comments" / dc:description dell'OPF)
        descrizione: pulisciTesto(libro.trama ?? libro.comments ?? libro.descrizione ?? '')
    };
}

// ---------- I GENERI DEL NEGOZIO (identici a GENERI_NEGOZIO in index.html) ----------
// Un libro entra nel totem solo se almeno uno dei suoi Tag di Calibre è uno di questi generi.
// Per far valere un tag con un nome diverso, aggiungilo in config.js:
//   ALIAS_GENERI: { "Gialli": "Thriller", "Avventura": "Narrativa Generale" }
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

// =====================================================================
// 1. TAG DI CALIBRE → PROFILO
// Ogni tag (normalizzato: minuscole, senza accenti) può valere più cose insieme.
// =====================================================================
const TAG_PROFILO = new Map();
const tagVale = (nomi, ...azioni) => nomi.forEach((nome) => TAG_PROFILO.set(normalizzaTesto(nome), azioni));
// le parole del vocabolario valgono così come sono ("Suspense", "Identità", "Finale triste"...)
VOCABOLARIO.atmosfere.forEach((v) => tagVale([v.replace(/_/g, ' ')], ['atmosfere', v]));
VOCABOLARIO.temi.forEach((v) => tagVale([v.replace(/_/g, ' ')], ['temi', v]));
VOCABOLARIO.contenuti.forEach((v) => tagVale([v.replace(/_/g, ' ')], ['contenuti', v]));
// sinonimi e caratteristiche, scritti come li scriverebbe un libraio
tagVale(['romantico', 'sentimentale'], ['atmosfere', 'romantica']);
tagVale(['ironico', 'ironia'], ['atmosfere', 'ironica']);
tagVale(['leggero', 'lettura leggera'], ['atmosfere', 'leggera'], ['impegno', 1]);
tagVale(['riflessivo'], ['atmosfere', 'riflessiva']);
tagVale(['malinconico'], ['atmosfere', 'malinconica']);
tagVale(['epico'], ['atmosfere', 'epica']);
tagVale(['horror', 'orrore'], ['contenuti', 'horror'], ['atmosfere', 'inquietante']);
tagVale(['violento', 'scene violente'], ['contenuti', 'violenza']);
tagVale(['erotico'], ['contenuti', 'sesso_esplicito']);
tagVale(['magia', 'soprannaturale', 'magico'], ['temi', 'magia'], ['caratteristiche', 'magia_soprannaturale']);
tagVale(['guerra'], ['temi', 'guerra'], ['caratteristiche', 'guerra']);
tagVale(['viaggio', 'viaggi'], ['temi', 'viaggio'], ['caratteristiche', 'viaggio']);
tagVale(['ambientato in italia', 'ambientazione italiana', 'italia'], ['caratteristiche', 'ambientato_italia'], ['luogo', 'italia']);
tagVale(['ambientato in citta', 'citta'], ['caratteristiche', 'ambientato_citta']);
tagVale(['ambientato nel passato', 'passato'], ['caratteristiche', 'ambientato_passato']);
tagVale(['ambientato nel futuro', 'futuro', 'distopia', 'distopico'], ['caratteristiche', 'ambientato_futuro'], ['epoca', 'futuro']);
tagVale(['mondo immaginario', 'mondo fantastico'], ['caratteristiche', 'mondo_immaginario'], ['luogo', 'immaginario']);
tagVale(['protagonista donna', 'protagonista femminile'], ['caratteristiche', 'protagonista_donna']);
tagVale(['protagonista giovane', 'protagonista ragazzo', 'protagonista ragazza', 'protagonista bambino'], ['caratteristiche', 'protagonista_giovane']);
tagVale(['protagonista animale', 'animali'], ['caratteristiche', 'protagonista_animale']);
tagVale(['storia vera', 'fatti reali', 'tratto da una storia vera'], ['caratteristiche', 'storia_vera']);
tagVale(['indagine', 'giallo', 'poliziesco', 'investigativo', 'detective'], ['caratteristiche', 'indagine'], ['atmosfere', 'mistero']);
tagVale(["storia d'amore"], ['caratteristiche', 'storia_amore'], ['temi', 'amore']);
tagVale(['saga familiare', 'generazioni'], ['caratteristiche', 'famiglia_generazioni'], ['temi', 'famiglia']);
tagVale(['prima persona', 'narrato in prima persona'], ['caratteristiche', 'prima_persona']);
tagVale(['lieto fine', 'finale lieto'], ['caratteristiche', 'finale_lieto']);
tagVale(['umorismo', 'umoristico', 'divertente', 'comico'], ['caratteristiche', 'umorismo'], ['atmosfere', 'ironica']);
tagVale(['saga', 'serie', 'trilogia'], ['caratteristiche', 'saga_serie']);
tagVale(['film', 'serie tv', 'trasposizione', 'dal libro il film'], ['caratteristiche', 'trasposizione']);
tagVale(['premiato', 'premio strega', 'premio campiello', 'premio nobel', 'premio pulitzer', 'premio bancarella', 'premio goncourt', 'booker prize'], ['caratteristiche', 'premiato']);
tagVale(['autore italiano', 'autrice italiana', 'letteratura italiana'], ['caratteristiche', 'autore_italiano']);
tagVale(['racconti', 'raccolta di racconti'], ['caratteristiche', 'racconti']);
tagVale(['europa'], ['luogo', 'europa']);
tagVale(['america', 'americhe', 'stati uniti'], ['luogo', 'americhe']);
tagVale(['asia', 'africa', 'medio oriente'], ['luogo', 'asia_africa']);
tagVale(['antichita', 'mondo antico'], ['epoca', 'antica'], ['caratteristiche', 'ambientato_passato']);
tagVale(['ottocento', 'settecento', 'rinascimento'], ['epoca', 'moderna'], ['caratteristiche', 'ambientato_passato']);
tagVale(['novecento'], ['epoca', 'novecento']);
tagVale(['contemporaneo', 'oggi'], ['epoca', 'oggi']);
tagVale(['ritmo lento', 'lento'], ['ritmo', 2]);
tagVale(['ritmo medio'], ['ritmo', 3]);
tagVale(['ritmo veloce', 'ritmo serrato', 'incalzante'], ['ritmo', 5]);
tagVale(['lettura impegnativa', 'impegnativo', 'impegnativa'], ['impegno', 5]);
tagVale(['lettura media'], ['impegno', 3]);
tagVale(['per tutti', 'adatto a tutti'], ['pubblico', 'tutti']);
for (let n = 1; n <= 5; n++) { tagVale([`ritmo ${n}`], ['ritmo', n]); tagVale([`impegno ${n}`], ['impegno', n]); }

const PREFISSI_TAG = /^(?:atmosfera|atmosfere|tema|temi|contenuto|contenuti|caratteristica|caratteristiche|luogo|epoca|ambientazione)\s+/;

function datiDaiTag(tags) {
    const d = { atmosfere: [], temi: [], contenuti: [], caratteristiche: {}, luogo: null, epoca: null, ritmo: null, impegno: null, pubblico: null, simili_a: [], quanti: 0 };
    tags.forEach((tag) => {
        const simile = String(tag).match(/^\s*simile\s+a\s*:?\s*(.+)$/i);
        if (simile) { d.simili_a.push(simile[1].trim()); d.quanti++; return; }
        const chiave = normalizzaTesto(tag);
        const azioni = TAG_PROFILO.get(chiave) || TAG_PROFILO.get(chiave.replace(PREFISSI_TAG, ''));
        if (!azioni) return;
        d.quanti++;
        azioni.forEach(([campo, valore]) => {
            if (Array.isArray(d[campo])) { if (!d[campo].includes(valore)) d[campo].push(valore); }
            else if (campo === 'caratteristiche') d.caratteristiche[valore] = true;
            else d[campo] = valore;
        });
    });
    return d;
}

// =====================================================================
// 2. PAROLE CHIAVE NELLE DESCRIZIONI → PROFILO
// "parola" = parola intera; "radice*" = qualsiasi parola che inizia così (es. "omicid*" → omicidio, omicidi).
// Il testo è già senza accenti e in minuscolo. Contano solo i ritrovamenti, mai le assenze.
// =====================================================================
const PAROLE_CHIAVE = {
    atmosfere: {
        suspense: ['suspense', 'tension*', 'thriller', 'mozzafiato', 'colpi di scena', 'colpo di scena', 'adrenalin*', 'fiato sospeso', 'corsa contro il tempo'],
        mistero: ['mister*', 'enigm*', 'segreto', 'segreti', 'indagin*', 'detective', 'investigat*', 'commissari*', 'ispettor*', 'mystery'],
        meraviglia: ['magia', 'magico', 'magica', 'magici', 'meraviglios*', 'incantat*', 'incantesim*', 'fiaba', 'fiabe', 'drago', 'draghi', 'creature fantastiche', 'fairy'],
        avventura: ['avventur*', 'spedizion*', 'esplorator*', 'pirat*', 'tesoro', 'adventure*'],
        romantica: ['romantic*', 'innamor*', 'passione', 'love story', 'romance'],
        leggera: ['divertent*', 'spensierat*', 'commedia', 'esilarant*', 'brillante', 'feel good'],
        ironica: ['ironi*', 'umoris*', 'comico', 'comica', 'sarcas*', 'satir*', 'humor*'],
        riflessiva: ['riflession*', 'interiorita', 'introspe*', 'esistenz*', 'senso della vita', 'meditazion*'],
        malinconica: ['malincon*', 'nostalgi*', 'rimpiant*', 'solitudin*', 'lutto'],
        inquietante: ['inquietant*', 'orrore', 'terrore', 'incubo', 'incubi', 'horror', 'mostro', 'mostri', 'fantasm*', 'demon*', 'maledizion*', 'sinistr*', 'vampir*', 'zombi*'],
        epica: ['epic*', 'epopea', 'saga', 'eroe', 'eroi', 'eroic*', 'battaglia', 'battaglie', 'regno', 'regni', 'leggend*']
    },
    temi: {
        amore: ['amore', 'amori', 'innamor*', 'amante', 'amanti', 'passione', 'love'],
        amicizia: ['amicizi*', 'amico', 'amica', 'amici', 'amiche', 'friendship'],
        famiglia: ['famigli*', 'madre', 'padre', 'genitori', 'figlio', 'figlia', 'figli', 'fratell*', 'sorella', 'sorelle', 'nonno', 'nonna', 'marito', 'moglie', 'family'],
        crescita: ['crescit*', 'crescere', 'adolescen*', 'infanzia', 'giovinezza', 'romanzo di formazione', 'coming of age'],
        potere: ['potere', 'poteri', 'dittat*', 'tiranni*', 'regime', 'trono', 'corona', 'power'],
        guerra: ['guerra', 'guerre', 'bellic*', 'soldat*', 'esercit*', 'trincea', 'nazis*', 'fascis*', 'partigian*', 'olocausto', 'shoah', 'war'],
        giustizia: ['giustizia', 'ingiustizi*', 'processo', 'tribunal*', 'avvocat*', 'giudice', 'innocen*', 'justice'],
        crimine: ['crimin*', 'omicid*', 'assassin*', 'delitt*', 'killer', 'mafia', 'camorra', 'ndrangheta', 'rapina', 'cadavere', 'polizia', 'crime', 'murder'],
        viaggio: ['viaggi*', 'traversata', 'travel*', 'journey'],
        natura: ['natura', 'ambiente', 'animali', 'foresta', 'bosco', 'boschi', 'montagn*', 'oceano', 'nature', 'wildlife'],
        memoria: ['memoria', 'memorie', 'ricordi', 'ricordo', 'memory'],
        identita: ['identita', 'se stesso', 'se stessa', 'identity'],
        societa: ['societa', 'sociale', 'sociali', 'comunita', 'borghes*', 'emarginat*', 'periferi*', 'society'],
        politica: ['politic*', 'parlament*', 'elezion*', 'democrazi*', 'rivoluzion*'],
        religione: ['religion*', 'religios*', 'fede', 'chiesa', 'dio', 'monaster*', 'monaco', 'sacerdot*', 'prete', 'spiritual*', 'bibbia', 'vangel*', 'islam', 'buddh*'],
        scienza: ['scienz*', 'scientific*', 'fisica', 'biologi*', 'chimic*', 'matematic*', 'evoluzion*', 'universo', 'cervello', 'science'],
        tecnologia: ['tecnolog*', 'computer', 'robot*', 'intelligenza artificiale', 'digitale', 'internet', 'informatic*', 'technology'],
        storia: ['storico', 'storica', 'storici', 'storiche', 'secolo', 'medioev*', 'rinasciment*', 'risorgiment*', 'impero romano', 'history', 'historical'],
        arte: ['arte', 'artista', 'artisti', 'pittor*', 'pittura', 'scultor*', 'museo', 'musica', 'musicist*'],
        filosofia: ['filosof*', 'etica', 'philosoph*'],
        psicologia: ['psicolog*', 'psichi*', 'mente', 'ansia', 'depression*', 'terapia', 'psych*'],
        biografia: ['biografi*', 'autobiograf*', 'memoir', 'biography'],
        economia: ['economi*', 'finanz*', 'mercato', 'mercati', 'denaro', 'banca', 'capitalis*'],
        magia: ['magia', 'magie', 'magico', 'magica', 'stregon*', 'strega', 'streghe', 'incantesim*', 'mago', 'maghi', 'wizard*', 'witch*', 'magic'],
        morte: ['morte', 'morire', 'muore', 'lutto', 'death'],
        liberta: ['liberta', 'freedom']
    },
    contenuti: {
        violenza: ['violen*', 'brutal*', 'sangue', 'sanguinos*', 'massacr*', 'tortur*', 'stupro', 'strage'],
        horror: ['horror', 'orrore', 'mostruos*', 'demon*', 'zombi*', 'vampir*', 'possessione']
    },
    caratteristiche: {
        ambientato_italia: ['italia', 'italy', 'roma', 'milano', 'napoli', 'venezia', 'firenze', 'torino', 'genova', 'bologna', 'palermo', 'sicilia', 'sardegna', 'toscana', 'puglia', 'calabria', 'piemonte', 'veneto', 'trieste'],
        indagine: ['indagin*', 'detective', 'investigat*', 'commissari*', 'ispettor*', 'poliziesc*', 'mystery'],
        magia_soprannaturale: ['magia', 'magie', 'magico', 'magica', 'soprannatural*', 'fantasm*', 'vampir*', 'strega', 'streghe', 'stregon*', 'incantesim*', 'supernatural'],
        guerra: ['guerra', 'guerre', 'soldat*', 'trincea', 'nazis*', 'partigian*', 'war'],
        viaggio: ['viaggio', 'viaggi', 'traversata', 'journey'],
        storia_vera: ['storia vera', 'fatti reali', 'realmente accadut*', 'basato su fatti', 'fatti realmente', 'true story'],
        ambientato_futuro: ['distopi*', 'dystopi*', 'astronav*', 'galassi*', 'pianeta', 'pianeti', 'postapocalitt*', 'post apocalitt*'],
        umorismo: ['umoris*', 'esilarant*', 'spassos*', 'humor*'],
        protagonista_giovane: ['ragazzino', 'ragazzina', 'bambino', 'bambina', 'adolescente', 'undicenne', 'dodicenne', 'tredicenne', 'quattordicenne', 'quindicenne', 'sedicenne'],
        protagonista_donna: ['eroina', 'protagonista femminile', 'giovane donna'],
        saga_serie: ['saga', 'trilogia', 'primo volume', 'secondo volume', 'terzo volume'],
        racconti: ['racconti', 'antologia', 'short stories'],
        ambientato_passato: ['ottocento', 'settecento', 'seicento', 'cinquecento', 'medioev*', 'rinasciment*', 'antica roma', 'antica grecia', 'vittorian*', 'risorgiment*'],
        famiglia_generazioni: ['generazioni', 'saga familiare', 'dinastia'],
        storia_amore: ['storia d amore', 'innamor*', 'love story', 'romance']
    }
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// ogni voce diventa una sola espressione regolare: \b(?:parola\b|radice\w*)
const regolaParole = (parole) => new RegExp(`\\b(?:${parole.map((p) => p.endsWith('*')
    ? `${escapeRegex(normalizzaTesto(p.slice(0, -1)))}\\w*`
    : `${escapeRegex(normalizzaTesto(p))}\\b`).join('|')})`, 'g');
const REGOLE = Object.fromEntries(Object.entries(PAROLE_CHIAVE).map(([campo, voci]) =>
    [campo, Object.entries(voci).map(([valore, parole]) => ({ valore, regola: regolaParole(parole) }))]));

// Restituisce i valori trovati per campo, ordinati dal più citato
function datiDalleParole(testo) {
    const t = ` ${normalizzaTesto(testo)} `;
    const risultato = {};
    Object.entries(REGOLE).forEach(([campo, voci]) => {
        risultato[campo] = voci
            .map(({ valore, regola }) => ({ valore, volte: (t.match(regola) || []).length }))
            .filter((voce) => voce.volte > 0)
            .sort((a, b) => b.volte - a.volte)
            .map((voce) => voce.valore);
    });
    return risultato;
}

// =====================================================================
// 3. RICERCHE ONLINE GRATUITE: GOOGLE BOOKS E OPEN LIBRARY
// =====================================================================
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
        console.warn(`   … ${risposta.status === 429 ? 'troppe richieste' : 'errore di rete'}, riprovo tra ${attesa / 1000}s`);
        await attendi(attesa);
    }
}

function titoloCorrisponde(trovato, cercato) {
    const t = normalizzaTesto(trovato), c = normalizzaTesto(cercato);
    return !!t && !!c && (t === c || t.startsWith(c + ' ') || c.startsWith(t + ' '));
}
function autoreCorrisponde(autori, autore) {
    const cognome = normalizzaTesto(cognomeAutore(autore));
    return !cognome || (autori || []).some((a) => normalizzaTesto(a).split(' ').includes(cognome));
}

// Google Books: numero di pagine, anno più antico visto e descrizione editoriale (solo se titolo e autore corrispondono)
async function datiGoogleBooks(libro, config) {
    const cognome = cognomeAutore(libro.autore);
    const query = libro.isbn ? `isbn:${String(libro.isbn).replace(/[^0-9Xx]/g, '')}` : `intitle:"${libro.titolo}"` + (cognome ? ` inauthor:${cognome}` : '');
    const parametri = new URLSearchParams({ q: query, maxResults: '20', printType: 'books' });
    if (config.GOOGLE_BOOKS_API_KEY) parametri.set('key', config.GOOGLE_BOOKS_API_KEY);
    const dati = await fetchJson(`https://www.googleapis.com/books/v1/volumes?${parametri}`);
    const adatti = (dati.items || []).map((item) => item.volumeInfo || {})
        .filter((info) => libro.isbn || (titoloCorrisponde(info.title, libro.titolo) && autoreCorrisponde(info.authors, libro.autore)));
    if (!adatti.length) return null;
    const italianiPrima = (a, b) => (b.language === 'it') - (a.language === 'it');
    const conPagine = adatti.filter((i) => i.pageCount > 0).sort(italianiPrima);
    const anni = adatti.map((i) => parseInt(String(i.publishedDate || '').slice(0, 4), 10)).filter((a) => a > 0);
    const descrizione = adatti.filter((i) => i.description).sort(italianiPrima)[0]?.description || '';
    return {
        pagine: conPagine[0]?.pageCount || null,
        primoAnnoVisto: anni.length ? Math.min(...anni) : null,
        descrizione: pulisciTesto(descrizione).slice(0, 3000),
        categorie: [...new Set(adatti.flatMap((i) => i.categories || []))].slice(0, 10)
    };
}

// Open Library: anno della PRIMA edizione (più affidabile di Google), pagine medie, soggetti (in inglese)
async function datiOpenLibrary(libro) {
    const parametri = new URLSearchParams({ title: libro.titolo, limit: '10', fields: 'title,author_name,first_publish_year,number_of_pages_median,subject' });
    const cognome = cognomeAutore(libro.autore);
    if (cognome) parametri.set('author', cognome);
    const dati = await fetchJson(`https://openlibrary.org/search.json?${parametri}`, { headers: { 'User-Agent': 'totem-libreria/1.0' } });
    const adatti = (dati.docs || []).filter((doc) => titoloCorrisponde(doc.title, libro.titolo) && autoreCorrisponde(doc.author_name, libro.autore));
    if (!adatti.length) return null;
    const anni = adatti.map((doc) => doc.first_publish_year).filter((a) => a > 0);
    return {
        anno: anni.length ? Math.min(...anni) : null,
        pagine: adatti.find((doc) => doc.number_of_pages_median > 0)?.number_of_pages_median || null,
        soggetti: [...new Set(adatti.flatMap((doc) => (doc.subject || []).slice(0, 15)))].slice(0, 30)
    };
}

// =====================================================================
// COSTRUZIONE DEL PROFILO
// =====================================================================
const unisci = (massimo, ...liste) => [...new Set(liste.flat().filter(Boolean))].slice(0, massimo);

function costruisciVoce(libro, rete) {
    const google = rete?.google || null, ol = rete?.openlibrary || null;
    const tag = datiDaiTag(libro.tags);
    const testo = [libro.descrizione, google?.descrizione, ...(google?.categorie || []), ...(ol?.soggetti || [])].filter(Boolean).join(' . ');
    const parole = datiDalleParole(testo);
    const daGenere = libro.generi.map((id) => PROFILO_DA_GENERE[id] || {});

    // caratteristiche: i tag del libraio, poi le parole chiave (solo "sì": un'assenza non vuol dire "no")
    const caratteristiche = { ...tag.caratteristiche };
    parole.caratteristiche.forEach((chiave) => { if (!(chiave in caratteristiche)) caratteristiche[chiave] = true; });
    if (libro.serie) caratteristiche.saga_serie = true;   // Calibre sa se il libro fa parte di una serie
    if (libro.generi.includes('biografia') || libro.generi.includes('storia')) caratteristiche.storia_vera ??= true;

    const annoOriginale = ol?.anno || google?.primoAnnoVisto || null;
    // un libro scritto prima del 1900 è quasi sempre ambientato prima del 1900 (fantascienza a parte)
    if (annoOriginale && annoOriginale < 1900 && !libro.generi.includes('fantasy_fantascienza')) caratteristiche.ambientato_passato ??= true;

    const atmosfere = unisci(3, tag.atmosfere, parole.atmosfere, ...daGenere.map((g) => g.atmosfere || []));
    const temi = unisci(5, tag.temi, parole.temi, ...daGenere.map((g) => g.temi || []));
    const contenuti = unisci(4, tag.contenuti, parole.contenuti);

    // affidabilità: alta = il libraio ha messo almeno 3 etichette; media = la descrizione dice parecchio; bassa = poco o niente
    const trovateNelTesto = parole.atmosfere.length + parole.temi.length + parole.caratteristiche.length;
    const affidabilita = tag.quanti >= 3 ? 'alta' : (tag.quanti + trovateNelTesto >= 4 && testo.length > 200) ? 'media' : 'bassa';

    const tramaCalibre = pulisciTrama(libro.descrizione);
    const tramaEditore = google?.descrizione ? pulisciTrama(google.descrizione) : '';
    const fonti = [tag.quanti && 'tag', trovateNelTesto && 'parole chiave', google && 'google books', ol && 'open library'].filter(Boolean);

    return {
        titolo: libro.titolo,
        autore: libro.autore,
        generato: new Date().toISOString().slice(0, 10),
        fonti,
        profilo: {
            // il genere viene SEMPRE dai Tag di Calibre
            macro: GENERE_PER_ID.get(libro.generi[0])?.macro || 'narrativa',
            generi: [...libro.generi],
            atmosfere, temi, contenuti,
            ritmo: tag.ritmo,
            impegno: tag.impegno,
            pagine: libro.pagine || google?.pagine || ol?.pagine || null,
            anno_originale: annoOriginale,
            pubblico: tag.pubblico || (libro.generi.includes('ragazzi') ? 'ragazzi' : 'adulti'),
            simili_a: tag.simili_a.slice(0, 5),
            affidabilita,
            caratteristiche: Object.fromEntries(Object.entries(caratteristiche).filter(([chiave, v]) => VOCABOLARIO.caratteristiche.includes(chiave) && typeof v === 'boolean')),
            luogo: tag.luogo || (caratteristiche.ambientato_italia ? 'italia' : null),
            epoca_ambientazione: tag.epoca || (caratteristiche.ambientato_futuro ? 'futuro' : null)
        },
        scheda: tramaCalibre
            ? { trama: tramaCalibre, fonteTrama: 'catalogo' }
            : tramaEditore ? { trama: tramaEditore, fonteTrama: 'editore' } : {}
    };
}

// Cosa manca a un libro con pochi dati (per il file libri_da_etichettare.csv)
function cosaManca(voce) {
    const p = voce.profilo;
    const mancano = [];
    if (!voce.fonti.includes('tag')) mancano.push('tag di atmosfera e temi');
    if (!p.pagine) mancano.push('pagine');
    if (!p.anno_originale) mancano.push('anno');
    if (!voce.scheda?.trama) mancano.push('trama (commenti in Calibre)');
    return mancano.join(', ');
}

async function salvaAtomico(percorso, dati) {
    const temporaneo = `${percorso}.tmp`;
    await writeFile(temporaneo, typeof dati === 'string' ? dati : JSON.stringify(dati, null, 1), 'utf8');
    await rename(temporaneo, percorso);   // il file non resta mai scritto a metà
}

// =====================================================================
// PROGRAMMA
// =====================================================================
const config = await leggiConfig();
if (!existsSync(FILE_CATALOGO)) {
    console.error(`✖ Catalogo non trovato: ${FILE_CATALOGO}. Prima lancia:  node importa-opf.mjs`);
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
const cache = existsSync(FILE_CACHE) ? JSON.parse(await readFile(FILE_CACHE, 'utf8')) : {};

// un solo profilo per titolo+autore (più copie dello stesso libro)
const unici = new Map();
catalogo.forEach((libro) => { if (!unici.has(chiaveProfilo(libro))) unici.set(chiaveProfilo(libro), libro); });

// --- ricerche online: solo per i libri mai cercati (o tutti con --aggiorna-rete) ---
if (!SENZA_RETE) {
    const daCercare = [...unici].filter(([chiave]) => AGGIORNA_RETE || !cache[chiave]).slice(0, LIMITE);
    if (daCercare.length) console.log(`\nRicerche online (Google Books + Open Library): ${daCercare.length} libri, circa ${Math.ceil(daCercare.length * (PAUSA_MS + 900) / 60000)} minuti. Si può interrompere con Ctrl+C e riprendere.`);
    let fatte = 0;
    for (const [chiave, libro] of daCercare) {
        const voce = { data: new Date().toISOString().slice(0, 10), google: null, openlibrary: null };
        let erroreDiRete = false;
        try { voce.google = await datiGoogleBooks(libro, config); } catch (e) { erroreDiRete = true; console.warn(`   Google Books (${libro.titolo}): ${e.message}`); }
        try { voce.openlibrary = await datiOpenLibrary(libro); } catch (e) { erroreDiRete = true; console.warn(`   Open Library (${libro.titolo}): ${e.message}`); }
        fatte++;
        // con un errore di rete non si salva: il libro verrà ricercato al prossimo giro
        if (!erroreDiRete) {
            cache[chiave] = voce;
            if (fatte % 10 === 0) await salvaAtomico(FILE_CACHE, cache);
        }
        console.log(`[${fatte}/${daCercare.length}] ${voce.google || voce.openlibrary ? '✔' : '·'} ${libro.titolo}`);
        await attendi(PAUSA_MS);
    }
    await salvaAtomico(FILE_CACHE, cache);
}

// --- profili: ricalcolati ogni volta dai tag attuali (veloce, nessuna ricerca online) ---
let creati = 0, protetti = 0;
const perAffidabilita = { alta: 0, media: 0, bassa: 0 };
const daEtichettare = [];
for (const [chiave, libro] of unici) {
    const esistente = profili[chiave];
    if (!FORZA && (esistente?.generato === 'manuale' || esistente?.generato === 'esempio')) { protetti++; continue; }
    const voce = costruisciVoce(libro, cache[chiave]);
    profili[chiave] = voce;
    creati++;
    perAffidabilita[voce.profilo.affidabilita]++;
    if (voce.profilo.affidabilita === 'bassa') daEtichettare.push({ libro, voce });
}
await salvaAtomico(FILE_USCITA, profili);

console.log(`\n✔ ${FILE_USCITA}: ${creati} profili aggiornati${protetti ? `, ${protetti} scritti a mano lasciati com'erano` : ''}.`);
console.log(`  affidabilità → alta (tag del libraio): ${perAffidabilita.alta} · media (dalla descrizione): ${perAffidabilita.media} · bassa (quasi solo il genere): ${perAffidabilita.bassa}`);
if (RESOCONTO) {
    const csv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const righe = [['Titolo', 'Autore', 'Genere', 'Cosa manca'].map(csv).join(';')]
        .concat(daEtichettare.map(({ libro, voce }) => [libro.titolo, libro.autore, libro.genere, cosaManca(voce)].map(csv).join(';')));
    await salvaAtomico(FILE_RESOCONTO, '﻿' + righe.join('\n'));   // ﻿: Excel legge bene gli accenti
    console.log(`  ${FILE_RESOCONTO}: ${daEtichettare.length} libri a cui conviene aggiungere qualche tag in Calibre.`);
} else if (perAffidabilita.bassa) {
    console.log('  Per l\'elenco dei libri da etichettare:  node arricchisci-catalogo.mjs --resoconto');
}
