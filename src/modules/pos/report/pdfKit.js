const PDFDocument = require('pdfkit');

const INK = '#1a1a1a';
const NAVY = '#1f3a5f';
const SOFT = '#5b6470';
const LINE = '#d5dbe3';
const BAND = '#e8edf3';
/* The page both kinds of report are drawn on: headings, tables that carry on over pages, and the page numbers. */
const M = 40; // page margin
const FOOT = 34;

/* The PDF's own fonts hold Latin letters only: anything else a name has is shown as ? (Excel keeps it). */
const latin = (v) =>
  String(v ?? '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .normalize('NFC')
    .replace(/[^\x20-\x7e\xa0-\xff–—•…]+/g, '?');
const n0 = (v) => {
  const n = Math.round(Number(v) || 0);
  return n ? n.toLocaleString('en-US') : '-';
};
const pct = (part, whole) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : '-');

/** draw(kit) puts the content on; the answer is the finished file. */
const pdfFile = (title, subject, draw) =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: M, left: M, right: M, bottom: 0 }, bufferPages: true, info: { Title: `${title}: ${subject}` } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const width = doc.page.width - 2 * M;
    const bottom = doc.page.height - M - FOOT / 2;
    let y = M;
    const font = (bold, size, color = INK) => doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color);
    const page = () => {
      doc.addPage();
      y = M;
    };
    const room = (h) => {
      if (y + h > bottom) page();
    };

    /* Nothing in a cell is cut: long words go on over more lines, and a figure too wide for its column is written smaller */
    const wide = (s, w) => doc.widthOfString(s) > w;
    const cell = (value, x, w, align, size) => {
      const s = latin(value);
      if (align !== 'right') {
        doc.text(s, x, y + 4, wide(s, w) ? { width: w } : { lineBreak: false });
        return;
      }
      if (wide(s, w)) doc.fontSize((size * w) / doc.widthOfString(s) - 0.05);
      doc.text(s, x + w - doc.widthOfString(s), y + 4, { lineBreak: false });
      doc.fontSize(size);
    };

    const heading = (words, note = '', keep = 80) => {
      room(keep);
      font(true, 13, NAVY).text(latin(words), M, y, { width });
      y = doc.y + 2;
      if (note) {
        font(false, 8.5, SOFT).text(latin(note), M, y, { width });
        y = doc.y;
      }
      y += 6;
    };

    /* cols: [title, share of the width, 'right'?]; rows: arrays, or { band: [...] } for a sub-heading or subtotal */
    const table = (cols, rows, total, { size = 8.5, h = 16 } = {}) => {
      const shares = cols.reduce((n, c) => n + c[1], 0);
      const at = [];
      let x = M;
      for (const c of cols) {
        const w = (c[1] / shares) * width;
        at.push([x + 5, w - 10, c[2] || 'left']);
        x += w;
      }
      const line = (cells) =>
        cells.forEach((v, i) => {
          if (v !== '' && v != null) cell(v, ...at[i], size);
        });
      /* how high a row is, in the font that is set */
      const tallOf = (cells) =>
        cells.reduce((most, v, i) => {
          const s = latin(v);
          const [, w, align] = at[i];
          return s && align !== 'right' && wide(s, w) ? Math.max(most, doc.heightOfString(s, { width: w }) + 7) : most;
        }, h);
      const head = () => {
        doc.rect(M, y, width, h + 1).fill(NAVY);
        font(true, size, '#ffffff');
        line(cols.map((c) => c[0]));
        y += h + 1;
      };
      room(h * 3);
      head();
      const next = (need) => {
        if (y + need <= bottom) return;
        page();
        head();
      };
      rows.forEach((r) => {
        const band = r.band;
        font(Boolean(band), size);
        const tall = tallOf(band || r);
        next(band ? tall + h : tall); // a sub-heading is not left alone at the foot of a page
        if (band) doc.rect(M, y, width, tall).fill(BAND);
        font(Boolean(band), size);
        line(band || r);
        doc.moveTo(M, y + tall).lineTo(M + width, y + tall).lineWidth(0.4).strokeColor(LINE).stroke();
        y += tall;
      });
      if (total) {
        next(h + 1);
        doc.rect(M, y, width, h + 1).fill(BAND);
        doc.moveTo(M, y).lineTo(M + width, y).lineWidth(1).strokeColor(NAVY).stroke();
        font(true, size, NAVY);
        line(total);
        y += h + 1;
      }
      y += 16;
    };
    const top = (name, period, note) => {
      font(true, 19, NAVY).text(latin(name), M, y);
      y = doc.y + 2;
      font(true, 11).text(period, M, y);
      y = doc.y + 2;
      font(false, 8.5, SOFT).text(latin(note), M, y, { width });
      y = doc.y + 10;
    };
    /* the main figures, side by side: [name, value as it is to be read] */
    const cards = (list) => {
      const cw = (width - 8 * (list.length - 1)) / list.length;
      list.forEach(([name, v], i) => {
        const x = M + i * (cw + 8);
        doc.roundedRect(x, y, cw, 42, 4).fill(BAND);
        font(false, 7.5, SOFT).text(name, x + 7, y + 8, { lineBreak: false });
        font(true, 11.5, NAVY).text(latin(v), x + 7, y + 21, { lineBreak: false });
      });
      y += 58;
    };
    const say = (words) => {
      font(false, 9, SOFT).text(latin(words), M, y, { width });
      y = doc.y + 14;
    };
    draw({ top, cards, heading, table, say, page });

    const { count: pages } = doc.bufferedPageRange();
    for (let i = 0; i < pages; i++) {
      doc.switchToPage(i);
      const fy = doc.page.height - FOOT;
      font(false, 8, SOFT);
      doc.text(title, M, fy, { lineBreak: false });
      const s = `Page ${i + 1} of ${pages}`;
      doc.text(s, M + width - doc.widthOfString(s), fy, { lineBreak: false });
    }
    doc.end();
  });

module.exports = { pdfFile, n0, pct };
