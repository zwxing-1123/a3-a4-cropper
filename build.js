const fs = require('fs');
const path = require('path');

const root = __dirname;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const html = read('src/template.html')
  .replace('{{STYLES}}', read('src/styles.css'))
  .replace('{{PDFJS}}', read('vendor/pdf.min.js'))
  .replace('{{PDFWORKER}}', read('vendor/pdf.worker.min.js'))
  .replace('{{PDFLIB}}', read('vendor/pdf-lib.min.js'))
  .replace('{{APPJS}}', read('src/app.js'));

fs.writeFileSync(path.join(root, 'index.html'), html, 'utf8');
console.log(`Built index.html (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
