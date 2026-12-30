/**
 * PRISM Export Module
 * Handles CSV and JSON export generation
 */

import { processCards, getColorName, formatSlotLabel, commanderNames, isConstructedDeck } from './processor.js';
import { stripeNumberLabel, countVisibleMarks, STRIPE_SPARSE_MAX, escapeHtml, isCardDone } from '../core/utils.js';
import { getPreferences, getStripeNumbersMode } from './storage.js';
import { proxyCopies } from './proxies.js';
import { prismHistory } from './deck-history.js';
import { POOL_MARK_COLOR, POOL_MARK_TEXT } from './pool-mark.js';
import { marksWithHoles, paintsProxyMarks, proxyMarkText, PROXY_MARK_COLOR } from './proxy-mark.js';

/**
 * Escape a value for CSV (handle commas, quotes, newlines)
 * @param {*} value - The value to escape
 * @returns {string} CSV-safe string
 */
function escapeCSV(value) {
  if (value === null || value === undefined) return '';
  
  let str = String(value);

  // Formula injection defense: cells starting with = + - @ execute as formulas
  // in Excel/Sheets. Leading apostrophe forces text interpretation (not displayed).
  if (/^[=+\-@]/.test(str)) {
    str = `'${str}`;
  }

  // If the value contains comma, quote, or newline, wrap in quotes and escape internal quotes
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

/**
 * Generate a stripe summary string for display
 * @param {Array} stripes - Array of stripe objects
 * @returns {string} Human-readable summary
 */
function generateStripeSummary(stripes) {
  // 'membership' anchors carry no physical mark — exporting them would tell
  // the user to paint marks that must not exist.
  return stripes
    .filter(s => s.markType !== 'membership')
    .map(s => `${formatSlotLabel(s.position)}: ${s.markType === 'dot' ? 'Dot ' : ''}${getColorName(s.color)} (${s.deckName})`)
    .join('; ');
}

/**
 * Export PRISM data as CSV
 * @param {Object} prism - The PRISM to export
 * @returns {string} CSV content
 */
export function exportToCSV(prism) {
  const processedCards = processCards(prism);
  
  // Build header row
  // Fixed columns + slot columns (3 columns each: Color, Deck, Bracket)
  const headers = [
    'Card Name',
    'Is Basic Land',
    'Copies Needed',
    ...(prism.useProxies ? ['Proxies'] : []), // #547: with Copies Needed, the buy list
    'Total Decks',
    'Stripe Summary'
  ];

  // Determine all used positions (deck positions + split group Side A positions)
  const allPositions = [
    ...(prism.decks || []).map(d => d.stripePosition),
    ...(prism.splitGroups || []).map(g => g.sideAPosition)
  ];
  const maxSlot = allPositions.length > 0 ? Math.max(...allPositions) : 0;

  // Add slot columns for each position up to the max used
  for (let i = 1; i <= maxSlot; i++) {
    const label = formatSlotLabel(i);
    headers.push(`${label} Color`);
    headers.push(`${label} Deck`);
    headers.push(`${label} Bracket`);
  }
  
  const rows = [headers.map(escapeCSV).join(',')];
  
  // Add data rows
  for (const card of processedCards) {
    const row = [
      escapeCSV(card.name),
      escapeCSV(card.isBasicLand ? 'Yes' : 'No'),
      escapeCSV(card.totalQuantity),
      ...(prism.useProxies ? [escapeCSV(proxyCopies(prism, card))] : []),
      escapeCSV(card.deckCount),
      escapeCSV(generateStripeSummary(card.stripes))
    ];
    
    // Group visible marks per position. A slot can hold several marks (a Side A
    // stripe plus dot-variant dots), so values are joined with " / " — the old
    // single-entry Map silently dropped all but the last mark and leaked
    // invisible 'membership' anchors.
    const marksByPos = new Map();
    for (const s of card.stripes) {
      if (s.markType === 'membership') continue;
      if (!marksByPos.has(s.position)) marksByPos.set(s.position, []);
      marksByPos.get(s.position).push(s);
    }

    // Add slot columns
    for (let i = 1; i <= maxSlot; i++) {
      const marks = marksByPos.get(i);
      if (marks && marks.length > 0) {
        const colorLabel = (s) => `${s.markType === 'dot' ? 'Dot ' : ''}${getColorName(s.color)}`;
        row.push(escapeCSV(marks.map(colorLabel).join(' / ')));
        row.push(escapeCSV(marks.map(s => s.deckName).join(' / ')));
        row.push(escapeCSV(marks.map(s => s.bracket ?? '').join(' / ')));
      } else {
        row.push('');
        row.push('');
        row.push('');
      }
    }
    
    rows.push(row.join(','));
  }
  
  return rows.join('\n');
}

/**
 * Export PRISM data as JSON
 * @param {Object} prism - The PRISM to export
 * @returns {string} JSON content
 */
export function exportToJSON(prism) {
  const processedCards = processCards(prism);
  const history = prismHistory(prism.id);
  
  const exportData = {
    prism: {
      id: prism.id,
      name: prism.name,
      exportedAt: new Date().toISOString(),
      deckCount: prism.decks.length,
      // Corner orientation is a global preference, not prism data — carry it in
      // the export so consumers (MPC stripe compositor) render the same corners.
      preferences: {
        stripeStartCorner: getPreferences().stripeStartCorner || 'top-right'
      },
      splitGroups: (prism.splitGroups || []).map(group => ({
        id: group.id,
        name: group.name,
        sideAPosition: group.sideAPosition,
        sideAColor: group.sideAColor,
        sideAColorName: getColorName(group.sideAColor),
        splitStyle: group.splitStyle || 'stripes',
        childDeckIds: group.childDeckIds,
        ...(group.baseList ? { baseList: group.baseList } : {}),
        createdAt: group.createdAt,
        updatedAt: group.updatedAt
      })),
      decks: prism.decks.map(deck => ({
        id: deck.id,
        name: deck.name,
        // Derived at export time so existing backup consumers keep reading a string
        commander: commanderNames(deck).join(' / '),
        bracket: deck.bracket,
        color: deck.color,
        colorName: getColorName(deck.color),
        stripePosition: deck.stripePosition,
        side: deck.splitGroupId ? 'b' : 'a',
        splitGroupId: deck.splitGroupId || null,
        cardCount: deck.cards.length,
        cards: deck.cards, // Include full cards for re-import
        history: history[deck.id] || [],
        createdAt: deck.createdAt,
        updatedAt: deck.updatedAt,
        cardsUpdatedAt: deck.cardsUpdatedAt,
        sourceUrl: deck.sourceUrl || null
      })),
      cards: processedCards.map(card => ({
        name: card.name,
        isBasicLand: card.isBasicLand,
        copiesNeeded: card.totalQuantity,
        deckCount: card.deckCount,
        stripes: card.stripes.filter(s => s.markType !== 'membership').map(s => ({
          position: s.position,
          side: s.side,
          slotLabel: formatSlotLabel(s.position),
          color: s.color,
          colorName: getColorName(s.color),
          deckName: s.deckName,
          deckId: s.deckId,
          groupId: s.groupId || null,
          bracket: s.bracket,
          markType: s.markType || 'stripe'
        }))
      })),
      markedCards: prism.markedCards || [],
      removedCards: prism.removedCards || [],
      plannedSwaps: prism.plannedSwaps || [],
      tokenChoices: prism.tokenChoices || [],
      useDedicatedCommanderCopies: prism.useDedicatedCommanderCopies || false,
      useProxies: prism.useProxies || false,
      usePoolMarks: prism.usePoolMarks || false,
      useProxyMarks: prism.useProxyMarks || false,
      proxies: prism.proxies || {},
      landPlans: prism.landPlans || {},
      statistics: {
        totalUniqueCards: processedCards.length,
        sharedCards: processedCards.filter(c => c.logicalDeckCount > 1).length,
        uniqueCards: processedCards.filter(c => c.logicalDeckCount === 1).length,
        // Card marks only: token (#412), Pool mark (#548) and proxy mark (#549) Done ticks are prefixed keys
        markedCards: (prism.markedCards || []).filter(k => !/^(token|pool|proxy):/.test(String(k))).length,
        removedCards: (prism.removedCards || []).length
      }
    }
  };
  
  return JSON.stringify(exportData, null, 2);
}

/**
 * Trigger a file download in the browser
 * @param {string} content - File content
 * @param {string} filename - Suggested filename
 * @param {string} mimeType - MIME type for the file
 */
export function downloadFile(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  
  URL.revokeObjectURL(url);
}

/**
 * Export and download as CSV
 * @param {Object} prism - The PRISM to export
 */
export function downloadCSV(prism) {
  const csv = exportToCSV(prism);
  const safeName = prism.name.replace(/[^a-z0-9]/gi, '_').toLowerCase();
  downloadFile(csv, `prism_${safeName}.csv`, 'text/csv');
}

/**
 * Export and download as JSON
 * @param {Object} prism - The PRISM to export
 */
export function downloadJSON(prism) {
  const json = exportToJSON(prism);
  const safeName = prism.name.replace(/[^a-z0-9]/gi, '_').toLowerCase();
  downloadFile(json, `prism_${safeName}.json`, 'application/json');
}

/**
 * Generate a printable marking guide (HTML)
 * @param {Object} prism - The PRISM to export
 * @returns {string} HTML content for printing
 */
export function generatePrintableGuide(prism) {
  const processedCards = processCards(prism);
  const splitGroups = prism.splitGroups || [];
  // Read the counting-aid pref at generation time (no live re-render needed).
  const numbersMode = getStripeNumbersMode();
  const showNums = numbersMode !== 'none';
  // Sparse cards (`exact`) number every mark with its exact slot, always-on;
  // dense cards only show the anchor numbers when the pref is on.
  const posNum = (position, exact) => {
    const label = (exact || showNums) ? stripeNumberLabel(position, { exact }) : null;
    return label ? `<div class="stripe-pos-num">${label}</div>` : '';
  };

  let html = `
<!DOCTYPE html>
<html>
<head>
  <title>PRISM Marking Guide - ${escapeHtml(prism.name)}</title>
  <style>
    body { font-family: system-ui, sans-serif; padding: 20px; max-width: 800px; margin: 0 auto; }
    h1 { border-bottom: 2px solid #333; padding-bottom: 10px; }
    .deck-legend { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; padding: 15px; background: #f5f5f5; border-radius: 8px; }
    .deck-item { display: flex; align-items: center; gap: 8px; }
    .color-swatch {
      width: 24px;
      height: 24px;
      border-radius: 4px;
      border: 2px solid #333;
      flex-shrink: 0;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
      color-adjust: exact !important;
    }
    .color-swatch.side-b { border-style: dashed; }
    /* ö-style slot: dot above square */
    .stripe-slot {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 2px;
    }
    .slot-dot-row {
      display: flex;
      gap: 2px;
      min-height: 9px;
      align-items: center;
      justify-content: center;
    }
    .variant-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      border: 1.5px solid #333;
      flex-shrink: 0;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
      color-adjust: exact !important;
    }
    .stripe-square {
      width: 16px;
      height: 16px;
      border-radius: 3px;
      border: 2px solid #333;
      flex-shrink: 0;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
      color-adjust: exact !important;
    }
    .stripe-square.side-b { border-style: dashed; }
    .pool-hole, .proxy-hole { width: 12px; height: 12px; border-radius: 50%; border: 2px solid #333; flex-shrink: 0; }
    .proxy-note { font-size: 0.8em; color: #333; margin-top: 4px; }
    /* Counting-aid slot number — black text, legible at print size, no color reliance */
    .stripe-pos-num {
      font-size: 9px;
      font-weight: 700;
      line-height: 1;
      color: #000;
      text-align: center;
    }
    .stripe-empty {
      width: 16px;
      height: 16px;
      border-radius: 3px;
      border: 1px dashed #ccc;
      background: transparent;
    }
    /* legend mini ö swatch */
    .legend-slot {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 2px;
      flex-shrink: 0;
    }
    .legend-dot-row {
      display: flex;
      gap: 2px;
      min-height: 9px;
      align-items: center;
      justify-content: center;
    }
    table { width: 100%; border-collapse: collapse; margin-top: 20px; }
    th, td { padding: 8px 12px; text-align: left; border-bottom: 1px solid #ddd; vertical-align: middle; }
    th { background: #f0f0f0; }
    .stripe-indicator { display: inline-flex; gap: 4px; align-items: flex-end; }
    .symbol-key { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; font-size: 0.85em; padding: 10px 14px; background: #f0f0f0; border-radius: 6px; margin-bottom: 12px; }
    .key-item { display: flex; align-items: center; gap: 5px; }
    .shared { background: #fffde7; }
    .basic-land { font-style: italic; }

    /* Force backgrounds to print */
    * {
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
      color-adjust: exact !important;
    }

    @media print {
      .no-print { display: none; }
      body { padding: 10px; }
      .deck-legend { background: #f5f5f5 !important; }
      .symbol-key { background: #f0f0f0 !important; }
      .shared { background: #fffde7 !important; }
      th { background: #f0f0f0 !important; }
    }
  </style>
</head>
<body>
  <h1>🔮 PRISM Marking Guide</h1>
  <p><strong>${escapeHtml(prism.name)}</strong> — ${prism.decks.length} decks, ${processedCards.length} unique cards</p>

  <h2>Deck Legend</h2>
  <div class="deck-legend">
`;

  // Split group legend entries
  for (const group of [...splitGroups].sort((a, b) => a.sideAPosition - b.sideAPosition)) {
    const isDots = (group.splitStyle || 'stripes') === 'dots';
    html += `
    <div class="deck-item" style="width: 100%;">
      <div class="color-swatch" style="background: ${group.sideAColor}"></div>
      <span><strong>${formatSlotLabel(group.sideAPosition, 'a')}:</strong> ${escapeHtml(group.name)} (split group · ${isDots ? 'dot variants' : 'stripe variants'})</span>
    </div>`;

    const childDecks = prism.decks
      .filter(d => group.childDeckIds.includes(d.id))
      .sort((a, b) => group.childDeckIds.indexOf(a.id) - group.childDeckIds.indexOf(b.id));

    if (isDots) {
      for (const deck of childDecks) {
        const dotHtml = `<div class="variant-dot" style="background: ${deck.color}" title="${escapeHtml(deck.name)}"></div>`;
        html += `
    <div class="deck-item" style="padding-left: 20px;">
      <div class="legend-slot">
        <div class="legend-dot-row">${dotHtml}</div>
        <div class="stripe-square" style="background: ${group.sideAColor}"></div>
      </div>
      <span>${escapeHtml(deck.name)}${isConstructedDeck(deck) ? '' : ` · Bracket ${deck.bracket}`}</span>
    </div>`;
      }
    } else {
      for (const deck of childDecks) {
        html += `
    <div class="deck-item" style="padding-left: 20px;">
      <div class="color-swatch side-b" style="background: ${deck.color}"></div>
      <span><strong>${formatSlotLabel(deck.stripePosition, 'b')}:</strong> ${escapeHtml(deck.name)} (Side B)${isConstructedDeck(deck) ? '' : ` · Bracket ${deck.bracket}`}</span>
    </div>`;
      }
    }
  }

  // Standalone deck legend entries
  for (const deck of prism.decks.filter(d => !d.splitGroupId).sort((a, b) => a.stripePosition - b.stripePosition)) {
    html += `
    <div class="deck-item">
      <div class="color-swatch" style="background: ${deck.color}"></div>
      <span><strong>${formatSlotLabel(deck.stripePosition)}:</strong> ${escapeHtml(deck.name)}${isConstructedDeck(deck) ? '' : ` (Bracket ${deck.bracket})`}</span>
    </div>`;
  }

  const hasDotGroups = splitGroups.some(g => (g.splitStyle || 'stripes') === 'dots');
  const hasSideBStripes = splitGroups.some(g => (g.splitStyle || 'stripes') === 'stripes');

  html += `
  </div>

  <h2>Card Marking Guide</h2>
  <p>Cards sorted by number of decks (most shared first), then alphabetically.</p>

  <div class="symbol-key">
    <strong>Key:</strong>
    <span class="key-item">
      <div class="stripe-slot"><div class="slot-dot-row"></div><div class="stripe-square" style="background:#888"></div></div>
      Side A stripe
    </span>`;

  if (hasSideBStripes) {
    html += `
    <span class="key-item">
      <div class="stripe-slot"><div class="slot-dot-row"></div><div class="stripe-square side-b" style="background:#888"></div></div>
      Side B stripe
    </span>`;
  }

  if (hasDotGroups) {
    html += `
    <span class="key-item">
      <div class="stripe-slot"><div class="slot-dot-row"><div class="variant-dot" style="background:#e74c3c"></div></div><div class="stripe-square" style="background:#888"></div></div>
      card in this variant only
    </span>
    <span class="key-item">
      <div class="stripe-slot"><div class="slot-dot-row"></div><div class="stripe-square" style="background:#888"></div></div>
      card in all variants (no dot)
    </span>`;
  }

  if (prism.usePoolMarks) {
    html += `
    <span class="key-item">
      <div class="stripe-slot"><div class="slot-dot-row"></div><div class="pool-hole" style="background:${POOL_MARK_COLOR}"></div></div>
      Pool mark: on Pool copies, Side B, at the end away from Slot 1
    </span>`;
  }

  if (paintsProxyMarks(prism)) {
    html += `
    <span class="key-item">
      <div class="stripe-slot"><div class="slot-dot-row"></div><div class="proxy-hole" style="background:${PROXY_MARK_COLOR}"></div></div>
      Proxy mark: on proxy copies, Side B, at the Slot 1 end (any of the card's sleeves)
    </span>`;
  }

  html += `
    <span class="key-item">
      <div class="stripe-slot"><div class="slot-dot-row"></div><div class="stripe-empty"></div></div>
      unused slot
    </span>
  </div>

  <table>
    <thead>
      <tr>
        <th>Card name</th>
        <th>Slots</th>
      </tr>
    </thead>
    <tbody>
`;

  // Collect all used positions (from decks + split group Side A positions).
  // Dot-style split variants have stripePosition === null (they share the
  // group's Side A slot), so drop nulls before building columns.
  const allPositions = [...new Set([
    ...prism.decks.map(d => d.stripePosition),
    ...splitGroups.map(g => g.sideAPosition)
  ])].filter(p => p != null).sort((a, b) => a - b);

  // Render one stripe strip for a mark set (whole card or one batch).
  const stripeStripHtml = (stripes) => {
    // Non-dot stripes by position
    const stripeMap = new Map(stripes.filter(s => s.markType !== 'dot' && s.markType !== 'membership').map(s => [s.position, s]));
    // Dots grouped by position
    const dotsByPos = new Map();
    for (const s of stripes.filter(s => s.markType === 'dot')) {
      if (!dotsByPos.has(s.position)) dotsByPos.set(s.position, []);
      dotsByPos.get(s.position).push(s);
    }

    // Sparse cards number every mark with its exact slot; only the card's own
    // marked positions get the exact treatment (empty reference slots don't).
    const cardIsSparse = numbersMode === 'all' || countVisibleMarks(stripes) <= STRIPE_SPARSE_MAX;

    // The proxy mark (#549), before every slot as at the Slot 1 end of Side B
    const proxy = stripes.find(s => s.markType === 'proxy');
    let stripeIndicators = proxy
      ? `<div class="stripe-slot"><div class="slot-dot-row"></div><div class="proxy-hole" style="background: ${PROXY_MARK_COLOR}" title="${proxyMarkText(proxy.copies)}"></div></div>`
      : '';
    for (const pos of allPositions) {
      const stripe = stripeMap.get(pos);
      const dots = dotsByPos.get(pos) || [];
      const dotHtml = dots.map(d => `<div class="variant-dot" style="background: ${d.color}" title="Dot: ${escapeHtml(d.deckName)}"></div>`).join('');
      const dotRow = `<div class="slot-dot-row">${dotHtml}</div>`;

      let squareHtml;
      if (stripe) {
        squareHtml = `<div class="stripe-square${stripe.side === 'b' ? ' side-b' : ''}" style="background: ${stripe.color}" title="${formatSlotLabel(stripe.position)}: ${escapeHtml(stripe.deckName)}"></div>`;
      } else {
        squareHtml = `<div class="stripe-empty" title="${formatSlotLabel(pos)}: Empty"></div>`;
      }

      const isCardMark = !!stripe || dots.length > 0;
      stripeIndicators += `<div class="stripe-slot">${dotRow}${squareHtml}${posNum(pos, cardIsSparse && isCardMark)}</div>`;
    }
    // The Pool mark (#548), after every slot as at the far end of Side B
    if (stripes.some(s => s.markType === 'pool')) {
      stripeIndicators += `<div class="stripe-slot"><div class="slot-dot-row"></div><div class="pool-hole" style="background: ${POOL_MARK_COLOR}" title="${POOL_MARK_TEXT}"></div></div>`;
    }
    return stripeIndicators;
  };

  // Add card rows. Multi-batch cards print one row per batch — the union of a
  // card's marks on paper is the same over-marking trap #149 closed on screen.
  for (const card of processedCards) {
    const nameClass = card.isBasicLand ? 'basic-land' : '';
    const basicTag = card.isBasicLand ? ' (Basic)' : '';
    const batches = card.batches || [];
    // The proxy mark's count is the card's (#549), and paper shows no title:
    // say it, and on a batch row that it isn't the batch's.
    const proxy = marksWithHoles(prism, card).find(s => s.markType === 'proxy');
    const sleeves = proxy && `${proxy.copies} ${proxy.copies === 1 ? 'sleeve' : 'sleeves'}`;
    const proxyNote = !proxy ? ''
      : `<div class="proxy-note">Proxy mark on ${sleeves}${batches.length > 1 ? ` of ${escapeHtml(card.name)} in total, across its batches` : ''}</div>`;

    if (batches.length > 1) {
      // Pool/core is a per-batch property (#146), so each printed row is shaded
      // by its own batch — not by the card's overall logical deck count.
      for (const b of batches) {
        html += `
      <tr class="${b.isPool ? 'shared' : ''}">
        <td class="${nameClass}">${escapeHtml(card.name)}${basicTag} — ${b.copyCount} ${b.copyCount === 1 ? 'copy' : 'copies'}</td>
        <td><div class="stripe-indicator">${stripeStripHtml(marksWithHoles(prism, card, b))}</div>${proxyNote}</td>
      </tr>`;
      }
    } else {
      html += `
      <tr class="${card.logicalDeckCount > 1 ? 'shared' : ''}">
        <td class="${nameClass}">${escapeHtml(card.name)}${basicTag}</td>
        <td><div class="stripe-indicator">${stripeStripHtml(marksWithHoles(prism, card))}</div>${proxyNote}</td>
      </tr>`;
    }
  }

  html += `
    </tbody>
  </table>

  <p style="margin-top: 30px; color: #666; font-size: 0.9em;">
    Generated by PRISM on ${new Date().toLocaleString()}
  </p>
</body>
</html>
`;

  return html;
}

/**
 * Open printable guide in a new window.
 * @param {Object} prism - The PRISM to export
 * @returns {boolean} false if the popup was blocked, true otherwise
 */
export function openPrintableGuide(prism) {
  const html = generatePrintableGuide(prism);
  const win = window.open('', '_blank');
  if (!win) return false;
  win.document.write(html);
  win.document.close();
  return true;
}

/**
 * Generate a plain-text list of cards not yet marked as done.
 * Format: "QTY CardName" per line (MTGO-compatible, works with Moxfield, proxy services, etc.)
 * @param {Object} prism - The PRISM to export
 * @returns {string} Plain text content
 */
export function exportUndoneTxt(prism) {
  const processedCards = processCards(prism);
  const markedSet = new Set(prism.markedCards || []);

  // Batch-aware (#151): emit the sum of the UNDONE batch quantities — "5
  // Forest", not "8 Forest" — so nobody re-pulls copies they already marked.
  // isCardDone also honours pass keys so fully-marked cards drop off entirely.
  const lines = [];
  for (const card of processedCards) {
    if (isCardDone(card, markedSet)) continue;
    const batches = card.batches || [];
    const undoneQty = batches.length > 1
      ? batches.reduce((s, b) => s + (markedSet.has(b.key) ? 0 : b.copyCount), 0)
      : card.totalQuantity;
    if (undoneQty > 0) lines.push(`${undoneQty} ${card.name}`);
  }

  return lines.join('\n');
}

/**
 * Download undone cards list as a .txt file
 * @param {Object} prism - The PRISM to export
 */
export function downloadUndoneTxt(prism) {
  const txt = exportUndoneTxt(prism);
  const safeName = prism.name.replace(/[^a-z0-9]/gi, '_').toLowerCase();
  downloadFile(txt, `prism_${safeName}_undone.txt`, 'text/plain');
}

/**
 * Copy undone cards list to clipboard
 * @param {Object} prism - The PRISM to export
 * @returns {Promise<number>} Count of undone cards copied
 */
export async function copyUndoneToClipboard(prism) {
  const txt = exportUndoneTxt(prism);
  await navigator.clipboard.writeText(txt);
  return txt ? txt.split('\n').length : 0;
}
