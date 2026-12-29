/**
 * Choose printing (#624) on the build page: a pick applies to every deck with
 * the card and saves at once.
 */
import { state } from '../core/state.js';
import { showSuccess } from '../core/notifications.js';
import { setPrinting } from '../modules/printings.js';
import { getPrism, savePrism } from '../modules/storage.js';
import { openPrintingPicker as openPicker } from '../modules/printing-picker.js';
import { renderResults } from './results.js';

export { isPrintingPickerOpen, setupPrintingPicker } from '../modules/printing-picker.js';

/**
 * @param {string} name - card name
 * @param {{ onPick?: (key: string) => void, onClosed?: () => void }} [options]
 */
export function openPrintingPicker(name, { onPick, onClosed } = {}) {
  openPicker(name, {
    current: state.processedCards?.find((c) => c.name === name)?.printingKey,
    onClosed,
    onPick: (key) => {
      setPrinting(state.currentPrism, name, key, getPrism(state.currentPrism.id));
      savePrism(state.currentPrism);
      renderResults({ preserveRows: true });
      onPick?.(key);
      showSuccess(`Printing of ${name} saved.`);
    },
  });
}
