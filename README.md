# AudioMosh

Web app per fare **datamoshing**, **loop** ed **effetti** su file audio, con **multitraccia**, **cross-mosh** tra tracce e **stem splitter**, direttamente nel browser.
È fatta di soli file statici (HTML, CSS, JavaScript), senza dipendenze né build, quindi funziona su **GitHub Pages**.
L'audio viene elaborato in locale: nessun file viene inviato a un server.

## Funzioni

- **Caricamento**: trascina un file o sceglilo (WAV, MP3, OGG, FLAC, M4A… secondo il browser).
  Con **Importa come RAW**, *qualsiasi* file (immagini, PDF, eseguibili) viene letto come campioni audio: è il databending classico.
- **Editor**: forma d'onda con zoom e selezione, play/pausa, loop della selezione, ritaglia, elimina, silenzio, copia/incolla, annulla/ripeti (fino a 20 passi).
- **Datamosh**: corruzione di byte (bit flip, burst), lettura nel formato sbagliato (endianness, signed/unsigned, 8-bit, μ-law, interlacciamento), rimescolamento, stutter, blocchi al contrario, dropout, granular scramble, bitcrusher, XOR/logica binaria, spectral mosh (FFT).
- **Loop & ritmo**: loop N volte, ping-pong, beat roll con accelerazione, trance gate.
- **Effetti**: velocità/pitch, tape stop/start, eco, riverbero, filtro con sweep, distorsione, ring modulator, reverse.
- **Utilità**: volume, normalizza, fade in/out, operazioni sui canali.
- **🎲 Mosh casuale**: applica una catena casuale di effetti datamosh.
- **Esporta** in WAV a 8, 16 o 24 bit o a 32 bit float, del file intero o della sola selezione.

Ogni effetto agisce sulla **selezione** oppure, se non c'è, su tutto il file.

### 🎚 Multitraccia
- Importa più file insieme: trascinali sulla timeline oppure usa **Importa file…**. Ogni file diventa una traccia.
- Clip da spostare (anche tra tracce), accorciare dai bordi, dividere al playhead, duplicare (Alt+trascina), ripetere in loop ×N e invertire.
- Mixer per ogni traccia: volume, pan, muto e solo, con download della singola traccia.
- **Ciclo**: trascina sul righello per definire la regione, che viene riprodotta in loop senza interruzioni. BPM e griglia con snap.
- **Mosh delle clip**: 🎲 Mosh casuale, qualsiasi effetto dell'editor, oppure **doppio clic** per aprire la clip nell'editor e poi **Salva nella clip**.
- Bounce del mix nell'editor (per moshare tutto) o su una nuova traccia, ed esportazione del mix in WAV.

### ⧉ Cross-mosh (moshing tra tracce)
È l'equivalente audio del datamoshing video: lo spettro di **A** fa da *I-frame*, cioè l'immagine, e le variazioni frame per frame dello spettro di **B** fanno da *P-frame*, cioè il movimento.
- **P-frame mosh**: fino al punto di taglio senti A, poi l'I-frame di B viene rimosso e il movimento di B trascina il timbro di A.
- **GOP mosh**: un I-frame da A ogni N ms, e in mezzo i P-frame di B.
- **Duplica P-frame (bloom)**: ripete lo stesso movimento più volte.
- Altre modalità: cross-synthesis spettrale, vocoder, splice a blocchi, mosh binario sui byte PCM (XOR, byte alto/basso…), sidechain.

### ✂ Stem splitter
Separazione DSP che gira nel browser, senza AI: HPSS (armonico/percussivo), analisi stereo del centro per la voce e filtri per il basso.
Le modalità sono 4 stem (batteria, basso, voce, altro), 2 stem (voce e strumentale), armonico/percussivo, bande di frequenza e mid/side.
Gli stem diventano tracce della multitraccia e si possono scaricare in WAV. I risultati sono approssimativi; la voce si separa meglio da un mix stereo.
I calcoli pesanti girano in un Web Worker, così la pagina resta reattiva.

### Scorciatoie
`Spazio` play/pausa · `L` loop · `Ctrl+Z` / `Ctrl+Y` annulla/ripeti · `Ctrl+A` seleziona tutto · `Ctrl+C` / `Ctrl+V` copia/incolla · `Canc` elimina selezione · `Esc` deseleziona · rotella = zoom, Shift+rotella = scorri.

## Pubblicare su GitHub Pages

1. Crea un repository su GitHub e carica tutti i file (`index.html`, `style.css`, i file `.js` e la cartella `audio/`).
2. Su GitHub apri **Settings → Pages**.
3. In **Source** scegli *Deploy from a branch*, poi il branch `main` e la cartella `/ (root)`, e premi **Save**.
4. Dopo circa un minuto il sito è disponibile su `https://<tuo-utente>.github.io/<nome-repo>/`.

## Libreria audio nel repository

Metti i tuoi file audio nella cartella **`audio/`** del repository: compariranno nel menu **Libreria del sito**.
Su `*.github.io` l'elenco viene letto automaticamente tramite l'API di GitHub.
In alternativa, o se il repository è privato, crea il file `audio/files.json` con l'elenco:

```json
["loop1.wav", "voce.mp3"]
```

Nota: GitHub non accetta file più grandi di 100 MB.

## Provare in locale

```bash
python3 -m http.server 8000
```
Poi apri http://localhost:8000 (serve un server: aprendo `index.html` con doppio clic il Web Worker non parte e i calcoli girano più lenti nella pagina).
