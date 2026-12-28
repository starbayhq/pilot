// Build a small real PDF with a standard font, page contents, and a cross-reference table.
export const pdf = (...pages: string[]) => pdfWithCatalog('', ...pages);

export function pdfWithCatalog(catalog: string, ...pages: (string | { stream: string; annotations?: string; font?: string })[]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R ' + catalog + ' >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  for (const page of pages) {
    const { stream, annotations = '', font = '3 0 R' } = typeof page === 'string' ? { stream: page } : page;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /Font << /F1 ${font} >> >> /Contents ${objects.length + 2} 0 R ${annotations} >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
    );
  }
  let contents = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = contents.length;
    contents += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const start = contents.length;
  contents += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
  contents += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return Buffer.from(contents, 'ascii');
}
