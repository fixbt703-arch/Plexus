import qrcode from 'qrcode-generator';

/** Render a compact SVG QR code. Returns trusted static SVG markup. */
export function qrSvg(text: string, cellSize = 4, margin = 2): string {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  return qr.createSvgTag({ cellSize, margin, scalable: true });
}
