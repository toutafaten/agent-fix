// Diagnostic : node scripts/test-url.js "https://delivery.yassir.com/fr/restaurant/..."
// Montre exactement ce que l'agent lit pour un lien (ou l'erreur exacte).
import { readUrlSource } from '../src/services/sourceService.js';

const url = process.argv[2];
if (!url) { console.error('Usage : node scripts/test-url.js <lien>'); process.exit(1); }

try {
  const r = await readUrlSource(url);
  console.log('Type :', r.type);
  console.log('Images trouvées :', r.images?.length ?? 0);
  console.log('---- Début du texte lu ----');
  console.log((r.text || '').slice(0, 2500));
} catch (e) {
  console.error('ERREUR :', e.message);
  process.exit(2);
}