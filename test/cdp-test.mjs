import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { PDFDocument, degrees, rgb } = require('pdf-lib');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDir = path.join(root, 'test');

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
        if (msg.method === 'Page.javascriptDialogOpening') {
          this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        }
      }
    };
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP timeout: ' + method));
      }, 25000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true
    });
    if (r.exceptionDetails) {
      throw new Error('JS exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }
  close() { this.ws.close(); }
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));
function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  console.log('  PASS:', msg);
}

async function makeTestPdfs() {
  // 1) A3 landscape with asymmetric quadrants
  const doc = await PDFDocument.create();
  const p = doc.addPage([420, 297]);
  p.drawRectangle({ x: 0, y: 0, width: 210, height: 297, color: rgb(1, 0.9, 0.9) });
  p.drawRectangle({ x: 210, y: 0, width: 210, height: 297, color: rgb(0.9, 0.95, 1) });
  p.drawRectangle({ x: 10, y: 220, width: 60, height: 60, color: rgb(1, 0, 0) });
  p.drawRectangle({ x: 350, y: 10, width: 60, height: 60, color: rgb(0, 0, 1) });
  p.drawText('LEFT-RED', { x: 10, y: 200, size: 18 });
  p.drawText('RIGHT-BLUE', { x: 230, y: 200, size: 18 });
  const a3Path = path.join(testDir, 'fixture-a3.pdf');
  fs.writeFileSync(a3Path, await doc.save());

  // 2) A3 landscape with /Rotate 90 -> visual portrait 297x420
  const doc2 = await PDFDocument.create();
  const p2 = doc2.addPage([420, 297]);
  p2.setRotation(degrees(90));
  p2.drawRectangle({ x: 0, y: 0, width: 60, height: 60, color: rgb(1, 0, 0) });       // user BL -> visual TL
  p2.drawRectangle({ x: 360, y: 237, width: 60, height: 60, color: rgb(0, 0, 1) });   // user TR -> visual BR
  const rotPath = path.join(testDir, 'fixture-rot90.pdf');
  fs.writeFileSync(rotPath, await doc2.save());
  return { a3Path, rotPath };
}

async function uploadPdf(cdp, filePath) {
  const doc = await cdp.send('DOM.getDocument');
  const node = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#fileInput' });
  await cdp.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [filePath] });
  await wait(2200);
}

async function getResultPdf(cdp) {
  return await cdp.eval(`(async () => {
    const a = document.getElementById('resultDownload');
    if (!a || !a.href || !a.href.startsWith('blob:')) return null;
    const resp = await fetch(a.href);
    const u = new Uint8Array(await resp.arrayBuffer());
    let bin = '';
    for (let i = 0; i < u.length; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
    return btoa(bin);
  })()`);
}

async function renderAndSample(cdp, base64Pdf, samples) {
  const expr = `(async () => {
    const b64 = ${JSON.stringify(base64Pdf)};
    const bin = atob(b64), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const doc = await pdfjsLib.getDocument({ data: u }).promise;
    const out = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const pg = await doc.getPage(p);
      const vp = pg.getViewport({ scale: 1 });
      const c = document.createElement('canvas');
      c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
      await pg.render({ canvasContext: ctx, viewport: vp }).promise;
      const px = (fx, fy) => {
        const d = ctx.getImageData(Math.floor(fx * c.width), Math.floor(fy * c.height), 1, 1).data;
        return [d[0], d[1], d[2]];
      };
      out.push({ w: vp.width, h: vp.height, colors: ${JSON.stringify(samples)}.map(s => px(s[0], s[1])) });
    }
    return out;
  })()`;
  return await cdp.eval(expr);
}

(async () => {
  const targets = await (await fetch('http://127.0.0.1:9222/json')).json();
  const target = targets.find(t => t.type === 'page' && t.url.includes('a3-a4-cropper'));
  if (!target) throw new Error('Chrome target not found');
  const cdp = new CDP(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('DOM.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.confirm = () => true;' });
  await cdp.send('Page.navigate', { url: 'file:///' + path.join(root, 'index.html').replace(/\\/g, '/') });
  await wait(1500);

  const { a3Path, rotPath } = await makeTestPdfs();
  console.log('1. Initial load');
  const init = await cdp.eval(`({
    pdfjs: typeof pdfjsLib, pdflib: typeof PDFLib,
    title: document.title, estimate: document.getElementById('estimateCount').textContent
  })`);
  assert(init.pdfjs === 'object' && init.pdflib === 'object', 'libraries loaded');
  assert(init.estimate === '0', 'initial estimate 0');

  console.log('2. Demo button');
  await cdp.eval(`document.getElementById('loadDemo').click()`);
  await wait(300);
  const demo = await cdp.eval(`({
    pages: document.querySelectorAll('.page-card').length,
    lines: document.querySelectorAll('.cut-line').length,
    estimate: document.getElementById('estimateCount').textContent
  })`);
  assert(demo.pages === 1 && demo.lines === 1 && demo.estimate === '2', 'demo creates 1 A3 page with 1 split line -> 2 A4');

  console.log('3. Clear demo + upload A3 landscape PDF');
  await cdp.eval(`document.getElementById('fileMeta').querySelector('button').click()`);
  await wait(200);
  await uploadPdf(cdp, a3Path);
  const up = await cdp.eval(`({
    pages: document.querySelectorAll('.page-card').length,
    badge: document.querySelector('.page-badge')?.textContent,
    size: document.querySelector('.page-size')?.textContent
  })`);
  assert(up.pages === 1 && up.badge === 'PDF', 'A3 PDF imported');
  console.log('   size label:', up.size);

  console.log('4. Smart split + export vector PDF');
  await cdp.eval(`document.getElementById('smartSplitAll').click()`);
  await wait(200);
  assert(await cdp.eval(`document.getElementById('estimateCount').textContent`) === '2', 'smart split -> 2 A4');
  await cdp.eval(`document.getElementById('exportCutPdf').click()`);
  await wait(1800);
  const pdfB64 = await getResultPdf(cdp);
  assert(!!pdfB64, 'result PDF generated');
  fs.writeFileSync(path.join(testDir, 'out-a3-split.pdf'), Buffer.from(pdfB64, 'base64'));
  const outDoc = await PDFDocument.load(Buffer.from(pdfB64, 'base64'));
  console.log('   exported pages:', outDoc.getPageCount(), outDoc.getPages().map(p => [Math.round(p.getWidth()), Math.round(p.getHeight())]));
  assert(outDoc.getPageCount() === 2, '2 output pages');
  assert(outDoc.getPages().every(p => Math.abs(p.getWidth() - 595.28) < 1 && Math.abs(p.getHeight() - 841.89) < 1), 'all output pages are A4 portrait');
  const sampled = await renderAndSample(cdp, pdfB64, [[0.08, 0.08], [0.92, 0.92]]);
  console.log('   sampled colors:', JSON.stringify(sampled));
  assert(sampled[0].colors[0][0] > 200 && sampled[0].colors[0][1] < 80, 'red top-left on page 1');
  assert(sampled[1].colors[1][2] > 200 && sampled[1].colors[1][0] < 80, 'blue bottom-right on page 2');

  console.log('5. Undo + mask export + custom range');
  await cdp.eval(`document.getElementById('undoBtn').click()`);
  await wait(150);
  assert(await cdp.eval(`document.querySelectorAll('.cut-line').length`) === 0, 'undo removed cut line');
  await cdp.eval(`document.getElementById('addTwoMasks').click()`);
  await wait(150);
  assert(await cdp.eval(`document.querySelectorAll('.a4-mask').length`) === 2, 'two A4 masks added');
  await cdp.eval(`document.getElementById('exportScope').value='custom';document.getElementById('exportScope').dispatchEvent(new Event('change'));document.getElementById('pageRange').value='1';document.getElementById('pageRange').dispatchEvent(new Event('input'));`);
  await cdp.eval(`document.getElementById('exportMaskPdf').click()`);
  await wait(1800);
  const maskB64 = await getResultPdf(cdp);
  const maskDoc = await PDFDocument.load(Buffer.from(maskB64, 'base64'));
  assert(maskDoc.getPageCount() === 2, 'mask export -> 2 A4 pages');

  console.log('6. Rotated PDF (/Rotate 90) split');
  await cdp.eval(`document.getElementById('fileMeta').querySelector('button').click()`);
  await wait(200);
  await uploadPdf(cdp, rotPath);
  await cdp.eval(`document.getElementById('smartSplitAll').click()`);
  await wait(150);
  const rotLine = await cdp.eval(`document.querySelector('.cut-line').className`);
  assert(rotLine.includes('horizontal'), 'portrait visual -> horizontal split line');
  await cdp.eval(`document.getElementById('exportCutPdf').click()`);
  await wait(1800);
  const rotB64 = await getResultPdf(cdp);
  fs.writeFileSync(path.join(testDir, 'out-rot90.pdf'), Buffer.from(rotB64, 'base64'));
  const rotOut = await PDFDocument.load(Buffer.from(rotB64, 'base64'));
  console.log('   rotated output pages:', rotOut.getPageCount());
  assert(rotOut.getPageCount() === 2, 'rotated split -> 2 pages');
  const rotColors = await renderAndSample(cdp, rotB64, [[0.08, 0.27], [0.92, 0.73]]);
  console.log('   rotated sampled colors:', JSON.stringify(rotColors));
  assert(rotColors[0].colors[0][0] > 200 && rotColors[0].colors[0][1] < 80, 'red stays top-left on page 1 after /Rotate 90');
  assert(rotColors[1].colors[1][2] > 200 && rotColors[1].colors[1][0] < 80, 'blue stays bottom-right on page 2 after /Rotate 90');

  console.log('7. Output rotation 90 + compact mode + multi-file append');
  await cdp.eval(`document.getElementById('fileMeta').querySelector('button').click()`);
  await wait(200);
  await uploadPdf(cdp, a3Path);
  await cdp.eval(`document.getElementById('smartSplitAll').click()`);
  await cdp.eval(`document.getElementById('rotateMode').value='90';document.getElementById('exportMode').value='compact';`);
  await cdp.eval(`document.getElementById('exportCutPdf').click()`);
  await wait(1800);
  const compactB64 = await getResultPdf(cdp);
  const compactDoc = await PDFDocument.load(Buffer.from(compactB64, 'base64'));
  assert(compactDoc.getPageCount() === 2, 'compact + output rotation -> 2 pages');
  const compactColors = await renderAndSample(cdp, compactB64, [[0.85, 0.34], [0.13, 0.66]]);
  console.log('   compact rotated samples:', JSON.stringify(compactColors));
  assert(compactColors[0].colors[0][0] > 180 && compactColors[0].colors[0][1] < 100, 'compact + rotate 90 places red at top-right');
  assert(compactColors[1].colors[1][2] > 180 && compactColors[1].colors[1][0] < 100, 'compact + rotate 90 places blue at bottom-left');
  await cdp.eval(`document.getElementById('rotateMode').value='0';document.getElementById('exportMode').value='auto';`);

  console.log('8. Console errors check');
  const errors = cdp.events.filter(e => e.method === 'Runtime.exceptionThrown' || (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error'));
  console.log('   errors:', errors.length);
  if (errors.length) console.log(errors.map(e => JSON.stringify(e.params)).join('\n'));
  assert(errors.length === 0, 'no runtime exceptions or console errors');

  cdp.close();
  console.log('\nALL TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
