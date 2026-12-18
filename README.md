# AudioMosh

Web app per fare **datamoshing**, **loop** ed **effetti** su file audio, direttamente nel browser.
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

### Scorciatoie
`Spazio` play/pausa · `L` loop · `Ctrl+Z` / `Ctrl+Y` annulla/ripeti · `Ctrl+A` seleziona tutto · `Ctrl+C` / `Ctrl+V` copia/incolla · `Canc` elimina selezione · `Esc` deseleziona · rotella = zoom, Shift+rotella = scorri.

## Pubblicare su GitHub Pages

1. Crea un repository su GitHub e carica questi file (`index.html`, `style.css`, `app.js`, cartella `audio/`).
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
Poi apri http://localhost:8000
